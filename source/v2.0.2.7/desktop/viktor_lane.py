"""Viktor tab: account-creation lane in the control center.

One run creates a viktor.com account end to end:

1. Mailbox: asks the local MailFarm API for a fresh address on a live
   ``*.ddnss.eu`` domain (legacy ``*.dynv6.net`` zones are still reused).
   MailFarm forwards everything to a throwaway inbox and exposes the received
   mail over loopback HTTP.
2. Browser: spawns a normal Microsoft Edge process with only a remote
   debugging port and a throwaway profile, then attaches to it over CDP. No
   automation flags. Viktor's signup is gated by Verisoul, and this native
   browser session is what its account check expects. Viktor always connects
   directly from this PC: the Proxy-tab route is never applied to this lane
   (Verisoul refuses proxied sessions), and the Proxy page recommends using
   the PC's own VPN on Direct if an exit change is wanted. By default the
   headed window runs off-screen with its taskbar button
   stripped (WS_EX_TOOLWINDOW), so nothing pops up on the desktop while the
   real GPU renderer is still used. ``VIKTOR_SHOW_BROWSER=1`` (or
   ``settings["viktor"]["showBrowser"]`` / payload ``showBrowser: true``)
   shows the window for debugging. ``VIKTOR_HEADLESS=1`` (or
   ``settings["viktor"]["headless"]`` / payload ``headless: true``) tries
   ``--headless=new`` first and falls back to a native window because
   Verisoul refuses headless sessions (``signup_refused``).
3. Viktor: walks the intro carousel, picks "Continue with email", types the
   MailFarm address, taps "Send code", reads the six-character sign-in code
   from the MailFarm inbox, and enters it. On success Viktor lands in the app
   and the bearer JWT is saved from the ``token_*`` cookie.

Saved accounts live in ``<DATA_DIR>/viktor/viktor-accounts.json``; the Node
chat bridge (``desktop/viktor/bridge.mjs``) reads the same file.
"""

from __future__ import annotations

import base64
import ctypes
from datetime import datetime, timezone
import json
import os
import random
import atomic_io
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


MAILFARM_API = os.environ.get("VIKTOR_MAILFARM_API") or os.environ.get("MAILFARM_API") or "http://127.0.0.1:8765"
VIKTOR_ORIGIN = "https://app.viktor.com"
VIKTOR_API = "https://api.viktor.com"
CODE_RE = re.compile(r"code\s+is\s*:?\s*([A-Za-z0-9]{6})\b", re.IGNORECASE)
TOKEN_RE = re.compile(r"\b([A-Z0-9]{6})\b")
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
EDGE_PATHS = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]
MAILFARM_DOMAIN_WAIT_S = 600.0
MAILFARM_LABEL_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789"
MAILFARM_LABEL_LEN = 10
VIKTOR_DISPOSABLE_RETRIES = 4

FIRST_NAMES = [
    "claire", "julien", "marie", "thomas", "camille", "lucas", "sophie", "hugo",
    "lea", "antoine", "nina", "paul", "elise", "maxime", "ana", "marco", "ines",
]
LAST_NAMES = [
    "dubois", "laurent", "moreau", "lefevre", "garnier", "rousseau", "blanc",
    "marchand", "fontaine", "renard", "colin", "perrin", "silva", "rossi",
]


class Stopped(Exception):
    pass


class AccountRejected(Exception):
    pass


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _no_proxy_opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _jwt_claims(token: str) -> dict:
    try:
        part = str(token or "").split(".")[1]
        part += "=" * (-len(part) % 4)
        data = json.loads(base64.urlsafe_b64decode(part.encode("ascii")).decode("utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _realistic_local() -> str:
    first = random.choice(FIRST_NAMES)
    last = random.choice(LAST_NAMES)
    num = random.randint(10, 98)
    if random.random() < 0.5:
        return f"{first}.{last}{num}"
    return f"{first}{last}.{num}"


def _free_port() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])
    finally:
        sock.close()


def _edge_path() -> str:
    custom = str(os.environ.get("VIKTOR_BROWSER_PATH") or os.environ.get("BROWSER_PATH") or "").strip()
    if custom and Path(custom).is_file():
        return custom
    for candidate in EDGE_PATHS:
        if Path(candidate).is_file():
            return candidate
    found = shutil.which("msedge") or shutil.which("chrome")
    if found:
        return found
    raise RuntimeError("Microsoft Edge was not found; set VIKTOR_BROWSER_PATH.")


def _screen_size() -> tuple[int, int]:
    """Primary display size, so headless reports a real screen instead of 800x600."""
    try:
        user32 = ctypes.windll.user32
        try:
            user32.SetProcessDPIAware()
        except Exception:
            pass
        width = int(user32.GetSystemMetrics(0))
        height = int(user32.GetSystemMetrics(1))
        if width >= 800 and height >= 600:
            return width, height
    except Exception:
        pass
    return 0, 0


def _work_area_size() -> tuple[int, int]:
    """Desktop work area (screen minus taskbar), which headed Edge reports as availWidth/Height."""
    try:
        class _Rect(ctypes.Structure):
            _fields_ = [
                ("left", ctypes.c_long),
                ("top", ctypes.c_long),
                ("right", ctypes.c_long),
                ("bottom", ctypes.c_long),
            ]

        rect = _Rect()
        if ctypes.windll.user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(rect), 0):
            width = int(rect.right - rect.left)
            height = int(rect.bottom - rect.top)
            if width >= 800 and height >= 600:
                return width, height
    except Exception:
        pass
    return _screen_size()


def _headless_init_script(avail_width: int, avail_height: int) -> str:
    """Bring headless window/screen/network values in line with a headed Edge.

    Even with --screen-info and --user-agent, headless Edge reports
    screen.availHeight as the full screen height (no taskbar) and throttles the
    Network Information API to "3g". Both are easy bot signals, so normalise
    them before any page script runs.
    """
    return f"""
(() => {{
  const define = (proto, prop, value) => {{
    try {{
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      if (desc && !desc.configurable) return;
      Object.defineProperty(proto, prop, {{
        configurable: true,
        enumerable: desc ? desc.enumerable : true,
        get: function () {{ return value; }},
      }});
    }} catch (e) {{}}
  }};
  try {{ define(Screen.prototype, "availWidth", {int(avail_width)}); }} catch (e) {{}}
  try {{ define(Screen.prototype, "availHeight", {int(avail_height)}); }} catch (e) {{}}
  try {{
    const NI = window.NetworkInformation && window.NetworkInformation.prototype;
    if (NI) {{
      define(NI, "effectiveType", "4g");
      define(NI, "rtt", 200);
      define(NI, "downlink", 10);
      define(NI, "saveData", false);
    }}
  }} catch (e) {{}}
}})();
"""


def _headless_ua_override(page, cdp) -> str:
    """Rewrite HeadlessChrome -> Chrome in the UA while keeping the real UA-CH.

    Launching Edge headless with ``--user-agent`` strips the high-entropy
    client hints (empty fullVersionList, platformVersion, architecture, ...),
    which is itself a headless tell. Instead read the browser's real UA and
    high-entropy metadata on a secure page, then apply a CDP override that
    only swaps the "Headless" token in the UA string.
    """
    data = page.evaluate(
        """async () => {
          const uad = navigator.userAgentData;
          if (!uad || !uad.getHighEntropyValues) return null;
          let he = {};
          try {
            he = await uad.getHighEntropyValues([
              'architecture', 'bitness', 'brands', 'formFactors',
              'fullVersionList', 'mobile', 'model', 'platform',
              'platformVersion', 'uaFullVersion', 'wow64'
            ]);
          } catch (e) {}
          return {
            ua: navigator.userAgent,
            platform: navigator.platform,
            brands: uad.brands || [],
            mobile: Boolean(uad.mobile),
            platformName: uad.platform || 'Windows',
            he,
          };
        }"""
    )
    if not isinstance(data, dict) or not data.get("ua"):
        return ""
    ua = str(data["ua"]).replace("HeadlessChrome/", "Chrome/")
    he = data.get("he") if isinstance(data.get("he"), dict) else {}
    metadata = {
        "brands": he.get("brands") or data.get("brands") or [],
        "fullVersionList": he.get("fullVersionList") or [],
        "fullVersion": str(he.get("uaFullVersion") or ""),
        "platform": str(he.get("platform") or data.get("platformName") or "Windows"),
        "platformVersion": str(he.get("platformVersion") or ""),
        "architecture": str(he.get("architecture") or ""),
        "model": str(he.get("model") or ""),
        "mobile": bool(he.get("mobile", data.get("mobile", False))),
        "bitness": str(he.get("bitness") or ""),
        "wow64": bool(he.get("wow64", False)),
        "formFactors": he.get("formFactors") or [],
    }
    cdp.send(
        "Emulation.setUserAgentOverride",
        {
            "userAgent": ua,
            "acceptLanguage": "en-US,en;q=0.9",
            "platform": str(data.get("platform") or "Win32"),
            "userAgentMetadata": metadata,
        },
    )
    return ua


