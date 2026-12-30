"""Crawlbase Smart AI Proxy token automation.

Crawlbase is a proxy route (not an AI provider): the token is the username
for ``smartproxy.crawlbase.com`` and is shared by GPTree and the 1min.ai
browser as the Proxy tab's Crawlbase exit.

This module gets a fresh token on its own when the route has no working one:

1. mint a throwaway temp.tf Gmail address (dots + plus alias; more reliable at
   temp.tf than the Outlook/Hotmail pool),
2. open Crawlbase's signup/login form in a local headless Chromium,
3. submit the address (Crawlbase often rejects the first submit; pressing
   Continue again is expected), wait out rate limits, solve the animal
   captcha when it is shown,
4. read the sign-in code from temp.tf and verify it,
5. read the Smart AI Proxy token from the console page and test it through
   the proxy before saving it DPAPI-sealed in settings.json.

The worker runs on its own thread; the host exposes a small view the Proxy
page and startup bootstrap poll.  Nothing here prints or returns the raw
token: only the last four characters leave this module.
"""

from __future__ import annotations

import base64
import html as html_lib
import json
import re
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

TEMP_ACCOUNT_URL = "https://temp.tf/api/account?providers=gmail&dot=1&plus=1"
TEMP_CHECK_URL = "https://temp.tf/api/check"
LOGIN_URL = "https://crawlbase.com/login?signup=index"
PROXY_HOST = "smartproxy.crawlbase.com"
PROXY_PORT = 8012
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36"
)
TEMP_HEADERS = {
    "User-Agent": UA,
    "Accept": "application/json",
    "Content-Type": "application/json",
    "Origin": "https://temp.tf",
    "Referer": "https://temp.tf/",
}
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
CODE_RE = re.compile(r"\b([A-Z0-9]{6})\b")


class _Cancelled(Exception):
    """Raised inside the worker when the user pressed Stop."""