# -- hidden headed Edge ----------------------------------------------------- #

_GWL_EXSTYLE = -20
_WS_EX_APPWINDOW = 0x00040000
_WS_EX_TOOLWINDOW = 0x00000080
_SWP_FLAGS = 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020  # no size/move/zorder, no activate, frame changed
_OFFSCREEN_HINT = "-32000,-32000"


def _window_exstyle(hwnd: int) -> int:
    try:
        return int(ctypes.windll.user32.GetWindowLongW(ctypes.c_void_p(hwnd), _GWL_EXSTYLE))
    except Exception:
        return 0


def _make_tool_window(hwnd: int) -> bool:
    """Stop a top-level window from getting a taskbar button / Alt-Tab entry.

    WS_EX_TOOLWINDOW removes the taskbar button while the window stays visible
    (and keeps rendering at full speed). WS_EX_APPWINDOW would force a button
    back, so it is cleared at the same time.
    """
    try:
        user32 = ctypes.windll.user32
        ex = int(user32.GetWindowLongW(ctypes.c_void_p(hwnd), _GWL_EXSTYLE))
        want = (ex & ~_WS_EX_APPWINDOW) | _WS_EX_TOOLWINDOW
        if want == ex:
            return False
        user32.SetWindowLongW(ctypes.c_void_p(hwnd), _GWL_EXSTYLE, want)
        user32.SetWindowPos(
            ctypes.c_void_p(hwnd),
            None,
            0,
            0,
            0,
            0,
            _SWP_FLAGS,
        )
        return True
    except Exception:
        return False


def _park_window_offscreen(hwnd: int) -> bool:
    """Move a stray Chromium popup (sync dialog, bubble, ...) off-screen."""
    try:
        import ctypes.wintypes as wt

        user32 = ctypes.windll.user32
        rect = wt.RECT()
        if not user32.GetWindowRect(ctypes.c_void_p(hwnd), ctypes.byref(rect)):
            return False
        if rect.left <= -30000 and rect.top <= -30000:
            return False
        # SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE
        user32.SetWindowPos(
            ctypes.c_void_p(hwnd),
            None,
            -32000,
            -32000,
            0,
            0,
            0x0001 | 0x0004 | 0x0010,
        )
        return True
    except Exception:
        return False


def _chrome_windows(pid: int) -> list[int]:
    """Visible top-level Chrome/Edge widget windows owned by ``pid``."""
    import ctypes.wintypes as wt

    user32 = ctypes.windll.user32
    found: list[int] = []
    proc_type = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)

    def _callback(hwnd, _lparam):
        owner = wt.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value != pid:
            return True
        if not user32.IsWindowVisible(hwnd):
            return True
        cls = ctypes.create_unicode_buffer(128)
        user32.GetClassNameW(hwnd, cls, 128)
        if cls.value.startswith("Chrome_WidgetWin"):
            found.append(int(hwnd))
        return True

    try:
        user32.EnumWindows(proc_type(_callback), 0)
    except Exception:
        pass
    return found


def _offscreen_init_script(outer_w: int = 1366, outer_h: int = 900) -> str:
    """Report a normal on-screen window position for an off-screen window.

    The headed window is parked far off-screen so it is invisible; that makes
    ``window.screenX``/``screenY`` read -32000, which is an obvious automation
    tell. Present the centred position a normal 1366x900 window would have.
    """
    screen_w, screen_h = _screen_size()
    work_w, work_h = _work_area_size()
    width = work_w or screen_w or 1920
    height = work_h or screen_h or 1080
    pos_x = max(0, (width - outer_w) // 2)
    pos_y = max(0, (height - outer_h) // 2)
    return f"""
(() => {{
  const define = (target, prop, value) => {{
    try {{
      Object.defineProperty(target, prop, {{
        configurable: true,
        enumerable: true,
        get: function () {{ return value; }},
      }});
    }} catch (e) {{}}
  }};
  try {{ define(window, "screenX", {pos_x}); }} catch (e) {{}}
  try {{ define(window, "screenY", {pos_y}); }} catch (e) {{}}
  try {{ define(window, "screenLeft", {pos_x}); }} catch (e) {{}}
  try {{ define(window, "screenTop", {pos_y}); }} catch (e) {{}}
}})();
"""


def _suppress_taskbar_loop(proc) -> None:
    """Keep every Edge window of this launch off-screen and out of the taskbar.

    The main window is already off-screen via --window-position. Edge may still
    create extra top-level windows (sync/sign-in dialogs, first-run bubbles);
    those are parked off-screen and get WS_EX_TOOLWINDOW (no taskbar button,
    no Alt-Tab entry) as soon as they appear.
    """
    pid = int(proc.pid)
    started = time.time()
    while True:
        try:
            if proc.poll() is not None:
                return
            for hwnd in _chrome_windows(pid):
                _make_tool_window(hwnd)
                _park_window_offscreen(hwnd)
        except Exception:
            return
        time.sleep(0.02 if time.time() - started < 20.0 else 0.25)


class Viktor:
    """The Viktor account lane controller."""

    def __init__(
        self,
        data_dir: Path,
        settings_get,
        save_settings,
        node_exe,
        host_log=None,
        **kwargs,
    ) -> None:
        self.data_dir = Path(data_dir)
        self.state_dir = self.data_dir / "viktor"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self._settings_get = settings_get
        self._save_settings = save_settings
        self._node_exe = node_exe
        self._host_log = host_log
        self.log_file = self.state_dir / "viktor-lane.log"
        self._lock = threading.RLock()
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._status = "idle"
        self._note = "Idle."
        self._last_error = ""
        self._current_email = ""
        self._active_proxy = "Direct (local Edge)"
        self._auto_delete_dead = False

    # -- storage ------------------------------------------------------------- #

    def accounts_path(self) -> Path:
        return self.state_dir / "viktor-accounts.json"

    def _rows(self) -> list[dict]:
        try:
            data = json.loads(self.accounts_path().read_text(encoding="utf-8"))
        except Exception:
            return []
        if isinstance(data, dict) and isinstance(data.get("accounts"), list):
            data = data["accounts"]
        return [row for row in data if isinstance(row, dict)] if isinstance(data, list) else []

    def _save_rows(self, rows: list[dict]) -> None:
        atomic_io.atomic_write_json(self.accounts_path(), rows, indent=2)

    def _latest_rows(self) -> list[dict]:
        """One row per email — the newest saved login."""
        latest: dict[str, dict] = {}
        for row in self._rows():
            email = str(row.get("email") or "").strip().lower()
            if not email:
                continue
            prev = latest.get(email)
            stamp = str(row.get("loggedInAt") or row.get("createdAt") or "")
            if prev is None or stamp >= str(prev.get("loggedInAt") or prev.get("createdAt") or ""):
                latest[email] = row
        return list(latest.values())

    def accounts(self, limit: int = 50) -> list[dict]:
        now = time.time()
        out = []
        for row in list(reversed(self._latest_rows()))[:limit]:
            token = str(row.get("token") or "").strip()
            claims = _jwt_claims(token)
            expires = float(row.get("tokenExpiresAt") or claims.get("exp") or 0)
            if expires > 1e12:
                expires = expires / 1000.0
            expired = bool(expires and expires <= now)
            status = str(row.get("status") or "active")
            if expired and status == "active":
                status = "expired"
            out.append(
                {
                    "email": str(row.get("email") or ""),
                    "userId": str(row.get("userId") or claims.get("user_id") or ""),
                    "status": status,
                    "hasToken": bool(token),
                    "verifiedLogin": bool(row.get("verifiedLogin")),
                    "createdAt": str(row.get("createdAt") or row.get("signupAt") or ""),
                    "loggedInAt": str(row.get("loggedInAt") or ""),
                    "tokenExpiresAt": (
                        time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(expires)) if expires else ""
                    ),
                    "expired": expired,
                    "mailbox": str(row.get("mailbox") or ""),
                    "note": str(row.get("note") or ""),
                }
            )
        return out

    def _append_row(self, row: dict) -> None:
        rows = self._rows()
        email = str(row.get("email") or "").strip().lower()
        rows = [r for r in rows if str(r.get("email") or "").strip().lower() != email]
        rows.append(row)
        self._save_rows(rows)

    def delete_account(self, email: str) -> list[str]:
        normalized = str(email or "").strip().lower()
        if not normalized:
            raise ValueError("Choose a Viktor account to delete.")
        rows = self._rows()
        kept = [r for r in rows if str(r.get("email") or "").strip().lower() != normalized]
        if len(kept) == len(rows):
            return []
        self._save_rows(kept)
        self._append_log(f"deleted saved account: {normalized}")
        return [normalized]

    def delete_dead(self) -> list[str]:
        rows = self._rows()
        if not rows:
            return []
        now = time.time()
        kept: list[dict] = []
        removed: list[str] = []
        stamps: dict[str, str] = {}
        for row in rows:
            email = str(row.get("email") or "").strip().lower()
            stamp = str(row.get("loggedInAt") or row.get("createdAt") or "")
            if email and (email not in stamps or stamp >= stamps[email]):
                stamps[email] = stamp
        for row in rows:
            email = str(row.get("email") or "").strip().lower()
            status = str(row.get("status") or "").lower()
            stamp = str(row.get("loggedInAt") or row.get("createdAt") or "")
            dead = status in ("dead", "banned", "expired", "deleted", "disabled", "rejected")
            if not dead and stamp == stamps.get(email):
                expires = float(row.get("tokenExpiresAt") or _jwt_claims(str(row.get("token") or "")).get("exp") or 0)
                if expires > 1e12:
                    expires /= 1000.0
                dead = bool(expires and expires <= now)
            if dead:
                if email and email not in removed:
                    removed.append(email)
            else:
                kept.append(row)
        if removed:
            self._save_rows(kept)
            self._append_log(f"deleted dead accounts: {', '.join(removed)}")
        return removed

    def set_auto_delete_dead(self, enabled: bool) -> None:
        self._auto_delete_dead = bool(enabled)

    def log_text(self, lines: int = 160) -> str:
        try:
            text = self.log_file.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""
        return "\n".join(text.strip().splitlines()[-lines:])

    def _append_log(self, message: str) -> None:
        if not message:
            return
        stamp = time.strftime("%H:%M:%S")
        try:
            with self.log_file.open("a", encoding="utf-8") as handle:
                for line in str(message).splitlines():
                    handle.write(f"[{stamp}] {line}\n")
        except OSError:
            pass
        if self._host_log:
            try:
                self._host_log(f"viktor: {message}")
            except Exception:
                pass

    # -- state --------------------------------------------------------------- #

    def running(self) -> bool:
        thread = self._thread
        return bool(thread and thread.is_alive())

    def view(self) -> dict:
        rows = self._latest_rows()
        accounts = self.accounts(50)
        headless = self._headless_requested()
        visible = self._visible_browser_requested()
        if headless:
            note = "MailFarm inbox + headless Edge, direct (no proxy)."
        elif visible:
            note = "MailFarm inbox + a native Edge window, direct (no proxy)."
        else:
            note = "MailFarm inbox + Edge running off-screen (no window or taskbar icon), direct (no proxy)."
        return {
            "ok": True,
            "viktor": {
                "mode": "local-edge-cdp",
                "routeMode": "direct",
                "sourceLabel": "Local Edge (hidden CDP)" if not visible and not headless else "Local Edge (native CDP)",
                "routeCount": 1,
                "routeNote": note,
                "running": self.running(),
                "status": self._status,
                "note": self._note,
                "lastError": self._last_error,
                "activeProxy": "Direct",
                "proxy": {"mode": "direct", "label": "Direct"},
                "proxyMode": "direct",
                "proxyLabel": "Direct",
                "proxyNote": "Viktor never uses a proxy. If Viktor refuses signup or 1min.ai rate-limits this PC, turn on your own VPN on Windows and keep the Proxy tab on Direct.",
                "accounts": accounts,
                "accountCount": len(rows),
                "healthyCount": sum(1 for row in accounts if row["hasToken"] and not row["expired"]),
                "log": self.log_text(160),
                "folder": str(self.state_dir),
                "stateDir": str(self.state_dir),
                "node": True,
                "hasMailfarm": self._mailfarm_ok(),
                "currentEmail": self._current_email,
                "autoDeleteDead": self._auto_delete_dead,
                "headless": headless,
                "visible": visible,
                "hidden": not visible and not headless,
            },
        }

    # -- mailfarm ------------------------------------------------------------ #

    def _mf_request(self, method: str, path: str, body: dict | None = None,
                    timeout: float = 40.0) -> tuple[int, dict]:
        data = json.dumps(body if body is not None else {}).encode("utf-8") if method != "GET" else None
        request = urllib.request.Request(
            MAILFARM_API.rstrip("/") + path,
            data=data,
            method=method,
            headers={"Content-Type": "application/json", "Accept": "application/json"},
        )
        try:
            with _no_proxy_opener().open(request, timeout=timeout) as response:
                payload = json.loads(response.read().decode("utf-8", "replace"))
                return response.status, payload if isinstance(payload, dict) else {}
        except urllib.error.HTTPError as error:
            raw = error.read().decode("utf-8", "replace")
            try:
                payload = json.loads(raw)
            except ValueError:
                payload = {"error": raw[:300]}
            return error.code, payload if isinstance(payload, dict) else {"error": raw[:300]}

    def _mf(self, method: str, path: str, body: dict | None = None, timeout: float = 40.0):
        status, payload = self._mf_request(method, path, body, timeout=timeout)
        if status >= 400:
            raise RuntimeError(str(payload.get("error") or payload.get("message") or f"MailFarm HTTP {status}"))
        return payload

    def _mailfarm_ok(self) -> bool:
        try:
            payload = self._mf("GET", "/api/v1/health", timeout=3.0)
            return bool(payload.get("ok"))
        except Exception:
            return False

    def _wait_domain_job(self, job_id: str = "") -> dict:
        deadline = time.time() + MAILFARM_DOMAIN_WAIT_S
        path = f"/api/v1/jobs/{urllib.parse.quote(job_id)}" if job_id else "/api/v1/jobs/current"
        seen = 0
        while time.time() < deadline:
            if self._stop.is_set():
                try:
                    self._mf_request("POST", "/api/v1/jobs/cancel", {})
                except Exception:
                    pass
                raise Stopped()
            status, payload = self._mf_request("GET", path, timeout=15.0)
            if status >= 400:
                raise RuntimeError(
                    str(payload.get("error") or payload.get("message") or f"MailFarm HTTP {status}"))
            job = payload.get("job") or {}
            lines = [str(line) for line in (job.get("log") or []) if str(line).strip()]
            for line in lines[seen:]:
                self._append_log(f"mailfarm: {line}")
            seen = max(seen, len(lines))
            progress = str(job.get("progress") or "").strip()
            if progress:
                self._note = f"MailFarm: {progress}"
            state = str(job.get("status") or "")
            if state in ("done", "failed", "cancelled"):
                return job
            time.sleep(0.5)
        raise RuntimeError("MailFarm did not finish creating the domain in time.")

    def _live_domains(self, exclude: set[str] | None = None) -> list[str]:
        """Live readable MailFarm domains, newest first."""
        listing = self._mf("GET", "/api/v1/domains")
        excluded = {
            str(d).strip().lower().strip(".")
            for d in (exclude or set()) if str(d).strip()
        }
        rows: list[tuple[str, str]] = []
        for row in listing.get("domains") or []:
            if (row.get("verdict") == "live"
                    and row.get("kind", "inboxes") == "inboxes"
                    and row.get("inbox")):
                zone = str(row.get("domain") or "").strip().lower().strip(".")
                if zone and zone not in excluded:
                    rows.append((str(row.get("created_at") or ""), zone))
        rows.sort(reverse=True)
        return [zone for _, zone in rows]

    def _resumable_domains(self) -> list[str]:
        listing = self._mf("GET", "/api/v1/domains")
        rows: list[tuple[str, str]] = []
        for row in listing.get("domains") or []:
            if (row.get("verdict") in ("pending", "error")
                    and row.get("kind", "inboxes") == "inboxes"
                    and row.get("inbox")):
                zone = str(row.get("domain") or "").strip()
                if zone:
                    rows.append((str(row.get("created_at") or ""), zone))
        rows.sort(reverse=True)
        return [zone for _, zone in rows]

    @staticmethod
    def _current_domain(address: str) -> str:
        text = str(address or "").strip().lower()
        return text.split("@", 1)[1] if "@" in text else ""

    def _ensure_ddnss_dir(self) -> None:
        """Ensure the MailFarm ddnss account exists before auto-minting a domain."""
        view = self._mf("GET", "/api/v1/ddnss?check=1", timeout=15.0)
        if view.get("hasAccount") and view.get("tokenValid") is not False:
            return
        self._note = "Creating or refreshing the MailFarm ddnss account..."
        self._append_log("ddnss account missing or stale — ensuring it before minting a domain")
        posted = self._mf("POST", "/api/v1/ddnss/ensure")
        if not posted.get("ok"):
            raise RuntimeError(str(posted.get("error") or "MailFarm refused the ddnss ensure request"))
        deadline = time.time() + MAILFARM_DOMAIN_WAIT_S
        while time.time() < deadline:
            if self._stop.is_set():
                raise Stopped()
            state = self._mf("GET", "/api/v1/jobs/current", timeout=15.0)
            job = state.get("job") if isinstance(state.get("job"), dict) else {}
            status = str(job.get("status") or "")
            if status in ("queued", "running"):
                message = str(job.get("message") or job.get("progress") or "").strip()
                if message:
                    self._note = f"MailFarm: {message}"
                time.sleep(0.5)
                continue
            if status == "failed":
                raise RuntimeError(
                    "MailFarm could not create its ddnss account: "
                    + str(job.get("error") or job.get("message") or "unknown error")
                )
            break
        else:
            raise RuntimeError("MailFarm did not finish the ddnss account setup in time.")

    def _mint_domain(
        self,
        *,
        fresh: bool = False,
        exclude_roots: set[str] | None = None,
        exclude_domains: set[str] | None = None,
    ) -> str:
        """Mint a live ddnss domain (random root on fresh mint) or resume a pending one."""
        excluded_roots = {str(r).strip().lower().strip(".") for r in (exclude_roots or set()) if str(r).strip()}
        excluded_domains = {str(d).strip().lower().strip(".") for d in (exclude_domains or set()) if str(d).strip()}
        if fresh:
            try:
                self._ensure_ddnss_dir()
            except Stopped:
                raise
            except Exception as error:  # noqa: BLE001 - the domain job ensures it too
                self._append_log(f"ddnss account pre-check skipped: {error}")
        for _attempt in range(1, 5):
            if self._stop.is_set():
                raise Stopped()
            resumable = [] if fresh else self._resumable_domains()
            if resumable:
                zone = resumable[0]
                self._note = f"Retrying existing MailFarm domain {zone}..."
                self._append_log(
                    f"retrying existing MailFarm domain {zone} (DNS may still be propagating)")
                status, payload = self._mf_request("POST", "/api/v1/domains", {"domain": zone})
                target_label = zone
            else:
                if fresh:
                    self._note = "Creating a fresh random ddnss domain..."
                    self._append_log("creating a fresh random ddnss domain (random root + label)")
                else:
                    self._note = "No live MailFarm domain — creating one..."
                    self._append_log("no live MailFarm domain — creating one")
                target_label = "".join(
                    random.choice(MAILFARM_LABEL_CHARS) for _ in range(MAILFARM_LABEL_LEN))
                roots = [
                    item.strip().lower().strip(".")
                    for item in str(os.environ.get("VIKTOR_DDNSS_ROOTS") or "myddnss.de").split(",")
                    if item.strip()
                ]
                body: dict = {
                    "domain": target_label,
                    "root": "random",
                    "roots": roots,
                    "provider": "ddnss",
                }
                if excluded_roots:
                    body["excludeRoots"] = sorted(excluded_roots)
                if excluded_domains:
                    body["excludeDomains"] = sorted(excluded_domains)
                status, payload = self._mf_request("POST", "/api/v1/domains", body)
            if status == 202:
                job = payload.get("job") or {}
                verb = "creating" if fresh else ("retrying" if resumable else "creating")
                self._append_log(f"{verb} domain {target_label}")
                result = self._wait_domain_job(str(job.get("id") or ""))
                state = str(result.get("status") or "")
                if state == "done":
                    info = result.get("result") if isinstance(result.get("result"), dict) else {}
                    zone = str(info.get("domain") or "").strip().lower()
                    if zone and zone not in excluded_domains:
                        self._append_log(f"mailfarm domain ready: {zone}")
                        return zone
                    live = self._live_domains(exclude=excluded_domains)
                    if live:
                        self._append_log(f"mailfarm domain ready: {live[0]}")
                        return live[0]
                    raise RuntimeError("MailFarm finished the domain job but lists no live domain.")
                error = str(result.get("error") or result.get("message") or "unknown error")
                if state == "cancelled":
                    raise RuntimeError("MailFarm domain creation was cancelled.")
                detail = error.lower()
                if "already exists on" in detail:
                    self._append_log(
                        f"domain label {target_label} is already taken — picking another")
                    continue
                if resumable:
                    raise RuntimeError(
                        f"MailFarm could not verify the existing domain {target_label}: {error}")
                if fresh:
                    self._append_log(f"fresh domain failed ({error}) — trying another random domain")
                    continue
                raise RuntimeError(f"MailFarm could not create the domain: {error}")
            message = str(payload.get("error") or payload.get("message") or f"HTTP {status}")
            if status == 409:
                if "already running" in message.lower():
                    # The MailFarm page may already be provisioning a zone; let
                    # it finish, then reuse whatever it published.
                    self._append_log("another MailFarm job is running — waiting for it")
                    self._wait_domain_job("")
                    live = self._live_domains(exclude=excluded_domains)
                    if live:
                        return live[0]
                    continue
                continue  # label already in the registry — try another/resume
            raise RuntimeError(f"MailFarm refused the domain request: {message}")
        raise RuntimeError("MailFarm could not find a free domain label.")

    def _pick_domain(
        self,
        *,
        fresh: bool = False,
        exclude_roots: set[str] | None = None,
        exclude_domains: set[str] | None = None,
    ) -> str:
        if fresh:
            return self._mint_domain(
                fresh=True,
                exclude_roots=exclude_roots,
                exclude_domains=exclude_domains,
            )
        configured = [
            item.strip()
            for item in str(os.environ.get("VIKTOR_MAILFARM_DOMAIN") or os.environ.get("MAILFARM_DOMAINS") or "").split(",")
            if item.strip()
        ]
        if configured:
            return configured[0]
        live = self._live_domains()
        if live:
            return live[0]
        return self._mint_domain(
            exclude_roots=exclude_roots,
            exclude_domains=exclude_domains,
        )

    def _primary_address(self, zone: str) -> str:
        """The domain's catch-all address, which rides the domain's own inbox.

        A freshly provisioned domain already has one catch-all address backed
        by its primary inboxes.com inbox. Adding a second address via
        /api/v1/addresses mints a dedicated inbox and an extra per-address
        forward-email TXT alias; when that inbox provider silently drops mail
        the whole signup starves. The primary catch-all is the address the
        standalone MailFarm shows and the one that reliably receives codes.
        """
        zone = str(zone or "").strip().lower().strip(".")
        if not zone:
            return ""
        try:
            data = self._mf("GET", "/api/v1/domains", timeout=15.0)
            for row in data.get("domains") or []:
                if not isinstance(row, dict):
                    continue
                if str(row.get("domain") or "").strip().lower().strip(".") != zone:
                    continue
                for addr in row.get("addresses") or []:
                    cleaned = str(addr or "").strip().lower()
                    if cleaned and cleaned.endswith("@" + zone):
                        return cleaned
        except Exception as error:
            self._append_log(f"could not read primary address for {zone} ({error})")
        return f"{zone.split('.', 1)[0]}@{zone}"

    def _create_address(
        self,
        *,
        domain: str = "",
        fresh: bool = False,
        exclude_roots: set[str] | None = None,
        exclude_domains: set[str] | None = None,
    ) -> str:
        domain = str(domain or "").strip().lower().strip(".")
        if not domain:
            domain = self._pick_domain(
                fresh=fresh,
                exclude_roots=exclude_roots,
                exclude_domains=exclude_domains,
            )
        primary = self._primary_address(domain)
        if primary:
            return primary
        raise RuntimeError("MailFarm did not return an address.")

    def _wait_code(self, address: str, timeout: float = 180.0, since: float = 0.0) -> str:
        """Poll MailFarm's message list for Viktor's six-character code."""
        deadline = time.time() + timeout
        quoted = urllib.parse.quote(address, safe="")
        since_ms = (since - 5.0) * 1000.0 if since else 0.0
        while time.time() < deadline:
            if self._stop.is_set():
                raise Stopped()
            try:
                inbox = self._mf("GET", f"/api/v1/addresses/{quoted}/messages", timeout=25.0)
            except Exception:
                inbox = {}
            for message in reversed(inbox.get("messages") or []):
                if not isinstance(message, dict):
                    continue
                sender = str(message.get("from") or "")
                subject = str(message.get("subject") or "")
                if "viktor" not in (sender + " " + subject).lower():
                    continue
                raw_date = str(message.get("date") or "").replace("Z", "+00:00")
                try:
                    when_ms = datetime.fromisoformat(raw_date).timestamp() * 1000.0
                except Exception:
                    when_ms = 0.0
                if since_ms and when_ms and when_ms < since_ms:
                    continue
                text = f"{message.get('preview') or ''}\n{message.get('text') or ''}"
                hit = CODE_RE.search(text)
                if hit:
                    code = hit.group(1).upper()
                    if code != "VIKTOR":
                        return code
                for candidate in TOKEN_RE.findall(text.upper()):
                    if candidate != "VIKTOR":
                        return candidate
            time.sleep(0.75)
        raise RuntimeError(f"No Viktor sign-in code reached {address} within {int(timeout)}s.")

    # -- browser ------------------------------------------------------------- #

    def _headless_requested(self, payload: dict | None = None) -> bool:
        """Whether to launch Edge with --headless=new for this signup.

        Precedence: an explicit payload ``headless`` flag, then the
        ``VIKTOR_HEADLESS`` environment variable, then ``settings.viktor.headless``.
        Defaults to headed (native window) because Viktor's Verisoul gate is
        more likely to accept a real renderer.
        """
        truthy = ("1", "true", "yes", "on", "new", "headless", "headless=new")
        if isinstance(payload, dict) and payload.get("headless") is not None:
            raw = payload.get("headless")
            if isinstance(raw, bool):
                return raw
            return str(raw).strip().lower() in truthy
        env = str(os.environ.get("VIKTOR_HEADLESS") or "").strip().lower()
        if env:
            return env in truthy
        try:
            settings = self._settings_get() or {}
            block = settings.get("viktor") if isinstance(settings, dict) else None
            raw = block.get("headless") if isinstance(block, dict) else None
            if isinstance(raw, bool):
                return raw
            return str(raw or "").strip().lower() in truthy
        except Exception:  # noqa: BLE001 - settings are best effort
            return False

    def _visible_browser_requested(self, payload: dict | None = None) -> bool:
        """Whether the headed browser window should be visible on the desktop.

        Default is hidden: headed Edge runs off-screen with no taskbar button so
        Verisoul sees a real renderer without a window popping up. Set
        ``VIKTOR_SHOW_BROWSER=1`` (or ``settings.viktor.showBrowser`` / payload
        ``showBrowser``) to watch a signup in a normal on-screen window.
        """
        truthy = ("1", "true", "yes", "on", "show", "visible")
        if isinstance(payload, dict):
            for key in ("showBrowser", "visible"):
                if payload.get(key) is not None:
                    raw = payload.get(key)
                    if isinstance(raw, bool):
                        return raw
                    return str(raw).strip().lower() in truthy
        env = str(os.environ.get("VIKTOR_SHOW_BROWSER") or "").strip().lower()
        if env:
            return env in truthy
        try:
            settings = self._settings_get() or {}
            block = settings.get("viktor") if isinstance(settings, dict) else None
            raw = block.get("showBrowser") if isinstance(block, dict) else None
            if isinstance(raw, bool):
                return raw
            return str(raw or "").strip().lower() in truthy
        except Exception:  # noqa: BLE001 - settings are best effort
            return False

    def _launch_edge(self, headless: bool = False, hidden: bool = False):
        port = _free_port()
        profile = tempfile.mkdtemp(prefix="viktor-edge-")
        exe = _edge_path()
        args = [exe]
        window_w, window_h = 1366, 900
        if headless:
            args.append("--headless=new")
            # Headless Edge otherwise reports an 800x600 screen next to a
            # 1366x900 window. That mismatch is an easy Verisoul flag, so
            # pass the actual display size. (Do NOT pass --user-agent here:
            # that blanks out the high-entropy UA client hints; the CDP
            # override after attach rewrites the UA and keeps the real
            # fullVersionList/platformVersion metadata intact.)
            screen_w, screen_h = _screen_size()
            if screen_w and screen_h:
                args.append(f"--screen-info={{{screen_w}x{screen_h}}}")
                window_w = min(window_w, screen_w)
                window_h = min(window_h, screen_h)
        elif hidden:
            # Headed but out of sight: park the real Edge window far off-screen
            # so it keeps its real GPU renderer (which Verisoul accepts) while
            # nothing appears on the desktop. The taskbar button is removed
            # right after launch by _suppress_taskbar_loop.
            args.extend(
                [
                    f"--window-position={_OFFSCREEN_HINT}",
                    "--disable-background-timer-throttling",
                    "--disable-backgrounding-occluded-windows",
                    "--disable-renderer-backgrounding",
                ]
            )
        args.extend(
            [
                f"--remote-debugging-port={port}",
                f"--user-data-dir={profile}",
                "--no-first-run",
                "--no-default-browser-check",
                f"--window-size={window_w},{window_h}",
                # Viktor localises the signup UI from the browser language.
                # The lane selects the English button labels, so force English
                # even on a non-English Windows install.
                "--lang=en-US",
                "--accept-lang=en-US,en",
                "about:blank",
            ]
        )
        proc = subprocess.Popen(
            args,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if hidden:
            threading.Thread(
                target=_suppress_taskbar_loop,
                args=(proc,),
                name="viktor-hide-taskbar",
                daemon=True,
            ).start()
        deadline = time.time() + 25.0
        while time.time() < deadline:
            if proc.poll() is not None:
                break
            try:
                with _no_proxy_opener().open(
                    f"http://127.0.0.1:{port}/json/version", timeout=2.0
                ) as response:
                    if response.status == 200:
                        return proc, port, profile
            except Exception:
                time.sleep(0.3)
        try:
            proc.terminate()
        except Exception:
            pass
        shutil.rmtree(profile, ignore_errors=True)
        raise RuntimeError("Microsoft Edge's CDP endpoint never came up.")

    def _close_edge(self, proc, profile: str) -> None:
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        time.sleep(0.3)
        shutil.rmtree(profile, ignore_errors=True)

    # -- signup -------------------------------------------------------------- #

    def _dismiss_consent(self, page) -> None:
        labels = (
            "Accept all", "Allow all", "Accept All", "I agree", "Agree", "Got it",
            "Alle akzeptieren", "Alle Cookies akzeptieren", "Alles akzeptieren",
            "Akzeptieren", "Zustimmen",
            "Tout accepter", "Accepter tout", "Accepter",
            "Aceptar todo", "Aceptar todas", "Aceptar",
            "Zaakceptuj wszystkie", "Zaakceptuj", "Akceptuję",
            "Godkänn alla", "Acceptera alla", "Alles accepteren",
            "Accetta tutto", "Accetta tutti", "Tümünü kabul et", "Kabul et",
            "Aceitar tudo", "Aceitar todos", "Принять все",
        )
        for label in labels:
            try:
                button = page.get_by_role("button", name=label, exact=False)
                if button.count() and button.first.is_visible():
                    button.first.click(timeout=3000)
                    page.wait_for_timeout(400)
                    break
            except Exception:
                continue
        try:
            page.keyboard.press("Escape")
            page.wait_for_timeout(150)
        except Exception:
            pass
        try:
            page.evaluate(
                """() => {
                    const selectors = [
                        '#usercentrics-cmp-ui', '#usercentrics-root',
                        '#usercentrics-cmp-ui-shadow', '#usercentrics-cmp',
                        '#onetrust-consent-sdk', '#onetrust-banner-sdk',
                        '#didomi-host', '#didomi-popup', '.fc-consent-root',
                        '#qc-cmp2-container', '#truste-consent-track'
                    ];
                    for (const selector of selectors) {
                        document.querySelectorAll(selector).forEach((el) => el.remove());
                    }
                    for (const frame of document.querySelectorAll('iframe')) {
                        const src = String(frame.src || '').toLowerCase();
                        const box = frame.getBoundingClientRect();
                        const visible = box.width > 120 && box.height > 80;
                        if (visible && (src.includes('usercentrics') || src.includes('consent') ||
                            src.includes('didomi') || src.includes('onetrust'))) {
                            frame.remove();
                        }
                    }
                }"""
            )
        except Exception:
            pass

    def _visible(self, locator, timeout_ms: int = 1500) -> bool:
        try:
            locator.first.wait_for(state="visible", timeout=timeout_ms)
            return True
        except Exception:
            return False

    def _idle_jitter(self, page, total_ms: int) -> None:
        """Tiny pointer drift for the configured wait, never overshooting it."""
        if total_ms <= 0:
            return
        size = page.viewport_size or {"width": 1280, "height": 800}
        end = time.time() + total_ms / 1000.0
        while True:
            remaining = end - time.time()
            if remaining <= 0:
                break
            if self._stop.is_set():
                raise Stopped()
            x = random.uniform(40, max(80, size["width"] - 40))
            y = random.uniform(40, max(80, size["height"] - 40))
            try:
                page.mouse.move(x, y, steps=random.randint(2, 5))
            except Exception:
                pass
            step = min(random.randint(120, 300), max(10, int(remaining * 1000)))
            page.wait_for_timeout(step)

    def _human_click(self, page, locator) -> None:
        """Fast off-center click with just enough pointer motion to register."""
        try:
            locator.scroll_into_view_if_needed(timeout=10000)
        except Exception:
            pass
        box = locator.bounding_box(timeout=10000)
        if not box:
            raise RuntimeError("Element has no visible box to click.")
        target_x = box["x"] + box["width"] * (0.35 + random.random() * 0.3)
        target_y = box["y"] + box["height"] * (0.35 + random.random() * 0.3)
        start_x = max(0.0, target_x - 80 - random.random() * 120)
        start_y = max(0.0, target_y - 40 - random.random() * 80)
        page.mouse.move(start_x, start_y, steps=2)
        page.mouse.move(target_x, target_y, steps=5)
        page.wait_for_timeout(12 + random.randint(0, 25))
        page.mouse.down()
        page.wait_for_timeout(8 + random.randint(0, 15))
        page.mouse.up()
        page.wait_for_timeout(20 + random.randint(0, 35))

    _EMAIL_FIELD_SELECTOR = (
        'input[type="email"]:visible, '
        'input[autocomplete="email"]:visible, '
        'input[inputmode="email"]:visible, '
        'input[name*="email" i]:visible, '
        'input[placeholder*="mail" i]:visible, '
        'input[aria-label*="mail" i]:visible, '
        'input[placeholder*="correo" i]:visible, '
        'input[aria-label*="correo" i]:visible'
    )

    def _find_email_field(self, page, timeout_ms: int = 8000):
        """Wait for a visible email input, including inputs inside child frames."""
        deadline = time.time() + max(0, timeout_ms) / 1000.0
        while True:
            if self._stop.is_set():
                raise Stopped()
            try:
                frames = list(page.frames)
            except Exception:
                frames = []
            for frame in frames:
                try:
                    field = frame.locator(self._EMAIL_FIELD_SELECTOR)
                    if field.count():
                        first = field.first
                        if first.is_visible():
                            return first
                except Exception:
                    continue
            if time.time() >= deadline:
                return None
            page.wait_for_timeout(100)

    def _open_email_form(self, page, email_button, next_button):
        """Walk the intro carousel, open the email step, and return its input.

        Viktor can animate the picker or show a late consent layer, so a raw
        mouse click on 'Continue with email' occasionally gets swallowed. If
        the email input does not show up, dismiss overlays and retry the click
        with Playwright's actionability checks before giving up.
        """
        clicked_email = False
        for _ in range(80):
            if self._stop.is_set():
                raise Stopped()
            if self._visible(email_button, 90):
                self._dismiss_consent(page)
                self._human_click(page, email_button.first)
                clicked_email = True
                break
            if self._visible(next_button, 90):
                # Tap Continue immediately and move on; no pause between slides.
                try:
                    next_button.first.click(timeout=1500)
                except Exception:
                    try:
                        self._human_click(page, next_button.first)
                    except Exception:
                        pass
                page.wait_for_timeout(90)
            else:
                page.wait_for_timeout(90)
        if not clicked_email:
            try:
                body = page.inner_text("body")[:240].replace("\n", " | ")
            except Exception:
                body = ""
            self._append_log(
                f"signup picker missing at {page.url} title={page.title()!r} page={body!r}"
            )
            raise RuntimeError("Signup picker never offered 'Continue with email'.")

        field = self._find_email_field(page, 12000)
        if field is not None:
            return field

        self._append_log(
            "email form not visible yet; dismissing overlays and retrying 'Continue with email'"
        )
        for attempt in range(1, 4):
            if self._stop.is_set():
                raise Stopped()
            self._dismiss_consent(page)
            try:
                if self._visible(email_button, 800):
                    try:
                        self._human_click(page, email_button.first)
                    except Exception:
                        pass
                    page.wait_for_timeout(250)
                    if self._visible(email_button, 800):
                        try:
                            email_button.first.click(timeout=5000)
                        except Exception:
                            try:
                                email_button.first.evaluate("el => el.click()")
                            except Exception:
                                pass
                elif self._visible(next_button, 800):
                    try:
                        next_button.first.click(timeout=5000)
                    except Exception:
                        pass
            except Exception as error:  # noqa: BLE001 - retry loop
                self._append_log(f"email form retry {attempt} click failed: {error}")
            field = self._find_email_field(page, 6000)
            if field is not None:
                self._append_log(f"email form appeared on retry {attempt}")
                return field
            try:
                body = page.inner_text("body")[:260].replace("\n", " | ")
            except Exception:
                body = ""
            self._append_log(
                f"email form still missing after retry {attempt}: url={page.url} "
                f"title={page.title()!r} page={body!r}"
            )
        raise RuntimeError("Work email field missing on the signup page.")

    def _signup_once(self, payload: dict | None = None) -> dict:
        payload = payload or {}
        from playwright.sync_api import sync_playwright

        self._status = "running"
        self._note = "Asking MailFarm for a fresh address..."
        address = self._create_address(
            domain=str(payload.get("_domain") or ""),
            fresh=bool(payload.get("_freshDomain")),
            exclude_roots=set(payload.get("_excludeRoots") or []),
            exclude_domains=set(payload.get("_excludeDomains") or []),
        )
        self._current_email = address
        self._append_log(f"mailbox {address}")
        headless = self._headless_requested(payload)
        hidden = (not headless) and (not self._visible_browser_requested(payload))
        self._active_proxy = "Direct (local Edge)"
        if headless:
            self._note = f"Opening headless Edge (--headless=new) for {address}..."
            self._append_log(f"browser: headless=new Edge direct for {address}")
        elif hidden:
            self._note = f"Opening Edge off-screen (no window) for {address}..."
            self._append_log(f"browser: hidden headed Edge direct for {address}")
        else:
            self._note = f"Opening a native Edge window for {address}..."
            self._append_log(f"browser: headed native Edge direct for {address}")

        proc, port, profile = self._launch_edge(headless=headless, hidden=hidden)
        playwright = None
        browser = None
        try:
            playwright = sync_playwright().start()
            browser = playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
            context = browser.contexts[0] if browser.contexts else browser.new_context()
            pages = list(context.pages)
            page = None
            for candidate in pages:
                try:
                    if str(candidate.url or "").startswith("about:"):
                        page = candidate
                        break
                except Exception:
                    continue
            if page is None:
                page = pages[0] if pages else context.new_page()
            page.set_default_timeout(20000)
            cdp = None
            if hidden:
                try:
                    page.add_init_script(_offscreen_init_script())
                except Exception as error:  # noqa: BLE001 - best effort normalisation
                    self._append_log(f"offscreen init script failed: {error}")
            if headless:
                work_w, work_h = _work_area_size()
                try:
                    page.add_init_script(_headless_init_script(work_w, work_h))
                except Exception as error:  # noqa: BLE001 - best effort normalisation
                    self._append_log(f"headless init script failed: {error}")
                try:
                    cdp = context.new_cdp_session(page)
                except Exception as error:  # noqa: BLE001 - best effort normalisation
                    cdp = None
                    self._append_log(f"headless CDP session failed: {error}")
            api_seen: list[str] = []

            def _note_api(response):
                try:
                    url = str(response.url or "")
                    if "/api/" in url:
                        api_seen.append(f"{response.status} {url.split('?')[0][-80:]}")
                        del api_seen[:-14]
                except Exception:
                    pass

            page.on("response", _note_api)

            def _note_auth_request(request):
                # Verisoul risk is carried on the email-code calls; log whether
                # the app actually attached a Verisoul session id.
                try:
                    url = str(request.url or "")
                    if "/api/auth/email-code/" not in url:
                        return
                    endpoint = url.split("?")[0].rsplit("/", 1)[-1]
                    raw = ""
                    try:
                        raw = str(request.post_data or "")
                    except Exception:
                        raw = ""
                    fields = ""
                    vs = "missing"
                    try:
                        body = json.loads(raw) if raw else {}
                        if isinstance(body, dict):
                            fields = ",".join(sorted(k for k in body if k not in ("email", "code")))
                            if "verisoul_session_id" in body:
                                value = body.get("verisoul_session_id")
                                vs = f"{'len=' + str(len(value)) if isinstance(value, str) else repr(value)}"
                    except Exception:
                        vs = "unparsed"
                    self._append_log(f"auth {endpoint}: fields=[{fields}] verisoul={vs}")
                except Exception:
                    pass

            page.on("request", _note_auth_request)

            self._note = "Loading the Viktor signup page..."
            page.goto(f"{VIKTOR_ORIGIN}/signup", wait_until="domcontentloaded", timeout=60000)
            if headless and cdp is not None:
                try:
                    fixed_ua = _headless_ua_override(page, cdp)
                    if fixed_ua:
                        self._append_log(f"headless UA override: {fixed_ua}")
                    else:
                        self._append_log("headless UA override skipped (no client hints)")
                except Exception as error:  # noqa: BLE001 - best effort normalisation
                    self._append_log(f"headless UA override failed: {error}")
            page.wait_for_timeout(350)
            self._dismiss_consent(page)

            # Walk the intro carousel until the auth picker appears. English
            # labels are forced by the browser language flags, with other
            # languages accepted as a fallback if the site ignores them.
            email_button = page.get_by_role(
                "button",
                name=re.compile(
                    r"continue with e-?mail|mit e-?mail fortfahren|"
                    r"kontynuuj z e-?mailem|continuar con correo",
                    re.IGNORECASE,
                ),
            )
            next_button = page.get_by_role(
                "button",
                name=re.compile(r"^(continue|weiter|kontynuuj|continuar)$", re.IGNORECASE),
            )
            field = self._open_email_form(page, email_button, next_button)
            self._human_click(page, field)
            field.press_sequentially(address, delay=8 + random.randint(0, 8), timeout=30000)
            if str(field.input_value() or "").strip().lower() != address.strip().lower():
                field.fill(address)
            page.wait_for_timeout(80)

            self._note = "Sending the sign-in code..."
            send_button = page.get_by_role(
                "button",
                name=re.compile(r"(send.*code|code.*senden|wyślij kod|enviar código)", re.IGNORECASE),
            )
            if not self._visible(send_button, 3000):
                raise RuntimeError("'Send code' button missing.")
            try:
                send_delay_ms = int(payload.get("sendCodeDelayMs", os.environ.get("VIKTOR_SEND_CODE_DELAY_MS", "0")))
            except (TypeError, ValueError):
                send_delay_ms = 0
            self._idle_jitter(page, max(0, send_delay_ms))
            sent_at = time.time()
            self._human_click(page, send_button.first)
            try:
                page.wait_for_url("**/signin/code**", timeout=45000)
            except Exception:
                pass
            self._note = f"Waiting for the code at {address}..."
            try:
                code = self._wait_code(
                    address,
                    timeout=float(os.environ.get("VIKTOR_OTP_TIMEOUT_MS", "180000")) / 1000.0,
                    since=sent_at,
                )
            except Exception:
                # Leave a trail when the code never arrives: which API calls
                # answered and what the page was showing (bot gate, error, ...).
                try:
                    body = page.inner_text("body")[:600].replace("\n", " | ")
                except Exception:
                    body = ""
                try:
                    self._append_log(
                        f"no code after Send code: url={page.url} title={page.title()!r} "
                        f"api={api_seen[-6:]} page={body!r}"
                    )
                except Exception:
                    pass
                raise
            self._append_log(f"code received for {address}")
            self._note = "Entering the code..."
            otp = page.locator('input[aria-label="6-character code"]')
            if not self._visible(otp, 8000):
                otp = page.locator('input[autocomplete="one-time-code"], input[maxlength="6"]')
                if not self._visible(otp, 3000):
                    raise RuntimeError("Viktor sign-in code field never appeared.")
            otp = otp.first

            # Quick settle (1.5s by default) before typing the code; override
            # with otpDelayMs / VIKTOR_OTP_ENTRY_DELAY_MS if a slower pace is needed.
            try:
                delay_ms = int(payload.get("otpDelayMs", os.environ.get("VIKTOR_OTP_ENTRY_DELAY_MS", "1500")))
            except (TypeError, ValueError):
                delay_ms = 1500
            try:
                otp_type_ms = int(payload.get(
                    "otpTypeDelayMs",
                    os.environ.get("VIKTOR_OTP_TYPE_DELAY_MS", "18"),
                ))
            except (TypeError, ValueError):
                otp_type_ms = 18
            self._note = "Entering the code..."
            self._idle_jitter(page, max(0, delay_ms))

            verdict: dict = {"body": None}

            def _capture_verdict(response):
                try:
                    if "/api/auth/email-code/verify" in str(response.url) and str(response.request.method).upper() == "POST":
                        verdict["body"] = response.json()
                        verdict["status"] = response.status
                        headers = response.headers or {}
                        verdict["retry"] = headers.get("retry-after") or headers.get("x-ratelimit-remaining") or ""
                except Exception:
                    pass

            page.on("response", _capture_verdict)
            try:
                try:
                    otp.click(timeout=8000)
                except Exception:
                    pass
                otp.press_sequentially(
                    code,
                    delay=max(0, otp_type_ms) + random.randint(0, 10),
                    timeout=30000,
                )
                wait_until = time.time() + 30
                while time.time() < wait_until and verdict["body"] is None:
                    page.wait_for_timeout(100)
                self._append_log(
                    "verify verdict: "
                    + json.dumps(verdict["body"] or {}, ensure_ascii=False)[:300]
                    + (f" (http {verdict.get('status')}"
                       + (f", retry-after={verdict.get('retry')}" if verdict.get("retry") else "")
                       + ")" if verdict.get("status") else "")
                )
            finally:
                try:
                    page.remove_listener("response", _capture_verdict)
                except Exception:
                    pass
            reason = str((verdict["body"] or {}).get("reason") or "")
            if reason in ("signup_retry", "invalid", "too_many_attempts"):
                raise RuntimeError(f"Viktor signup verify returned {reason}.")
            if reason == "signup_refused":
                raise AccountRejected(
                    "Viktor refused account creation for this address (signup_refused)."
                )

            deadline = time.time() + 35
            landed = False
            rejected = False
            body_text = ""
            while time.time() < deadline:
                if self._stop.is_set():
                    raise Stopped()
                page.wait_for_timeout(200)
                url = str(page.url or "")
                try:
                    body_text = page.inner_text("body")[:1200]
                except Exception:
                    body_text = ""
                low = body_text.lower()
                if re.search(r"/dashboard|/getting-started|/onboarding|/project\b", url):
                    landed = True
                    break
                if "can't create" in low or "couldn't create" in low or "couldn\u2019t create" in low:
                    rejected = True
                    break
            if rejected or not landed:
                if rejected:
                    raise AccountRejected(
                        "Viktor refused account creation for this address (signup_refused)."
                    )
                raise RuntimeError(
                    f"Viktor did not reach the app after entering the code (at {page.url})."
                )

            # Wait only until the api.viktor.com token cookie shows up (up to 6s).
            token = ""
            cookie_deadline = time.time() + 6.0
            while True:
                cookies = context.cookies()
                for cookie in cookies:
                    name = str(cookie.get("name") or "")
                    domain = str(cookie.get("domain") or "")
                    if name.startswith("token_") and "viktor" in domain:
                        value = str(cookie.get("value") or "")
                        if not value:
                            continue
                        if domain == "api.viktor.com" or not token:
                            token = value
                        if domain == "api.viktor.com":
                            break
                if token or time.time() >= cookie_deadline:
                    break
                page.wait_for_timeout(120)
            if not token:
                raise RuntimeError("Viktor accepted the code but no token cookie was saved.")
            claims = _jwt_claims(token)
            expires = float(claims.get("exp") or 0)
            row = {
                "email": address,
                "userId": str(claims.get("user_id") or claims.get("sub") or ""),
                "token": token,
                "tokenExpiresAt": (expires * 1000.0) if expires else 0,
                "status": "active",
                "verifiedLogin": True,
                "createdAt": _now_iso(),
                "loggedInAt": _now_iso(),
                "mailbox": address,
                "route": "local-edge-cdp",
                "note": "",
            }
            self._append_row(row)
            self._status = "done"
            self._note = f"Done: {address}"
            self._last_error = ""
            self._append_log(f"account ready: {address} (user {row['userId'] or 'unknown'})")
            return row
        finally:
            try:
                if browser is not None:
                    browser.close()
            except Exception:
                pass
            try:
                if playwright is not None:
                    playwright.stop()
            except Exception:
                pass
            self._close_edge(proc, profile)

    def _env_flag(self, payload: dict, key: str, env_key: str) -> bool:
        raw = payload.get(key)
        if raw is None:
            raw = os.environ.get(env_key, "")
        return str(raw).strip().lower() in ("1", "true", "yes", "on")

    def _run(self, payload: dict | None = None) -> None:
        payload = payload if isinstance(payload, dict) else {}
        try:
            attempts = max(1, min(int(payload.get("attempts") or 1), 5))
        except (TypeError, ValueError):
            attempts = 1
        want_headless = self._headless_requested(payload)
        headless_only = (
            str(os.environ.get("VIKTOR_HEADLESS_ONLY") or "").strip().lower()
            in ("1", "true", "yes", "on", "new", "headless")
            or payload.get("fallback") is False
        )
        if want_headless and not headless_only:
            # Headless is an experiment, never a dead end: if --headless=new
            # does not get a sign-in code, retry once in a native Edge window.
            attempts = max(attempts, 2)
        raw_retries = payload.get("disposableRetries")
        if raw_retries is None:
            raw_retries = os.environ.get("VIKTOR_DISPOSABLE_RETRIES", VIKTOR_DISPOSABLE_RETRIES)
        try:
            disposable_budget = max(0, min(int(raw_retries), 12))
        except (TypeError, ValueError):
            disposable_budget = VIKTOR_DISPOSABLE_RETRIES
        # A Viktor rejection (signup_refused, treated as "disposable address")
        # rotates to a brand-new random ddnss domain. Normal runs start on a
        # fresh random ddnss domain too; reuseDomain keeps the legacy reuse.
        fresh_domain = not self._env_flag(payload, "reuseDomain", "VIKTOR_REUSE_LIVE_DOMAIN")
        excluded_domains: set[str] = set()
        disposable_used = 0
        last_error = ""
        while True:
            if self._stop.is_set():
                self._status = "idle"
                self._note = "Stopped."
                return
            current_domain = ""
            if fresh_domain:
                try:
                    current_domain = self._mint_domain(
                        fresh=True, exclude_domains=excluded_domains)
                except Stopped:
                    self._status = "idle"
                    self._note = "Stopped."
                    return
                except Exception as error:  # noqa: BLE001 - rotate on mint failure too
                    last_error = str(error)
                    self._append_log(f"mint failed: {last_error}")
                    if disposable_used < disposable_budget:
                        disposable_used += 1
                        self._status = "running"
                        self._note = f"Could not mint a ddnss domain — trying another ({disposable_used}/{disposable_budget})..."
                        self._append_log(
                            f"retry {disposable_used}/{disposable_budget}: minting another random ddnss domain")
                        continue
                    break
            rejected_as_disposable = False
            for attempt in range(1, attempts + 1):
                if self._stop.is_set():
                    self._status = "idle"
                    self._note = "Stopped."
                    return
                attempt_payload = dict(payload)
                attempt_payload["_freshDomain"] = False
                if current_domain:
                    attempt_payload["_domain"] = current_domain
                    attempt_payload["_excludeDomains"] = sorted(excluded_domains)
                else:
                    attempt_payload.pop("_domain", None)
                if want_headless:
                    attempt_payload["headless"] = attempt == 1
                    if attempt == 2:
                        self._append_log(
                            "headless=new did not work; falling back to a native Edge window"
                        )
                try:
                    self._signup_once(attempt_payload)
                    return
                except Stopped:
                    self._status = "idle"
                    self._note = "Stopped."
                    return
                except AccountRejected as error:
                    last_error = str(error)
                    self._append_log(f"attempt {attempt} rejected: {error}")
                    if current_domain:
                        excluded_domains.add(current_domain)
                    rejected_as_disposable = True
                    break
                except Exception as error:  # noqa: BLE001 - surface failures in the tab
                    last_error = str(error)
                    self._append_log(f"attempt {attempt} failed: {error}")
                if attempt < attempts:
                    self._status = "running"
                    self._note = f"Retrying signup ({attempt + 1}/{attempts})..."
                    for _ in range(4):
                        if self._stop.is_set():
                            self._status = "idle"
                            self._note = "Stopped."
                            return
                        time.sleep(0.5)
            if not rejected_as_disposable:
                break
            if disposable_used >= disposable_budget:
                self._append_log(
                    f"disposable retry budget exhausted after {disposable_used} new domain(s)")
                break
            disposable_used += 1
            self._status = "running"
            self._note = (
                "Viktor rejected the email as disposable — generating a new ddnss domain "
                f"({disposable_used}/{disposable_budget})..."
            )
            self._append_log(
                f"Viktor rejected {current_domain or 'the address'} as disposable — "
                f"generating a new random ddnss domain (retry {disposable_used}/{disposable_budget})")
            for _ in range(2):
                if self._stop.is_set():
                    self._status = "idle"
                    self._note = "Stopped."
                    return
                time.sleep(0.5)
        self._status = "failed"
        self._last_error = last_error
        self._note = last_error[:200] if last_error else "Run failed."

    # -- actions ------------------------------------------------------------- #

    def start(self, payload: dict | None = None) -> dict:
        with self._lock:
            if self.running():
                return {**self.view(), "message": "A run is already in progress."}
            if payload and not isinstance(payload, dict):
                payload = {}
            if not self._mailfarm_ok():
                raise ValueError(
                    f"MailFarm's local API is not answering at {MAILFARM_API}. Open the MailFarm app first."
                )
            self._stop.clear()
            self._status = "starting"
            self._last_error = ""
            self._current_email = ""
            self._note = "Starting: MailFarm address + native Edge signup..."
            self._active_proxy = "Direct (local Edge)"
            self._append_log("--- run start ---")
            self._thread = threading.Thread(target=self._run, args=(payload or {},), daemon=True)
            self._thread.start()
        return {**self.view(), "message": "Viktor run started."}

    def stop(self, payload: dict | None = None) -> dict:
        self._stop.set()
        self._status = "stopping"
        self._note = "Stopping after the current step..."
        self._append_log("stop requested")
        return self.view()

    def refresh_keys(self, payload: dict | None = None) -> dict:
        """Check every saved token against Viktor and mark dead ones."""
        payload = payload or {}
        target = str(payload.get("email") or "").strip().lower()
        rows = self._latest_rows()
        checked = 0
        changed = 0
        errors: list[str] = []
        for row in rows:
            email = str(row.get("email") or "").strip().lower()
            if target and email != target:
                continue
            if str(row.get("status") or "").lower() in ("dead", "banned", "deleted"):
                continue
            checked += 1
            token = str(row.get("token") or "").strip()
            claims = _jwt_claims(token)
            exp = float(claims.get("exp") or 0)
            if not token or (exp and exp <= time.time()):
                if str(row.get("status") or "") != "expired":
                    row["status"] = "expired"
                    row["note"] = "login expired"
                    changed += 1
                    errors.append(f"{email}: login expired")
                continue
            request = urllib.request.Request(
                f"{VIKTOR_API}/api/coworker/workspace-info",
                headers={
                    "Authorization": f"Bearer {token}",
                    "Accept": "application/json",
                    "X-Viktor-Surface": "web",
                    "Origin": VIKTOR_ORIGIN,
                    "Referer": VIKTOR_ORIGIN + "/",
                    "User-Agent": UA,
                },
            )
            try:
                with _no_proxy_opener().open(request, timeout=25) as response:
                    json.loads(response.read().decode("utf-8", "replace"))
                if row.get("status") != "active" or row.get("note"):
                    row["status"] = "active"
                    row["note"] = ""
                    row["verifiedLogin"] = True
                    row["loggedInAt"] = _now_iso()
                    changed += 1
            except urllib.error.HTTPError as error:
                if error.code in (401, 403):
                    if row.get("status") != "dead":
                        row["status"] = "dead"
                        row["note"] = f"login rejected ({error.code})"
                        changed += 1
                        errors.append(f"{email}: login rejected")
                else:
                    errors.append(f"{email}: HTTP {error.code}")
            except Exception as error:  # noqa: BLE001
                errors.append(f"{email}: {error}")
        if changed:
            self._save_rows(rows)
        message = (
            f"Checked {checked} Viktor account{'s' if checked != 1 else ''}; "
            f"updated {changed}."
            if changed
            else (
                f"Checked {checked} Viktor account{'s' if checked != 1 else ''}; all logins are valid."
                if checked
                else "No saved Viktor accounts to check."
            )
        )
        return {"ok": True, "changed": changed, "checked": checked, "errors": errors, "message": message}