def _opener():
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _json_call(url: str, payload: dict | None = None, timeout: float = 25.0) -> dict:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    request = urllib.request.Request(url, data=data, headers=TEMP_HEADERS)
    with _opener().open(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8", "replace"))


def _redact(text: str, token: str = "") -> str:
    value = str(text or "")
    if token:
        value = value.replace(token, "***")
    value = re.sub(r"(token=)[A-Za-z0-9_%-]{6,}", r"\1***", value)
    value = re.sub(r"//([^/@:\s]+):[^/@\s]*@", r"//\1:***@", value)
    return value[:300]


def extract_mail_code(mail: dict) -> str:
    """Pull Crawlbase's six-character sign-in code out of one temp.tf message."""
    if not isinstance(mail, dict):
        return ""
    sender = str(mail.get("from") or "").lower()
    subject = str(mail.get("subject") or "").lower()
    body = str(mail.get("body") or mail.get("text") or "")
    plain = html_lib.unescape(re.sub(r"<[^>]+>", " ", body))
    plain = re.sub(r"\s+", " ", plain)
    if "crawlbase" not in sender and "crawlbase" not in subject and "crawlbase" not in plain.lower():
        return ""
    patterns = [
        r"Enter this code on the Crawlbase sign-in tab[^A-Za-z0-9]{0,120}([A-Z0-9]{6})\b",
        r"Enter this code[^A-Za-z0-9]{0,80}([A-Z0-9]{6})\b",
        r"Here is your sign-in code[^A-Za-z0-9]{0,80}([A-Z0-9]{6})\b",
        r"sign[- ]?in code[^A-Za-z0-9]{0,80}([A-Z0-9]{6})\b",
    ]
    for pattern in patterns:
        match = re.search(pattern, plain, re.IGNORECASE)
        if match:
            return match.group(1).upper()
    for token in re.findall(r"\b([A-Z0-9]{6})\b", plain):
        if any(ch.isdigit() for ch in token) and token not in ("CRAWLB", "SIGNIN"):
            return token
    return ""


class CrawlbaseAuto:
    """Single-flight background automation for the Crawlbase route token."""

    def __init__(
        self,
        data_dir: Path,
        mode_get,
        token_get,
        save_token,
        log_cb=None,
        drop_token=None,
    ) -> None:
        self.state_dir = Path(data_dir) / "crawlbase"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.log_file = Path(data_dir) / "host" / "crawlbase.log"
        self.log_file.parent.mkdir(parents=True, exist_ok=True)
        self._mode_get = mode_get
        self._token_get = token_get
        self._save_token = save_token
        self._host_log = log_cb
        self._drop_token = drop_token
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._status = "idle"
        self._note = ""
        self._last_error = ""
        self._reason = ""
        self._activate = False
        self._progress: list[str] = []
        self._cooldown_until = 0.0
        self._last_verified_at = ""
        self._token_tail = ""
        self._attempts = 0
        self._needs_token = False
        self._rejected_reason = ""
        self._rejected_at = ""
        self._load_state()

    # -- persistence ---------------------------------------------------------- #

    def _state_path(self) -> Path:
        return self.state_dir / "auto-state.json"

    def _load_state(self) -> None:
        try:
            data = json.loads(self._state_path().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(data, dict):
            return
        self._cooldown_until = float(data.get("cooldownUntil") or 0.0)
        self._last_verified_at = str(data.get("lastVerifiedAt") or "")
        self._token_tail = str(data.get("tokenTail") or "")
        self._attempts = int(data.get("attempts") or 0)
        self._needs_token = bool(data.get("needsToken"))
        self._rejected_reason = str(data.get("rejectedReason") or "")
        self._rejected_at = str(data.get("rejectedAt") or "")

    def _save_state(self) -> None:
        try:
            tmp = self._state_path().with_suffix(".json.tmp")
            tmp.write_text(
                json.dumps(
                    {
                        "cooldownUntil": self._cooldown_until,
                        "lastVerifiedAt": self._last_verified_at,
                        "tokenTail": self._token_tail,
                        "attempts": self._attempts,
                        "needsToken": self._needs_token,
                        "rejectedReason": self._rejected_reason,
                        "rejectedAt": self._rejected_at,
                    },
                    indent=1,
                ),
                encoding="utf-8",
            )
            tmp.replace(self._state_path())
        except OSError:
            pass

    # -- logging / view ------------------------------------------------------- #

    def _append_log(self, message: str, stamp: bool = True) -> None:
        text = str(message or "").strip()
        if not text:
            return
        text = _redact(text, self._token_get() or "")
        prefix = f"[{time.strftime('%H:%M:%S')}] " if stamp else ""
        try:
            with self.log_file.open("a", encoding="utf-8") as handle:
                handle.write(prefix + text + "\n")
            if self.log_file.stat().st_size > 256 * 1024:
                keep = self.log_file.read_text(
                    encoding="utf-8", errors="replace"
                ).splitlines()[-500:]
                self.log_file.write_text("\n".join(keep) + "\n", encoding="utf-8")
        except OSError:
            pass
        if self._host_log:
            try:
                self._host_log(f"crawlbase: {text}")
            except Exception:
                pass

    def _set(self, status: str, note: str = "") -> None:
        self._status = status
        if note:
            self._note = note

    def running(self) -> bool:
        thread = self._thread
        return bool(thread and thread.is_alive())

    def log_text(self, lines: int = 80) -> str:
        try:
            text = self.log_file.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""
        return "\n".join(text.strip().splitlines()[-lines:])

    def view(self) -> dict:
        token = str(self._token_get() or "")
        now = time.time()
        cooldown = max(0, int(self._cooldown_until - now)) if self._cooldown_until > now else 0
        running = self.running()
        return {
            "ok": True,
            "routeMode": self._mode_get(),
            "status": self._status,
            "running": running,
            "note": self._note,
            "lastError": self._last_error,
            "reason": self._reason,
            "label": "Crawlbase token",
            "hasToken": bool(token),
            "tokenTail": token[-4:] if token else "",
            "verifiedTail": self._token_tail,
            "lastVerifiedAt": self._last_verified_at,
            "needsToken": bool(self._needs_token),
            "tokenRejected": bool(self._needs_token),
            "rejectedReason": self._rejected_reason,
            "rejectedAt": self._rejected_at,
            "prompt": (
                "The saved Crawlbase token stopped working and was deleted. "
                "Generate a new token to use the Crawlbase route."
                if self._needs_token
                else ""
            ),
            "cooldownSeconds": cooldown,
            "attempts": self._attempts,
            "progress": self._progress[-8:],
            "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }

    # -- token verification --------------------------------------------------- #

    def verify_token(self, token: str) -> tuple[bool, str]:
        """Test one token through the Smart AI Proxy. Returns (ok, detail)."""
        token = str(token or "").strip()
        if not token:
            return False, "no token"
        proxy = f"http://{PROXY_HOST}:{PROXY_PORT}"
        # urllib drops URL userinfo credentials on an HTTPS CONNECT tunnel;
        # Smart AI Proxy authenticates the username (the token) preemptively.
        auth = base64.b64encode(f"{token}:".encode("utf-8")).decode("ascii")
        request = urllib.request.Request(
            "https://api.ipify.org?format=json",
            headers={"User-Agent": UA, "Proxy-Authorization": f"Basic {auth}"},
        )
        # Crawlbase re-signs HTTPS with its own CA, so the probe ignores
        # certificate errors (the browser launch does the same).
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({"http": proxy, "https": proxy}),
            urllib.request.HTTPSHandler(context=ssl._create_unverified_context()),
        )
        try:
            with opener.open(request, timeout=35) as response:
                raw = response.read().decode("utf-8", "replace")
            if response.status == 200 and "ip" in raw:
                try:
                    ip = str(json.loads(raw).get("ip") or "")
                except ValueError:
                    ip = ""
                return True, f"exit IP {ip}" if ip else "proxy answered"
            return False, f"HTTP {response.status}"
        except urllib.error.HTTPError as error:
            detail = f"HTTP {error.code}"
            try:
                raw = error.read(1024).decode("utf-8", "replace").strip()
                payload = json.loads(raw)
                if isinstance(payload, dict):
                    message = str(payload.get("error") or payload.get("message") or "").strip()
                    status = str(payload.get("pc_status") or payload.get("status") or "").strip()
                    if message:
                        detail += f" ({_redact(message)[:180]})"
                    elif status:
                        detail += f" (pc_status {status})"
            except Exception:  # noqa: BLE001 - keep the status code alone
                pass
            return False, detail
        except Exception as error:  # noqa: BLE001
            return False, str(error)

    def ensure(self, reason: str = "startup") -> dict:
        """Startup check: validate the saved token, or acquire a new one.

        Only runs when the saved Proxy route is Crawlbase.  A healthy token
        is just tested; provisioning happens only when it is missing/broken.
        """
        if self._mode_get() != "crawlbase":
            self._set("standby", "Crawlbase is not the selected proxy route.")
            return self.view()
        if self.running():
            return self.view()
        token = str(self._token_get() or "")
        if token:
            ok, detail = self.verify_token(token)
            if ok:
                self._last_verified_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                self._token_tail = token[-4:]
                self._cooldown_until = 0.0
                self._needs_token = False
                self._rejected_reason = ""
                self._rejected_at = ""
                self._save_state()
                self._set("ready", f"Saved Crawlbase token works ({detail}).")
                self._append_log(f"token verified ({detail})")
                return self.view()
            self._append_log(f"saved token failed verification ({_redact(detail)}); deleting it and getting a new one")
            self.invalidate_saved_token(detail or "saved token failed verification")
        # It may have been fetched while we probed.
        if self.running():
            return self.view()
        return self.start(reason=reason, activate=False, force=False)

    def invalidate_saved_token(self, reason: str = "") -> dict:
        """Delete a non-working Crawlbase token and ask for a fresh one.

        Called from startup verification, proxy route tests and live chat/media
        errors that mention a rejected proxy credential.  The saved token is
        removed from settings.json immediately so the dead key is never reused;
        the view then carries ``needsToken``/``prompt`` for the Proxy/Setup UI.
        """
        token = str(self._token_get() or "")
        detail = _redact(str(reason or "Crawlbase rejected the saved token."), token)
        detail = detail.strip()[:240] or "Crawlbase rejected the saved token."
        with self._lock:
            self._needs_token = True
            self._rejected_reason = detail
            self._rejected_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            self._last_error = detail
            self._last_verified_at = ""
            self._token_tail = ""
            if callable(self._drop_token):
                try:
                    self._drop_token()
                except Exception:  # noqa: BLE001 - still record the rejection
                    pass
            self._save_state()
            if not self.running():
                self._set(
                    "needs_token",
                    "Saved Crawlbase token stopped working and was deleted. "
                    "Generate a new token to use the Crawlbase route.",
                )
        self._append_log(f"saved token deleted after rejection: {detail}")
        return self.view()

    # -- worker control ------------------------------------------------------- #

    def start(
        self,
        reason: str = "manual",
        activate: bool = False,
        force: bool = False,
    ) -> dict:
        with self._lock:
            if self.running():
                return self.view()
            now = time.time()
            if not force and self._cooldown_until > now:
                wait = int(self._cooldown_until - now) + 1
                self._set("cooldown", f"Crawlbase automation asked for a pause; try again in {wait}s.")
                return self.view()
            self._stop.clear()
            self._reason = str(reason or "manual")
            self._activate = bool(activate)
            self._last_error = ""
            self._progress = []
            self._attempts += 1
            self._set("working", "Starting Crawlbase signup…")
            self._append_log(f"--- run start ({self._reason}) ---")
            self._save_state()
            self._thread = threading.Thread(
                target=self._worker, name="crawlbase-auto", daemon=True
            )
            self._thread.start()
            return self.view()

    def note_manual_token(self, token: str) -> None:
        """Remember that the person pasted a token themselves."""
        token = str(token or "").strip()
        self._cooldown_until = 0.0
        self._last_error = ""
        if token:
            self._token_tail = token[-4:]
            self._needs_token = False
            self._rejected_reason = ""
            self._rejected_at = ""
        self._save_state()
        self._set("ready", "Crawlbase token saved manually." if token else "Crawlbase token cleared.")

    def stop(self) -> dict:
        self._stop.set()
        if self.running():
            self._set("stopping", "Stopping after the current step…")
            self._append_log("stop requested")
        else:
            self._set("idle", "Stopped.")
        return self.view()

    # -- helpers used by the worker ------------------------------------------ #

    def _sleep(self, seconds: float) -> None:
        end = time.time() + max(0.0, float(seconds))
        while time.time() < end:
            if self._stop.is_set():
                raise _Cancelled()
            if self._stop.wait(min(0.5, max(0.02, end - time.time()))):
                raise _Cancelled()

    def _step(self, note: str) -> None:
        if self._stop.is_set():
            raise _Cancelled()
        self._note = note
        self._progress.append(f"{time.strftime('%H:%M:%S')} {note}")
        self._progress = self._progress[-10:]
        self._append_log(note)

    def _new_email(self) -> str:
        last_error = ""
        for attempt in range(6):
            if self._stop.is_set():
                raise _Cancelled()
            try:
                data = _json_call(TEMP_ACCOUNT_URL)
                email = str(data.get("email") or "").strip()
                if email and "@" in email:
                    return email
                last_error = "temp.tf returned no email"
            except Exception as error:  # noqa: BLE001
                last_error = _redact(str(error))
            self._sleep(2.0 + attempt)
        raise RuntimeError(f"Could not get a temp.tf address ({last_error or 'empty answer'}).")

    def _poll_code(self, email: str, timeout: float = 200.0) -> str:
        deadline = time.time() + timeout
        last_error = ""
        while time.time() < deadline:
            if self._stop.is_set():
                raise _Cancelled()
            try:
                data = _json_call(TEMP_CHECK_URL, {"email": email, "wait": False})
                rows = data.get("data") or data.get("messages") or []
                if isinstance(rows, list) and rows:
                    for mail in reversed(rows):
                        code = extract_mail_code(mail)
                        if code:
                            return code
            except Exception as error:  # noqa: BLE001
                last_error = _redact(str(error))
            self._sleep(2.5)
        raise RuntimeError(
            "The Crawlbase sign-in mail did not arrive at temp.tf"
            + (f" ({last_error})" if last_error else "")
            + "."
        )

    @staticmethod
    def _visible(page, selector: str) -> bool:
        try:
            locator = page.locator(selector)
            return locator.count() > 0 and bool(locator.first.is_visible())
        except Exception:
            return False

    def _state_error(self, page) -> str:
        for selector in ("#login-email-error", "#login-ajax-error", "#login-verify-error"):
            try:
                locator = page.locator(selector)
                if locator.count() and locator.first.is_visible():
                    text = locator.first.inner_text().strip()
                    if text:
                        return text
            except Exception:
                pass
        return ""

    def _solve_captcha(self, page) -> None:
        self._step("Solving Crawlbase's animal captcha…")
        page.wait_for_selector("#c li", timeout=30000)
        page.wait_for_timeout(600)
        hashes = page.locator("#c li").evaluate_all("els => els.map(e => e.id)")
        picked = None
        for _round in range(4):
            if self._stop.is_set():
                raise _Cancelled()
            for hash_value in hashes:
                try:
                    result = page.evaluate(
                        """async (hash) => {
                            const r = await fetch('/captcha/image?c_hash=' + encodeURIComponent(hash) + '&verification_check=true', {
                                headers: { 'X-Requested-With': 'XMLHttpRequest' },
                            });
                            return [r.status, await r.text()];
                        }""",
                        hash_value,
                    )
                except Exception:
                    result = [0, ""]
                if result and result[0] == 200 and '"success":true' in str(result[1]):
                    picked = hash_value
                    break
            if picked:
                break
            self._sleep(1.5)
        if not picked:
            raise RuntimeError("Crawlbase's captcha did not reveal the matching image.")
        page.locator(f'#c li[id="{picked}"]').click()
        page.wait_for_function(
            "() => { const b = document.querySelector('#login-captcha-submit'); return b && !b.disabled; }",
            timeout=60000,
        )
        page.locator("#login-captcha-submit").click()
        self._sleep(3.0)

    def _submit_login(self, page) -> None:
        """Fill the email, press Continue, and get to the code or captcha step."""
        self._step("Submitting the temp.tf address to Crawlbase…")
        page.wait_for_selector("#login-email", timeout=30000)
        page.locator("#login-email").fill(self._email)
        submit = page.locator("#login-email-form button[type=submit]")
        for round_no in range(1, 9):
            if self._stop.is_set():
                raise _Cancelled()
            try:
                submit.click(timeout=10000)
            except Exception as error:  # noqa: BLE001
                self._append_log(f"Continue click failed: {_redact(str(error))}")
            state = ""
            error_text = ""
            deadline = time.time() + 22.0
            while time.time() < deadline:
                if self._stop.is_set():
                    raise _Cancelled()
                if self._visible(page, "#login-step-verify"):
                    state = "verify"
                    break
                if self._visible(page, "#login-captcha"):
                    state = "captcha"
                    break
                error_text = self._state_error(page)
                if error_text:
                    state = "error"
                    break
                page.wait_for_timeout(350)
            if state == "verify":
                return
            if state == "captcha":
                self._solve_captcha(page)
                if self._visible(page, "#login-step-verify"):
                    return
                error_text = self._state_error(page)
                if not error_text and self._visible(page, "#login-captcha"):
                    # The captcha did not take; one more pass.
                    continue
            if state == "error" or error_text:
                clean = _redact(error_text)
                low = clean.lower()
                self._append_log(f"login attempt {round_no}: {clean}")
                if "too many" in low or "wait a minute" in low or "rate" in low:
                    self._step("Crawlbase rate-limited the signup; waiting 65s before trying again…")
                    self._sleep(65.0)
                elif "minute" in low or "wait" in low:
                    self._step("Crawlbase asked us to slow down; waiting 30s…")
                    self._sleep(30.0)
                else:
                    self._step("Crawlbase declined that submit; pressing Continue again…")
                    self._sleep(3.0)
                    continue
            else:
                # No visible error, but still on the form: the first submit is
                # commonly rejected silently; press Continue again.
                self._step("No answer from the first submit; pressing Continue again…")
                self._sleep(3.0)
                # A captcha may have appeared while we waited.
                if self._visible(page, "#login-captcha"):
                    self._solve_captcha(page)
                if self._visible(page, "#login-step-verify"):
                    return
        raise RuntimeError("Crawlbase did not move past the email form.")

    def _read_console_token(self, page, context) -> str:
        """Wait for the console page and read the Smart AI Proxy token."""
        deadline = time.time() + 35.0
        token = ""
        while time.time() < deadline:
            if self._stop.is_set():
                raise _Cancelled()
            try:
                if "/login" not in page.url:
                    locator = page.locator(".js-console-key-val").first
                    if locator.count():
                        token = str(locator.get_attribute("data-regular") or "").strip()
                        if not token:
                            token = str(locator.get_attribute("data-js") or "").strip()
            except Exception:
                token = ""
            if token:
                break
            page.wait_for_timeout(500)
        if not token:
            try:
                html = page.content()
            except Exception:
                html = ""
            for pattern in (
                r'data-regular="([A-Za-z0-9_-]{16,64})"',
                r'data-token="([A-Za-z0-9_-]{16,64})"',
            ):
                match = re.search(pattern, html)
                if match:
                    token = match.group(1)
                    break
        if not token:
            raise RuntimeError("Crawlbase console page did not show a Smart AI Proxy token.")
        if token.lower().startswith("live_") or not TOKEN_RE.match(token):
            raise RuntimeError("Crawlbase console returned an unexpected token shape.")
        return token

    def _worker(self) -> None:
        page = None
        browser = None
        context = None
        pw = None
        try:
            self._email = self._new_email()
            self._append_log(f"temp.tf address: {self._email}")
            from playwright.sync_api import sync_playwright

            with sync_playwright() as pw:
                browser = pw.chromium.launch(
                    headless=True,
                    args=["--disable-blink-features=AutomationControlled"],
                )
                context = browser.new_context(
                    viewport={"width": 1366, "height": 900},
                    locale="en-US",
                    user_agent=UA,
                )
                page = context.new_page()
                self._step("Opening Crawlbase signup…")
                page.goto(LOGIN_URL, wait_until="domcontentloaded", timeout=60000)
                page.wait_for_timeout(1600)
                self._submit_login(page)
                if self._visible(page, "#login-step-verify"):
                    self._step("Waiting for the Crawlbase sign-in code at temp.tf…")
                    code = self._poll_code(self._email)
                    self._append_log(f"sign-in code received ({code[:2]}…)")
                    page.locator("#login-code").fill(code)
                    page.locator("#login-verify-submit").click(timeout=15000)
                    self._sleep(5.0)
                    # A rejected code leaves us on the login page.
                    if "/login?" in page.url and "verify=failed" in page.url:
                        error_text = self._state_error(page)
                        raise RuntimeError(
                            "Crawlbase rejected the sign-in code"
                            + (f": {_redact(error_text)}" if error_text else ".")
                        )
                token = self._read_console_token(page, context)
                self._step("Testing the new Crawlbase token through Smart AI Proxy…")
                ok, detail = self.verify_token(token)
                if not ok:
                    raise RuntimeError(f"The new Crawlbase token failed its proxy test ({_redact(detail)}).")
                self._save_token(token, bool(self._activate))
                with self._lock:
                    self._token_tail = token[-4:]
                    self._last_verified_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                    self._cooldown_until = 0.0
                    self._needs_token = False
                    self._rejected_reason = ""
                    self._rejected_at = ""
                    self._save_state()
                    self._last_error = ""
                    self._set("done", "Crawlbase token saved and tested.")
                self._append_log(f"token saved (…{token[-4:]}), {detail}")
        except _Cancelled:
            self._set("idle", "Crawlbase signup stopped.")
            self._append_log("stopped")
        except Exception as error:  # noqa: BLE001
            message = _redact(str(error), self._token_get() or "")
            with self._lock:
                self._last_error = message or "Crawlbase token automation failed."
                self._cooldown_until = time.time() + 300.0
                self._save_state()
                self._set("failed", "Crawlbase signup failed; retry after the pause or press Get token.")
            self._append_log(f"FAILED: {message}")
        finally:
            for closeable in (context, browser):
                try:
                    if closeable is not None:
                        closeable.close()
                except Exception:
                    pass
            # Playwright's context manager exits after the with block above;
            # nothing else to release here.
