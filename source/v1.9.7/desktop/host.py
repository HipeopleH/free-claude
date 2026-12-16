"""freeclaude desktop host.

This is the piece the browser-only preview cannot do:

* it serves the unified chat / control center from this folder,
* it owns the Capriole lane (start, stop, health, dashboard),
* it asks the real ``chat_server`` backend to stream answers,
* and it exposes the lane's settings to the in-app control center.

There is no second window.  The chat window is the whole app; this process is
its invisible local host.  The UI never receives a saved proxy password.  Only
this process reads ``%LOCALAPPDATA%\\freeclaude\\settings.json`` and hands the
bridge one line.
"""

from __future__ import annotations

import base64
import ctypes
import json
import mimetypes
import os
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from ctypes import wintypes
from pathlib import Path

import account_store
import apimodels_lane
import gptree_lane

APP_NAME = "freeclaude"
APP_VERSION = "1.9.7"

FROZEN = bool(getattr(sys, "frozen", False))
ROOT = Path(__file__).resolve().parent
BUNDLE = Path(getattr(sys, "_MEIPASS", ROOT))

if FROZEN:
    UI_DIR = BUNDLE / "ui"
    BACKEND_DIR = BUNDLE / "backend"
    BRIDGE_DIR = BUNDLE / "bridge"
    BROWSER_DIR = BUNDLE / "browser_agent"
    EXE_DIR = Path(sys.executable).resolve().parent
else:
    UI_DIR = ROOT.parent
    BACKEND_DIR = ROOT / "backend"
    BRIDGE_DIR = ROOT / "bridge"
    BROWSER_DIR = ROOT / "browser_agent"
    EXE_DIR = ROOT

LOCAL = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
DATA_DIR = Path(os.environ.get("FREECLAUDE_DATA") or (LOCAL / "freeclaude"))
SETTINGS_FILE = DATA_DIR / "settings.json"
LEGACY_SETTINGS = LOCAL / "freeclaude" / "settings.json"
HOST_LOG = DATA_DIR / "host.log"
BRIDGE_OUT = DATA_DIR / "host" / "bridge-console.log"
BROWSER_OUT = DATA_DIR / "host" / "browser-console.log"

LANE = "capriole"
LANE_LABEL = "Capriole"
INFINALL_LANE = "infinall"
INFINALL_LABEL = "Infinall"
DEFAULT_BRIDGE_PORT = 8792
DEFAULT_BROWSER_PORT = 8793
DEFAULT_INFINALL_PORT = 8794
INFINALL_STATE = DATA_DIR / "infinall.json"
INFINALL_MEDIA = DATA_DIR / "media"
INFINALL_OUT = DATA_DIR / "host" / "infinall.log"
INFINALL_RUNS = DATA_DIR / "infinall-runs"
INFINALL_DOWN_REASON = "Infinall servers are down right now. Account creation and model selection are paused until they come back."
GPTREE_LANE = "gptree"
GPTREE_LABEL = "GPTree"
DEFAULT_GPTREE_PORT = 8799
GPTREE_OUT = DATA_DIR / "host" / "gptree-bridge.log"
APIMODELS_LANE = "apimodels"
APIMODELS_LABEL = "APIModels"
DEFAULT_APIMODELS_PORT = 8800
APIMODELS_OUT = DATA_DIR / "host" / "apimodels-bridge.log"
CHAT_PORT_TRIES = (8895, 8896, 8897, 8898)
START_ON_LAUNCH_DEFAULT = True
# freeclaude-code starts the same engine without a browser window. It keeps the
# control API, both lanes and the model catalogue, and never opens Edge.
HEADLESS = "--headless" in sys.argv or os.environ.get("FREECLAUDE_HEADLESS") == "1"

# Only flat UI assets from the app root are served.  That keeps /desktop,
# settings.json and the bridge source out of reach even on loopback.
UI_SUFFIXES = {".html", ".js", ".css", ".svg", ".webp", ".png", ".ico", ".json", ".woff2", ".map"}
UI_MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".webp": "image/webp",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".json": "application/json; charset=utf-8",
    ".woff2": "font/woff2",
}

LOG_LOCK = threading.Lock()


def log(message: str) -> None:
    line = f"[{time.strftime('%H:%M:%S')}] {message}"
    try:
        print(line)
    except Exception:
        pass
    with LOG_LOCK:
        try:
            HOST_LOG.parent.mkdir(parents=True, exist_ok=True)
            if HOST_LOG.exists() and HOST_LOG.stat().st_size > 2_000_000:
                HOST_LOG.write_text("", encoding="utf-8")
            with HOST_LOG.open("a", encoding="utf-8") as handle:
                handle.write(line + "\n")
        except OSError:
            pass


# --------------------------------------------------------------------------- #
# settings
# --------------------------------------------------------------------------- #


def load_settings() -> dict:
    for path in (SETTINGS_FILE, LEGACY_SETTINGS):
        try:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
        except Exception:
            continue
        if isinstance(data, dict):
            return data
    return {}


def save_settings(data: dict) -> None:
    SETTINGS_FILE.parent.mkdir(parents=True, exist_ok=True)
    temp = SETTINGS_FILE.with_suffix(".tmp")
    temp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    temp.replace(SETTINGS_FILE)


def is_scrape_do(host: str) -> bool:
    return str(host or "").strip().lower().endswith("scrape.do")


# Windows DPAPI binds a secret to the signed-in Windows account. The saved
# token and custom password are stored as ciphertext, so copying settings.json
# to another PC does not hand over the credential.
_SECRET_ENTROPY = b"freeclaude.proxy.v1"
_CRYPTPROTECT_UI_FORBIDDEN = 0x1


class _DataBlob(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]


def _secret_blob(data: bytes) -> tuple[_DataBlob, ctypes.Array]:
    buffer = ctypes.create_string_buffer(data, len(data))
    return _DataBlob(len(data), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_char))), buffer


def _dpapi(protect: bool, data: bytes) -> bytes:
    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    blob_in, _keep_in = _secret_blob(data)
    entropy, _keep_entropy = _secret_blob(_SECRET_ENTROPY)
    blob_out = _DataBlob()
    if protect:
        call = crypt32.CryptProtectData
    else:
        call = crypt32.CryptUnprotectData
    call.argtypes = [
        ctypes.POINTER(_DataBlob),
        ctypes.c_void_p,
        ctypes.POINTER(_DataBlob),
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(_DataBlob),
    ]
    call.restype = wintypes.BOOL
    ok = call(
        ctypes.byref(blob_in),
        None,
        ctypes.byref(entropy),
        None,
        None,
        _CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(blob_out),
    )
    if not ok:
        raise OSError(ctypes.get_last_error(), "Windows could not unlock the saved secret.")
    try:
        return ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        kernel32.LocalFree(blob_out.pbData)


def protect_secret(text: str) -> str:
    text = str(text or "")
    if not text:
        return ""
    try:
        return base64.b64encode(_dpapi(True, text.encode("utf-8"))).decode("ascii")
    except Exception as error:  # noqa: BLE001 - report instead of storing plaintext
        log(f"proxy: could not encrypt the saved secret: {error}")
        raise ValueError(
            "Windows could not encrypt the saved secret, so it was not stored."
        ) from error


def unprotect_secret(blob: str) -> str:
    blob = str(blob or "")
    if not blob:
        return ""
    try:
        return _dpapi(False, base64.b64decode(blob)).decode("utf-8")
    except Exception as error:  # noqa: BLE001 - a missing token is recoverable
        log(f"proxy: could not decrypt the saved secret: {error}")
        return ""


def proxy_route(settings: dict) -> dict:
    """Resolve the saved proxy choice into one active route.

    The four routes are exclusive: ``direct``, ``pool``, ``simplyproxies`` and
    ``custom``.  Older settings kept a single exit under ``proxy.capriole``;
    the custom store absorbs those on read, so an upgrade keeps the route the
    user last had.  A saved ``proxyscrape`` or scrape.do route is retired; when
    SimplyProxies credentials exist they take over, otherwise it stays direct.
    """
    route = settings.get("proxy")
    if not isinstance(route, dict):
        route = {}
    free_raw = route.get("free") if isinstance(route.get("free"), dict) else {}
    custom_raw = route.get("custom") if isinstance(route.get("custom"), dict) else {}
    sp_raw = route.get("simplyproxies") if isinstance(route.get("simplyproxies"), dict) else {}
    legacy = route.get("capriole") if isinstance(route.get("capriole"), dict) else {}

    legacy_host = str(legacy.get("host") or "").strip()
    legacy_user = str(legacy.get("username") or "").strip()
    legacy_pass = str(legacy.get("password") or "")
    legacy_scrape = bool(legacy_host) and is_scrape_do(legacy_host)

    custom_host = str(
        custom_raw.get("host") or (legacy_host if legacy_host and not legacy_scrape else "")
    ).strip()
    custom_port = str(
        custom_raw.get("port") or (legacy.get("port") if legacy_host and not legacy_scrape else "")
    ).strip()
    custom_user = str(
        custom_raw.get("username") or (legacy_user if legacy_host and not legacy_scrape else "")
    ).strip()
    custom_password = unprotect_secret(str(custom_raw.get("password_enc") or ""))
    if not custom_password and legacy_host and not legacy_scrape:
        custom_password = legacy_pass
    custom_rotate = bool(custom_raw.get("rotate_on_dead", legacy.get("rotate_on_dead", True)))
    # Some paid exits only speak TLS to the proxy (SimplyProxies is one). A
    # scheme pasted into the host field is honoured too, so an old entry keeps
    # working after this flag existed.
    custom_tls = bool(custom_raw.get("tls", False))
    lowered_host = custom_host.lower()
    if lowered_host.startswith("https://"):
        custom_tls = True
        custom_host = custom_host[8:]
    elif lowered_host.startswith("http://"):
        custom_host = custom_host[7:]

    sp_user = str(sp_raw.get("username") or "").strip()
    sp_password = unprotect_secret(str(sp_raw.get("password_enc") or ""))
    sp_host = str(sp_raw.get("host") or "").strip() or "proxy.simplyproxies.com"
    sp_port = str(sp_raw.get("port") or "").strip() or "6889"
    sp_endpoints = [f"{sp_host}:{sp_port}"] if sp_host else []

    mode = str(route.get("mode") or "").strip().lower()
    if mode in {"scrape.do", "proxyscrape"}:
        # Retired routes: a saved SimplyProxies account keeps the lane working,
        # otherwise the old provider cannot be migrated and the route is direct.
        mode = "simplyproxies" if (sp_user and sp_password) else "direct"
    if mode not in {"direct", "pool", "simplyproxies", "custom"}:
        if bool(free_raw.get("enabled", False)):
            mode = "pool"
        elif sp_user and sp_password:
            mode = "simplyproxies"
        elif legacy_host and legacy_user and not legacy_scrape:
            mode = "custom"
        elif custom_host and custom_user:
            mode = "custom"
        else:
            mode = "direct"

    host, port, username, password = custom_host, custom_port or "8000", custom_user, custom_password
    tls = custom_tls
    if mode == "simplyproxies":
        host, port, username, password = sp_host, sp_port, sp_user, sp_password
        # SimplyProxies only answers TLS to the proxy on 6889; 6890 is SOCKS5.
        tls = True

    sources = [
        str(url).strip()
        for url in (free_raw.get("sources") or [])
        if str(url or "").strip().startswith(("http://", "https://"))
    ]
    return {
        "mode": mode,
        "capriole": {
            "host": host,
            "port": port,
            "username": username,
            "password": password,
            "tls": tls,
            "enabled": mode in {"simplyproxies", "custom"},
            "rotate_on_dead": custom_rotate,
        },
        "simplyproxies": {
            "username": sp_user,
            "password": sp_password,
            "host": sp_host,
            "port": sp_port,
            "endpoints": sp_endpoints,
        },
        "custom": {
            "host": custom_host,
            "port": custom_port,
            "username": custom_user,
            "password": custom_password,
            "tls": custom_tls,
            "rotate_on_dead": custom_rotate,
        },
        "free": {
            "enabled": mode == "pool",
            "sources": sources,
        },
    }


def capriole_exit_line(route: dict) -> str:
    # The free list and direct are alternatives to a saved exit, not something
    # to mix with it: when either is selected the saved exit is ignored.
    mode = str(route.get("mode") or "direct")
    if mode != "custom":
        return ""
    dc = route["capriole"]
    if not (dc["host"] and dc["port"] and dc["username"] and dc["password"]):
        return ""
    return f"{dc['host']}:{dc['port']}:{dc['username']}:{dc['password']}"


def simplyproxies_pool(route: dict) -> list[str]:
    """One ``host:port:user:pass`` line for the Capriole bridge."""
    sp = route.get("simplyproxies") or {}
    user = str(sp.get("username") or "")
    password = str(sp.get("password") or "")
    if not (user and password):
        return []
    host = str(sp.get("host") or "")
    port = str(sp.get("port") or "")
    if not (host and port):
        return []
    return [f"{host}:{port}:{user}:{password}"]


def bridge_port(settings: dict) -> int:
    ports = settings.get("ports")
    if isinstance(ports, dict):
        try:
            value = int(ports.get(LANE) or 0)
            if 1 <= value <= 65535:
                return value
        except (TypeError, ValueError):
            pass
    return DEFAULT_BRIDGE_PORT


def browser_port(settings: dict) -> int:
    ports = settings.get("ports")
    if isinstance(ports, dict):
        try:
            value = int(ports.get("browser") or 0)
            if 1 <= value <= 65535:
                return value
        except (TypeError, ValueError):
            pass
    return DEFAULT_BROWSER_PORT


# --------------------------------------------------------------------------- #
# lane process
# --------------------------------------------------------------------------- #


def _node_candidates(settings: dict) -> list[str]:
    found: list[str] = []
    custom = str(settings.get("node_path") or "").strip()
    if custom:
        found.append(custom)
    for folder in (BUNDLE / "node", EXE_DIR / "node", ROOT / "node"):
        for name in ("node.exe", "node"):
            found.append(str(folder / name))
    recorded = DATA_DIR / "node-path.txt"
    try:
        value = recorded.read_text(encoding="utf-8").strip()
        if value:
            found.append(value)
    except OSError:
        pass
    found += [
        str(Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "nodejs" / "node.exe"),
        str(Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / "nodejs" / "node.exe"),
        shutil.which("node") or "",
    ]
    return [row for row in found if row]


def node_exe(settings: dict) -> str:
    for candidate in _node_candidates(settings):
        try:
            if Path(candidate).is_file():
                return candidate
        except OSError:
            continue
    return ""


def bridge_folder(settings: dict) -> Path | None:
    custom = os.environ.get("FREECLAUDE_BRIDGE") or settings.get("bridge_dir") or ""
    candidates = [Path(str(custom))] if custom else []
    candidates += [BRIDGE_DIR, ROOT / "bridge", BUNDLE / "bridge"]
    for candidate in candidates:
        try:
            if (candidate / "src" / "index.mjs").is_file():
                return candidate.resolve()
        except OSError:
            continue
    return None


def infinall_port(settings: dict) -> int:
    ports = settings.get("ports")
    if isinstance(ports, dict):
        try:
            value = int(ports.get("infinall") or 0)
            if 1 <= value <= 65535:
                return value
        except (TypeError, ValueError):
            pass
    return DEFAULT_INFINALL_PORT


def infinall_route(settings: dict) -> dict:
    """The Infinall lane borrows the Capriole route. One proxy config, both lanes."""
    route = proxy_route(settings)
    urls: list[str] = []
    if route["mode"] == "simplyproxies":
        sp = route["simplyproxies"]
        user = str(sp.get("username") or "")
        password = str(sp.get("password") or "")
        if user and password:
            user = urllib.parse.quote(user, safe="")
            password = urllib.parse.quote(password, safe="")
            for endpoint in sp.get("endpoints") or []:
                urls.append(f"https://{user}:{password}@{endpoint}")
    elif route["mode"] == "custom":
        cap = route["capriole"]
        if cap["host"] and cap["port"] and cap["username"] and cap["password"]:
            user = urllib.parse.quote(str(cap["username"]), safe="")
            password = urllib.parse.quote(str(cap["password"]), safe="")
            scheme = "https" if cap.get("tls") else "http"
            urls.append(f"{scheme}://{user}:{password}@{cap['host']}:{cap['port']}")
    # A proxy saved on the old Infinall card still works until the route is set.
    info = settings.get("infinall")
    legacy = str(info.get("proxy") or "").strip() if isinstance(info, dict) else ""
    if not urls and legacy:
        urls.append(legacy)
    return {"mode": route["mode"], "urls": urls}


def infinall_proxies(settings: dict) -> list[str]:
    return infinall_route(settings)["urls"]


def _route_static_urls(route: dict) -> list[str]:
    """Exit URLs the saved route already carries (no network download)."""
    urls: list[str] = []
    mode = route.get("mode")
    if mode == "simplyproxies":
        sp = route["simplyproxies"]
        user = str(sp.get("username") or "")
        password = str(sp.get("password") or "")
        if user and password:
            user = urllib.parse.quote(user, safe="")
            password = urllib.parse.quote(password, safe="")
            for endpoint in sp.get("endpoints") or []:
                urls.append(f"https://{user}:{password}@{endpoint}")
    elif mode == "custom":
        cap = route["capriole"]
        if cap["host"] and cap["port"] and cap["username"] and cap["password"]:
            user = urllib.parse.quote(str(cap["username"]), safe="")
            password = urllib.parse.quote(str(cap["password"]), safe="")
            scheme = "https" if cap.get("tls") else "http"
            urls.append(f"{scheme}://{user}:{password}@{cap['host']}:{cap['port']}")
    return urls


def route_summary(settings: dict) -> dict:
    """Cheap description of the shared proxy route for lane panels (no I/O)."""
    route = proxy_route(settings)
    mode = route["mode"]
    urls = _route_static_urls(route)
    if mode == "pool":
        count = 0
        note = "The free list is downloaded when a signup starts."
    elif urls:
        count = len(urls)
        note = ""
    elif mode in ("custom", "simplyproxies"):
        count = 0
        note = "The saved route is missing credentials or endpoints."
    else:
        count = 0
        note = ""
    return {"mode": mode, "count": count, "note": note}


def route_exits(settings: dict, limit: int = 8) -> dict:
    """Resolve the Proxy page route into signup exit URLs.

    GPTree shares the same Proxy page route as Capriole and Infinall: ``direct``, the free ``pool``, ``simplyproxies`` or ``custom``.
    The returned URLs are curl/undici-ready (scheme + credentials), except for
    pool entries which are plain ``http://host:port``.
    """
    route = proxy_route(settings)
    mode = route["mode"]
    urls = _route_static_urls(route)
    note = ""
    if mode == "pool":
        try:
            pool, note = free_proxies.load(settings)
        except Exception as error:  # noqa: BLE001 - a dead list must not kill the lane
            pool, note = [], f"The free proxy list failed: {error}"
        urls = [f"http://{entry}" if "://" not in entry else entry for entry in pool[:limit]]
    return {"mode": mode, "urls": urls[:limit], "note": note}


def gptree_port(settings: dict) -> int:
    ports = settings.get("ports") if isinstance(settings.get("ports"), dict) else {}
    try:
        value = int(ports.get("gptree") or 0)
    except (TypeError, ValueError):
        value = 0
    if 1024 < value < 65536:
        return value
    return DEFAULT_GPTREE_PORT


def gptree_bridge_folder() -> Path | None:
    custom = os.environ.get("FREECLAUDE_GPTREE") or ""
    candidates: list[Path] = []
    if custom:
        candidates.append(Path(custom).expanduser())
    candidates += [ROOT / "gptree", BUNDLE / "gptree-node"]
    for candidate in candidates:
        try:
            if (candidate / "bridge.mjs").is_file():
                return candidate
        except OSError:
            continue
    return None


def lane_auto_delete_dead(settings: dict, lane: str) -> bool:
    info = settings.get(lane) if isinstance(settings, dict) else None
    return bool(isinstance(info, dict) and info.get("auto_delete_dead"))


def gptree_accounts() -> list[dict]:
    """Every usable GPTree account, newest row per email."""
    path = DATA_DIR / "gptree" / "state" / "accounts.jsonl"
    return [
        row
        for row in account_store.latest_rows(path)
        if row.get("apiToken") and not account_store.is_dead(row)
    ]


def gptree_account() -> dict:
    """The newest active account the signup lane wrote, if any."""
    rows = gptree_accounts()
    for row in reversed(rows):
        if str(row.get("status") or "") == "active":
            return row
    return rows[-1] if rows else {}


def apimodels_port(settings: dict) -> int:
    ports = settings.get("ports") if isinstance(settings.get("ports"), dict) else {}
    try:
        value = int(ports.get("apimodels") or 0)
    except (TypeError, ValueError):
        value = 0
    if 1024 < value < 65536:
        return value
    return DEFAULT_APIMODELS_PORT


def apimodels_bridge_folder() -> Path | None:
    custom = os.environ.get("FREECLAUDE_APIMODELS") or ""
    candidates: list[Path] = []
    if custom:
        candidates.append(Path(custom).expanduser())
    candidates += [
        ROOT / "apimodels",
        BUNDLE / "apimodels",
        BUNDLE / "apimodels-node",
        BUNDLE.parent / "apimodels",
    ]
    for candidate in candidates:
        try:
            if (candidate / "bridge.mjs").is_file():
                return candidate
        except OSError:
            continue
    return None


def apimodels_accounts() -> list[dict]:
    """Every usable APIModels account, newest row per email."""
    path = DATA_DIR / "apimodels" / "state" / "accounts.jsonl"
    return [
        row
        for row in account_store.latest_rows(path)
        if row.get("apiKey") and not account_store.is_dead(row)
    ]


def apimodels_account() -> dict:
    """The newest active APIModels account that has an API key, if any."""
    rows = apimodels_accounts()
    for row in reversed(rows):
        if str(row.get("status") or "") == "active" and row.get("apiKey"):
            return row
    for row in reversed(rows):
        if row.get("apiKey"):
            return row
    return {}


def infinall_folder() -> Path | None:
    custom = os.environ.get("FREECLAUDE_INFINALL") or ""
    candidates = [Path(custom)] if custom else []
    candidates += [ROOT / "infinall", BUNDLE / "infinall"]
    for candidate in candidates:
        try:
            if (candidate / "bridge.mjs").is_file():
                return candidate.resolve()
        except OSError:
            continue
    return None


def write_infinall_state(account: dict) -> None:
    """The bridge reads this file; it holds the refresh cookie, not a password."""
    INFINALL_STATE.parent.mkdir(parents=True, exist_ok=True)
    temp = INFINALL_STATE.with_suffix(".tmp")
    temp.write_text(json.dumps(account, indent=2) + "\n", encoding="utf-8")
    temp.replace(INFINALL_STATE)


def read_infinall_state() -> dict:
    try:
        data = json.loads(INFINALL_STATE.read_text(encoding="utf-8-sig"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def browser_agent_folder() -> Path | None:
    custom = os.environ.get("FREECLAUDE_BROWSER_AGENT") or ""
    candidates = [Path(custom)] if custom else []
    candidates += [BROWSER_DIR, ROOT / "browser_agent", BUNDLE / "browser_agent"]
    for candidate in candidates:
        try:
            if (candidate / "server.mjs").is_file():
                return candidate.resolve()
        except OSError:
            continue
    return None


def port_open(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.4)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def get_json(url: str, timeout: float = 1.2):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(url, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def post_json(url: str, body: dict | None = None, timeout: float = 6.0):
    """POST a JSON body to a loopback helper, never through a proxy."""
    data = json.dumps(body or {}).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=data,
        headers={"content-type": "application/json"},
        method="POST",
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def _taskkill(pid: int) -> None:
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        subprocess.run(
            ["taskkill", "/PID", str(int(pid)), "/T", "/F"],
            creationflags=flags,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
    except Exception:
        pass


def _pid_alive(pid: int) -> bool:
    if not pid or int(pid) <= 0:
        return False
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        done = subprocess.run(
            ["tasklist", "/FI", f"PID eq {int(pid)}", "/NH"],
            capture_output=True,
            creationflags=flags,
            timeout=6,
        )
        text = (done.stdout or b"").decode("utf-8", "replace")
        return str(int(pid)) in text.split()
    except Exception:
        return False


def _pid_command(pid: int) -> str:
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    script = (
        f"(Get-CimInstance Win32_Process -Filter 'ProcessId={int(pid)}' "
        "-ErrorAction SilentlyContinue).CommandLine"
    )
    try:
        done = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True,
            creationflags=flags,
            timeout=8,
        )
        return (done.stdout or b"").decode("utf-8", "replace").strip()
    except Exception:
        return ""


def _listener_pid(port: int) -> int:
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    script = (
        f"Get-NetTCPConnection -LocalPort {int(port)} -State Listen "
        "-ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess"
    )
    try:
        done = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True,
            creationflags=flags,
            timeout=8,
        )
        text = (done.stdout or b"").decode("utf-8", "replace").strip()
        return int(text.splitlines()[0]) if text else 0
    except Exception:
        return 0


class Bridge:
    """One Capriole guest lane, with an explicit lifecycle and real restarts."""

    def __init__(self, port: int):
        self.port = int(port)
        self.proc: subprocess.Popen | None = None
        self.owned = False
        self.adopted_pid = 0
        self._lock = threading.Lock()
        self.last_error = ""
        self.started_at = 0.0
        self.state = "down"
        self.state_note = ""
        self.state_since = time.time()
        self.free_note = ""
        self.free_pool = 0
        self._monitor_stop = threading.Event()
        self._monitor_thread = threading.Thread(
            target=self._monitor, name="bridge-monitor", daemon=True
        )
        self._monitor_thread.start()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def dashboard_url(self) -> str:
        return self.base_url + "/"

    def _set_state(self, state: str, note: str = "") -> None:
        if state != self.state:
            self.state = state
            self.state_since = time.time()
            log(f"bridge: {state}{' - ' + note if note else ''}")
        self.state_note = note

    def health(self) -> dict | None:
        try:
            payload = get_json(self.base_url + "/health", 1.0)
            if payload.get("ok") and payload.get("lane") == LANE:
                return payload
        except Exception:
            return None
        return None

    def session(self) -> dict:
        try:
            return get_json(self.base_url + "/__bridge/session", 1.0)
        except Exception:
            return {}

    def running(self) -> bool:
        return self.state == "up"

    # -- ownership --------------------------------------------------------- #

    @property
    def _pid_file(self) -> Path:
        return DATA_DIR / "host" / "bridge.pid.json"

    def _read_pid(self) -> dict:
        try:
            data = json.loads(self._pid_file.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _write_pid(self) -> None:
        try:
            self._pid_file.parent.mkdir(parents=True, exist_ok=True)
            self._pid_file.write_text(
                json.dumps(
                    {
                        "pid": self.proc.pid if self.proc else 0,
                        "port": self.port,
                        "started": time.time(),
                    }
                ),
                encoding="utf-8",
            )
        except Exception:
            pass

    def _clear_pid(self) -> None:
        try:
            self._pid_file.unlink()
        except OSError:
            pass

    def _wait_port_closed(self, seconds: float) -> bool:
        deadline = time.time() + seconds
        while time.time() < deadline:
            if not port_open(self.port):
                return True
            time.sleep(0.15)
        return not port_open(self.port)

    def _reclaim_stale(self) -> bool:
        """Kill a lane this app left behind so the port can be reused."""
        record = self._read_pid()
        record_port = int(record.get("port") or 0)
        record_pid = int(record.get("pid") or 0) if record_port == self.port else 0
        listener = _listener_pid(self.port)
        for pid in [record_pid, listener]:
            if not pid or not _pid_alive(pid):
                continue
            command = _pid_command(pid).lower()
            # Only kill something that is either the PID we wrote or a node
            # process running index.mjs. Never kill an unrelated app.
            if pid != record_pid and "index.mjs" not in command:
                continue
            log(f"bridge: reclaiming stale process {pid}")
            _taskkill(pid)
            if self._wait_port_closed(8.0):
                self._clear_pid()
                return True
        return not port_open(self.port)

    # -- lifecycle --------------------------------------------------------- #

    def env(self, settings: dict) -> dict:
        env = os.environ.copy()
        env["CAPRIOLE_BRIDGE_PORT"] = str(self.port)
        env["BRIDGE_PORT"] = str(self.port)
        home = str(settings.get("bridge_home") or "").strip()
        env["CAPRIOLE_BRIDGE_HOME"] = home or str(LOCAL / "capriole-bridge")
        route = proxy_route(settings)
        line = capriole_exit_line(route)
        self.free_note = ""
        self.free_pool = 0
        env.pop("CAPRIOLE_PROXY_POOL_LABEL", None)
        env.pop("CAPRIOLE_PROXY_POOL_TLS", None)
        env.pop("CAPRIOLE_PROXY_TLS", None)
        if line:
            env["CAPRIOLE_PROXY"] = line
            env["CAPRIOLE_REQUIRE_PROXY"] = "1"
            env.pop("CAPRIOLE_PROXY_POOL", None)
            if route["capriole"].get("tls"):
                env["CAPRIOLE_PROXY_TLS"] = "1"
        elif route["mode"] == "simplyproxies":
            # One rotating endpoint. The bridge keeps one exit for the whole
            # guest session and moves to a fresh IP only when Capriole's
            # five-message allowance is spent.
            pool = simplyproxies_pool(route)
            if pool:
                env["CAPRIOLE_PROXY_POOL"] = "\n".join(pool)
                env["CAPRIOLE_PROXY_POOL_LABEL"] = "simplyproxies"
                env["CAPRIOLE_PROXY_POOL_TLS"] = "1"
                env["CAPRIOLE_REQUIRE_PROXY"] = "1"
                env.pop("CAPRIOLE_PROXY", None)
                log(f"bridge: SimplyProxies exit {pool[0].split(':')[0]}")
            else:
                env.pop("CAPRIOLE_PROXY", None)
                env.pop("CAPRIOLE_PROXY_POOL", None)
                env.pop("CAPRIOLE_PROXY_POOL_TLS", None)
                env["CAPRIOLE_REQUIRE_PROXY"] = "1"
                log("bridge: the SimplyProxies route has no saved credentials")
        elif route["mode"] == "custom":
            # The route is selected but its credentials are missing. Refuse to
            # chat direct instead of quietly spending this PC's five messages.
            env.pop("CAPRIOLE_PROXY", None)
            env.pop("CAPRIOLE_PROXY_POOL", None)
            env["CAPRIOLE_REQUIRE_PROXY"] = "1"
            log("bridge: the selected proxy route has no saved credentials")
        elif route["free"]["enabled"]:
            # Public lists are best effort. Download and keep the exits that
            # answer now; the bridge rotates through them. If none answer, the
            # lane is direct and the UI says so instead of pretending.
            try:
                pool, note = free_proxies.load(settings)
            except Exception as error:  # noqa: BLE001 - never lose the lane to this
                pool, note = [], f"The free proxy list failed: {error}"
            self.free_note = note
            self.free_pool = len(pool)
            if pool:
                env["CAPRIOLE_PROXY_POOL"] = "\n".join(pool)
                env["CAPRIOLE_REQUIRE_PROXY"] = "1"
                env.pop("CAPRIOLE_PROXY", None)
                log(f"bridge: free proxy pool with {len(pool)} entries")
            else:
                env.pop("CAPRIOLE_PROXY", None)
                env.pop("CAPRIOLE_PROXY_POOL", None)
                env.pop("CAPRIOLE_REQUIRE_PROXY", None)
                log(f"bridge: {note}")
        else:
            env.pop("CAPRIOLE_PROXY", None)
            env.pop("CAPRIOLE_PROXY_POOL", None)
            env.pop("CAPRIOLE_REQUIRE_PROXY", None)
        env["CAPRIOLE_ROTATE_ON_DEAD"] = "1" if route["capriole"]["rotate_on_dead"] else "0"
        # Capriole binds a guest session to the address that loaded the page.
        # A Custom route that points at scrape.do still needs its session
        # pinned; every other route keeps one exit per browser launch already.
        scrape_host = (
            str(route["capriole"].get("host") or "") if route["mode"] == "custom" else ""
        )
        if line and is_scrape_do(scrape_host):
            env["CAPRIOLE_SCRAPE_SESSION"] = "1"
            env.pop("CAPRIOLE_ROTATE_MODE", None)
        else:
            env.pop("CAPRIOLE_SCRAPE_SESSION", None)
            env.pop("CAPRIOLE_ROTATE_MODE", None)
        # A launcher compatibility shim makes Edge exit before it opens a page.
        env.pop("__COMPAT_LAYER", None)
        return env

    def start(self, settings: dict) -> bool:
        with self._lock:
            if self.proc is not None and self.proc.poll() is None:
                return True
            health = self.health()
            if health:
                self.owned = False
                self.adopted_pid = 0
                record = self._read_pid()
                if int(record.get("port") or 0) == self.port:
                    pid = int(record.get("pid") or 0)
                    if pid and _pid_alive(pid):
                        self.adopted_pid = pid
                self.last_error = ""
                self._set_state("up", "")
                return True
            if port_open(self.port):
                if not self._reclaim_stale():
                    self.last_error = f"port {self.port} is already used by another app"
                    self._set_state("failed", self.last_error)
                    log(f"bridge: {self.last_error}")
                    return False
            folder = bridge_folder(settings)
            if not folder:
                self.last_error = "the capriole bridge folder is missing"
                self._set_state("failed", self.last_error)
                log(f"bridge: {self.last_error}")
                return False
            node = node_exe(settings)
            if not node:
                self.last_error = "Node.js was not found (install it or set node_path)"
                self._set_state("failed", self.last_error)
                log(f"bridge: {self.last_error}")
                return False
            BRIDGE_OUT.parent.mkdir(parents=True, exist_ok=True)
            output = BRIDGE_OUT.open("ab")
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            try:
                self.proc = subprocess.Popen(
                    [node, "src/index.mjs"],
                    cwd=str(folder),
                    env=self.env(settings),
                    stdin=subprocess.DEVNULL,
                    stdout=output,
                    stderr=subprocess.STDOUT,
                    creationflags=flags,
                    close_fds=True,
                )
            except OSError as error:
                self.last_error = str(error)
                self._set_state("failed", "The lane could not be started.")
                log(f"bridge: could not start: {error}")
                return False
            finally:
                try:
                    output.close()
                except Exception:
                    pass
            self.owned = True
            self.adopted_pid = 0
            self.last_error = ""
            self.started_at = time.time()
            self._write_pid()
            self._set_state("starting", "Starting the guest lane…")
            log(f"bridge: started {node} src/index.mjs on port {self.port}")
            return True

    def mark_starting(self, note: str = "Starting the guest lane\u2026") -> None:
        """Declare the boot before the spawn thread runs, so the first UI read
        after launch shows "starting", never a bogus "not running"."""
        if self.state in ("down", "failed"):
            self.last_error = ""
            self._set_state("starting", note)

    def wait_ready(self, seconds: float = 30.0) -> bool:
        deadline = time.time() + seconds
        while time.time() < deadline:
            if self.health():
                self.last_error = ""
                self._set_state("up", "")
                return True
            if self.state == "failed":
                return False
            time.sleep(0.3)
        self.last_error = f"the bridge did not answer on port {self.port}"
        self._set_state("failed", "The lane did not start. Open the log for the reason.")
        return False

    def stop(self) -> None:
        self._set_state("stopping", "")
        proc = self.proc
        self.proc = None
        pid = 0
        if proc is not None and proc.poll() is None:
            pid = proc.pid
        if not pid and self.adopted_pid:
            pid = self.adopted_pid
        if not pid:
            record = self._read_pid()
            if int(record.get("port") or 0) == self.port:
                pid = int(record.get("pid") or 0)
        if not pid and port_open(self.port):
            candidate = _listener_pid(self.port)
            if candidate:
                command = _pid_command(candidate).lower()
                if "index.mjs" in command:
                    pid = candidate
        if pid and _pid_alive(pid):
            _taskkill(pid)
        if proc is not None:
            try:
                proc.wait(timeout=6)
            except Exception:
                pass
        self._wait_port_closed(8.0)
        self.owned = False
        self.adopted_pid = 0
        self._clear_pid()
        self.last_error = ""
        self._set_state("down", "")
        log("bridge: stopped")

    def restart(self, settings: dict, wait: bool = True) -> bool:
        self.stop()
        if port_open(self.port):
            self.last_error = f"port {self.port} is still in use after stopping"
            self._set_state("failed", self.last_error)
            log(f"bridge: {self.last_error}")
            return False
        if not self.start(settings):
            return False
        if not wait:
            return True
        return self.wait_ready(30.0)

    def _monitor(self) -> None:
        misses = 0
        while not self._monitor_stop.is_set():
            if self.state in ("stopping", "down"):
                misses = 0
                self._monitor_stop.wait(0.6)
                continue
            proc = self.proc
            if self.health():
                misses = 0
                if self.state != "up":
                    self._set_state("up", "")
                self.last_error = ""
                self._monitor_stop.wait(2.0)
                continue
            misses += 1
            if proc is not None and proc.poll() is not None:
                self.last_error = f"the bridge exited (code {proc.returncode})"
                self._set_state("failed", "The lane stopped. Open the log for the reason.")
                self._clear_pid()
                self._monitor_stop.wait(1.0)
                continue
            if self.state == "starting":
                if time.time() - self.state_since > 45:
                    self.last_error = f"the bridge did not answer on port {self.port} within 45s"
                    self._set_state("failed", "The lane did not start. Open the log for the reason.")
                else:
                    self._monitor_stop.wait(0.35)
                    continue
            elif self.state == "up" and misses >= 3:
                self.last_error = f"the bridge stopped answering on port {self.port}"
                self._set_state("failed", "The lane stopped answering. Restart it.")
            self._monitor_stop.wait(1.0)

    def tail_log(self, lines: int = 160, home: Path | None = None) -> str:
        path = (home or LOCAL / "capriole-bridge") / "bridge.log"
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""
        return "\n".join(text.splitlines()[-lines:])


# --------------------------------------------------------------------------- #
# incomparable second lane: Infinall
# --------------------------------------------------------------------------- #


class InfinallBridge:
    """The Infinall lane. Talks to app.infinall.ai through a tiny Node sidecar."""

    def __init__(self, port: int):
        self.port = int(port)
        self.proc: subprocess.Popen | None = None
        self._lock = threading.Lock()
        self.last_error = ""
        self.state = "down"
        self.state_note = ""
        self.state_since = time.time()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def _set_state(self, state: str, note: str = "") -> None:
        if state != self.state:
            self.state = state
            self.state_since = time.time()
            log(f"infinall: {state}{' - ' + note if note else ''}")
        self.state_note = note

    def health(self) -> dict | None:
        try:
            payload = get_json(self.base_url + "/health", 1.2)
            if payload.get("ok") and payload.get("lane") == INFINALL_LANE:
                return payload
        except Exception:
            return None
        return None

    def start(self, settings: dict) -> bool:
        with self._lock:
            if self.proc is not None and self.proc.poll() is None:
                return True
            if self.health():
                self._set_state("up", "")
                return True
            if port_open(self.port):
                self.last_error = f"port {self.port} is already used by another app"
                self._set_state("failed", self.last_error)
                log(f"infinall: {self.last_error}")
                return False
            folder = infinall_folder()
            if not folder:
                self.last_error = "the infinall bridge folder is missing"
                self._set_state("failed", self.last_error)
                return False
            node = node_exe(settings)
            if not node:
                self.last_error = "Node.js was not found (install it or set node_path)"
                self._set_state("failed", self.last_error)
                return False

            env = os.environ.copy()
            env["INFINALL_PORT"] = str(self.port)
            env["INFINALL_STATE"] = str(INFINALL_STATE)
            env["INFINALL_MEDIA"] = str(INFINALL_MEDIA)
            proxy = infinall_route(settings)
            if proxy["urls"]:
                env["INFINALL_PROXIES"] = json.dumps(proxy["urls"])
                env.pop("INFINALL_PROXY", None)
                log(f"infinall: {len(proxy['urls'])} proxy exit(s) from the {proxy['mode']} route")
            else:
                env.pop("INFINALL_PROXIES", None)
                env.pop("INFINALL_PROXY", None)
            env.pop("__COMPAT_LAYER", None)

            INFINALL_OUT.parent.mkdir(parents=True, exist_ok=True)
            INFINALL_MEDIA.mkdir(parents=True, exist_ok=True)
            output = INFINALL_OUT.open("ab")
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            try:
                self.proc = subprocess.Popen(
                    [node, "bridge.mjs"],
                    cwd=str(folder),
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=output,
                    stderr=subprocess.STDOUT,
                    creationflags=flags,
                    close_fds=True,
                )
            except OSError as error:
                self.last_error = str(error)
                self._set_state("failed", "The Infinall lane could not be started.")
                log(f"infinall: could not start: {error}")
                return False
            finally:
                try:
                    output.close()
                except Exception:
                    pass

            self.last_error = ""
            self._set_state("starting", "Starting the Infinall lane\u2026")
            log(f"infinall: started {node} bridge.mjs on port {self.port}")
            return True

    def stop(self) -> None:
        self._set_state("stopping", "")
        proc = self.proc
        self.proc = None
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=4)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        self._set_state("down", "")

    def restart(self, settings: dict, wait: bool = True) -> bool:
        self.stop()
        started = self.start(settings)
        if started and wait:
            self.wait_ready(20.0)
        return started

    def wait_ready(self, seconds: float = 20.0) -> bool:
        deadline = time.time() + seconds
        while time.time() < deadline:
            if self.health():
                self.last_error = ""
                self._set_state("up", "")
                return True
            if self.state == "failed":
                return False
            time.sleep(0.25)
        self.last_error = f"the Infinall lane did not answer on port {self.port}"
        self._set_state("failed", "The Infinall lane did not start. Open the log.")
        return False

    def log_text(self, lines: int = 120) -> str:
        try:
            text = INFINALL_OUT.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""
        return "\n".join(text.splitlines()[-lines:])


# --------------------------------------------------------------------------- #
# GPTree: signup lane plus a chat bridge
# --------------------------------------------------------------------------- #


class GptreeBridge:
    """The GPTree lane. A Node sidecar turns the account token into OpenAI."""

    def __init__(self, port: int):
        self.port = int(port)
        self.proc: subprocess.Popen | None = None
        self._lock = threading.Lock()
        self.last_error = ""
        self.state = "down"
        self.state_note = ""
        self.state_since = time.time()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def _set_state(self, state: str, note: str = "") -> None:
        if state != self.state:
            self.state = state
            self.state_since = time.time()
            log(f"gptree: {state}{' - ' + note if note else ''}")
        self.state_note = note

    def health(self) -> dict | None:
        try:
            payload = get_json(self.base_url + "/health", 1.2)
            if payload.get("ok") and payload.get("lane") == GPTREE_LANE:
                return payload
        except Exception:
            return None
        return None

    def start(self, settings: dict) -> bool:
        with self._lock:
            if self.proc is not None and self.proc.poll() is None:
                return True
            if self.health():
                self._set_state("up", "")
                return True
            if port_open(self.port):
                self.last_error = f"port {self.port} is already used by another app"
                self._set_state("failed", self.last_error)
                log(f"gptree: {self.last_error}")
                return False
            if not gptree_account():
                self.last_error = "no GPTree account yet"
                self._set_state("down", "Create an account in the GPTree tab.")
                return False
            folder = gptree_bridge_folder()
            if not folder:
                self.last_error = "the gptree bridge folder is missing"
                self._set_state("failed", self.last_error)
                return False
            node = node_exe(settings)
            if not node:
                self.last_error = "Node.js was not found (install it or set node_path)"
                self._set_state("failed", self.last_error)
                return False

            env = os.environ.copy()
            env["GPTREE_PORT"] = str(self.port)
            env["GPTREE_STATE_DIR"] = str(DATA_DIR / "gptree")
            env["GPTREE_AUTO_DELETE_DEAD"] = "1" if lane_auto_delete_dead(settings, GPTREE_LANE) else "0"
            env.pop("__COMPAT_LAYER", None)

            GPTREE_OUT.parent.mkdir(parents=True, exist_ok=True)
            output = GPTREE_OUT.open("ab")
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            try:
                self.proc = subprocess.Popen(
                    [node, "bridge.mjs"],
                    cwd=str(folder),
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=output,
                    stderr=subprocess.STDOUT,
                    creationflags=flags,
                    close_fds=True,
                )
            except OSError as error:
                self.last_error = str(error)
                self._set_state("failed", "The GPTree lane could not be started.")
                log(f"gptree: could not start: {error}")
                return False
            finally:
                try:
                    output.close()
                except Exception:
                    pass

            self.last_error = ""
            self._set_state("starting", "Starting the GPTree lane\u2026")
            log(f"gptree: started {node} bridge.mjs on port {self.port}")
            return True

    def stop(self) -> None:
        self._set_state("stopping", "")
        proc = self.proc
        self.proc = None
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=4)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        self._set_state("down", "")

    def restart(self, settings: dict, wait: bool = True) -> bool:
        self.stop()
        started = self.start(settings)
        if started and wait:
            self.wait_ready(20.0)
        return started

    def wait_ready(self, seconds: float = 20.0) -> bool:
        deadline = time.time() + seconds
        while time.time() < deadline:
            if self.health():
                self.last_error = ""
                self._set_state("up", "")
                return True
            if self.state == "failed":
                return False
            time.sleep(0.25)
        self.last_error = f"the GPTree lane did not answer on port {self.port}"
        self._set_state("failed", "The GPTree lane did not start. Open the log.")
        return False

    def set_auto_delete_dead(self, enabled: bool) -> None:
        alive = self.proc is not None and self.proc.poll() is None
        if not alive:
            try:
                alive = get_json(self.base_url + "/health", 1.0).get("lane") == GPTREE_LANE
            except Exception:
                alive = False
        if not alive:
            return
        try:
            post_json(
                self.base_url + "/__bridge/config",
                {"autoDeleteDead": bool(enabled)},
                timeout=2.0,
            )
        except Exception as error:  # noqa: BLE001 - next start also carries the setting
            log(f"gptree: could not update autodelete setting: {error}")

    def log_text(self, lines: int = 120) -> str:
        try:
            text = GPTREE_OUT.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""
        return "\n".join(text.splitlines()[-lines:])


# --------------------------------------------------------------------------- #
# APIModels: signup lane plus an API-key chat bridge
# --------------------------------------------------------------------------- #


class ApimodelsBridge:
    """The APIModels lane. A Node sidecar turns stored API keys into OpenAI."""

    def __init__(self, port: int):
        self.port = int(port)
        self.proc: subprocess.Popen | None = None
        self._lock = threading.Lock()
        self.last_error = ""
        self.state = "down"
        self.state_note = ""
        self.state_since = time.time()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def _set_state(self, state: str, note: str = "") -> None:
        if state != self.state:
            self.state = state
            self.state_since = time.time()
            log(f"apimodels: {state}{' - ' + note if note else ''}")
        self.state_note = note

    def health(self) -> dict | None:
        try:
            payload = get_json(self.base_url + "/health", 1.2)
            if payload.get("ok") and payload.get("lane") == APIMODELS_LANE:
                return payload
        except Exception:
            return None
        return None

    def start(self, settings: dict) -> bool:
        with self._lock:
            if self.proc is not None and self.proc.poll() is None:
                return True
            if self.health():
                self._set_state("up", "")
                return True
            if port_open(self.port):
                self.last_error = f"port {self.port} is already used by another app"
                self._set_state("failed", self.last_error)
                log(f"apimodels: {self.last_error}")
                return False
            if not apimodels_account():
                self.last_error = "no APIModels account yet"
                self._set_state("down", "Create an account in the APIModels tab.")
                return False
            folder = apimodels_bridge_folder()
            if not folder:
                self.last_error = "the apimodels bridge folder is missing"
                self._set_state("failed", self.last_error)
                return False
            node = node_exe(settings)
            if not node:
                self.last_error = "Node.js was not found (install it or set node_path)"
                self._set_state("failed", self.last_error)
                return False

            env = os.environ.copy()
            env["APIMODELS_PORT"] = str(self.port)
            env["APIMODELS_STATE_DIR"] = str(DATA_DIR / "apimodels")
            env["APIMODELS_AUTO_DELETE_DEAD"] = "1" if lane_auto_delete_dead(settings, APIMODELS_LANE) else "0"
            env.pop("__COMPAT_LAYER", None)

            APIMODELS_OUT.parent.mkdir(parents=True, exist_ok=True)
            output = APIMODELS_OUT.open("ab")
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            try:
                self.proc = subprocess.Popen(
                    [node, "bridge.mjs"],
                    cwd=str(folder),
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=output,
                    stderr=subprocess.STDOUT,
                    creationflags=flags,
                    close_fds=True,
                )
            except OSError as error:
                self.last_error = str(error)
                self._set_state("failed", "The APIModels lane could not be started.")
                log(f"apimodels: could not start: {error}")
                return False
            finally:
                try:
                    output.close()
                except Exception:
                    pass

            self.last_error = ""
            self._set_state("starting", "Starting the APIModels lane\u2026")
            log(f"apimodels: started {node} bridge.mjs on port {self.port}")
            return True

    def stop(self) -> None:
        self._set_state("stopping", "")
        proc = self.proc
        self.proc = None
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=4)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        self._set_state("down", "")

    def restart(self, settings: dict, wait: bool = True) -> bool:
        self.stop()
        started = self.start(settings)
        if started and wait:
            self.wait_ready(20.0)
        return started

    def wait_ready(self, seconds: float = 20.0) -> bool:
        deadline = time.time() + seconds
        while time.time() < deadline:
            if self.health():
                self.last_error = ""
                self._set_state("up", "")
                return True
            if self.state == "failed":
                return False
            time.sleep(0.25)
        self.last_error = f"the APIModels lane did not answer on port {self.port}"
        self._set_state("failed", "The APIModels lane did not start. Open the log.")
        return False

    def set_auto_delete_dead(self, enabled: bool) -> None:
        alive = self.proc is not None and self.proc.poll() is None
        if not alive:
            try:
                alive = get_json(self.base_url + "/health", 1.0).get("lane") == APIMODELS_LANE
            except Exception:
                alive = False
        if not alive:
            return
        try:
            post_json(
                self.base_url + "/__bridge/config",
                {"autoDeleteDead": bool(enabled)},
                timeout=2.0,
            )
        except Exception as error:  # noqa: BLE001 - next start also carries the setting
            log(f"apimodels: could not update autodelete setting: {error}")

    def log_text(self, lines: int = 120) -> str:
        try:
            text = APIMODELS_OUT.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""
        return "\n".join(text.splitlines()[-lines:])


# --------------------------------------------------------------------------- #
# side browser
# --------------------------------------------------------------------------- #
# --------------------------------------------------------------------------- #
# side browser
# --------------------------------------------------------------------------- #


class Browser:
    """The local browser service. Started on demand, never at app launch."""

    def __init__(self, port: int, token: str):
        self.port = int(port)
        self.token = token
        self.proc: subprocess.Popen | None = None
        self.owned = False
        self._lock = threading.Lock()
        self.last_error = ""
        self.state = "down"
        self.state_since = time.time()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def _probe(self, port: int) -> dict | None:
        try:
            payload = get_json(f"http://127.0.0.1:{port}/health", 0.8)
            if payload.get("ok") and payload.get("lane") == "browser":
                return payload
        except Exception:
            return None
        return None

    def health(self) -> dict | None:
        return self._probe(self.port)

    def refresh(self) -> bool:
        up = self.health() is not None
        if up:
            if self.state != "up":
                self.state = "up"
                self.state_since = time.time()
                self.last_error = ""
        elif self.state == "up":
            self.state = "down"
            self.state_since = time.time()
            self.last_error = "the browser service stopped"
        return up

    def _choose_port(self, settings: dict) -> int:
        start = browser_port(settings)
        for port in range(start, start + 12):
            if not port_open(port):
                return port
            if self._probe(port):
                return port
        return start

    def _env(self, settings: dict) -> dict:
        env = os.environ.copy()
        env["FREECLAUDE_BROWSER_PORT"] = str(self.port)
        env["FREECLAUDE_BROWSER_HOME"] = str(DATA_DIR / "browser")
        env["FREECLAUDE_BROWSER_SHOTS"] = str(DATA_DIR / "browser" / "screenshots")
        env["FREECLAUDE_BROWSER_TOKEN"] = self.token
        custom = str(settings.get("browser_path") or "").strip()
        if custom:
            env["FREECLAUDE_BROWSER_BIN"] = custom
        env.pop("__COMPAT_LAYER", None)
        return env

    def _wait_ready(self, seconds: float = 18.0) -> bool:
        deadline = time.time() + seconds
        while time.time() < deadline:
            if self.health():
                self.state = "up"
                self.state_since = time.time()
                self.last_error = ""
                return True
            if self.proc is not None and self.proc.poll() is not None:
                self.last_error = f"the browser service exited (code {self.proc.returncode})"
                self.state = "failed"
                self.state_since = time.time()
                return False
            time.sleep(0.2)
        self.last_error = "the browser service did not start"
        self.state = "failed"
        self.state_since = time.time()
        return False

    def start(self, settings: dict) -> bool:
        if self.refresh():
            self.owned = False
            return True
        folder = browser_agent_folder()
        if not folder:
            self.last_error = "the browser_agent folder is missing"
            self.state = "failed"
            return False
        node = node_exe(settings)
        if not node:
            self.last_error = "Node.js was not found (install it or set node_path)"
            self.state = "failed"
            return False
        self.port = self._choose_port(settings)
        if port_open(self.port):
            self.last_error = f"port {self.port} is already used by another app"
            self.state = "failed"
            return False
        BROWSER_OUT.parent.mkdir(parents=True, exist_ok=True)
        output = BROWSER_OUT.open("ab")
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self.state = "starting"
        self.state_since = time.time()
        try:
            self.proc = subprocess.Popen(
                [node, "server.mjs"],
                cwd=str(folder),
                env=self._env(settings),
                stdin=subprocess.DEVNULL,
                stdout=output,
                stderr=subprocess.STDOUT,
                creationflags=flags,
                close_fds=True,
            )
        except OSError as error:
            self.last_error = str(error)
            self.state = "failed"
            log(f"browser: could not start: {error}")
            return False
        finally:
            try:
                output.close()
            except Exception:
                pass
        self.owned = True
        log(f"browser: started {node} server.mjs on port {self.port}")
        return self._wait_ready(18.0)

    def ensure(self, settings: dict) -> str:
        with self._lock:
            if self.refresh():
                return self.base_url
            if not self.start(settings):
                raise RuntimeError(self.last_error or "The browser did not start.")
            return self.base_url

    def stop(self) -> None:
        self.state = "stopping"
        proc, self.proc = self.proc, None
        owned, self.owned = self.owned, False
        if proc is not None and proc.poll() is None:
            _taskkill(proc.pid)
            try:
                proc.wait(timeout=6)
            except Exception:
                pass
        elif not owned:
            pid = _listener_pid(self.port)
            if pid:
                command = _pid_command(pid).lower()
                folder = browser_agent_folder()
                if "server.mjs" in command and folder and str(folder).lower() in command:
                    _taskkill(pid)
        deadline = time.time() + 6
        while time.time() < deadline and port_open(self.port):
            time.sleep(0.15)
        self.last_error = ""
        self.state = "down"
        self.state_since = time.time()
        log("browser: stopped")

    def request(self, method: str, path: str, body: dict | None = None, timeout: float = 20.0) -> dict:
        data = None if body is None else json.dumps(body).encode("utf-8")
        request = urllib.request.Request(
            self.base_url + path,
            data=data,
            method=method.upper(),
            headers={
                "Content-Type": "application/json",
                "X-Freeclaude-Token": self.token,
            },
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(request, timeout=timeout) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            try:
                payload = json.loads(error.read().decode("utf-8"))
            except Exception:
                payload = {}
            raise RuntimeError(payload.get("error") or f"HTTP {error.code}") from error

    def reset(self, settings: dict) -> dict:
        if not self.refresh():
            self.ensure(settings)
        result = self.request("POST", "/reset", {"open": True}, timeout=40.0)
        self.state = "up" if self.health() else "failed"
        return result


# --------------------------------------------------------------------------- #
# HTTP server (real chat_server + static UI)
# --------------------------------------------------------------------------- #


def _install_backend() -> None:
    path = str(BACKEND_DIR)
    if path not in sys.path:
        sys.path.insert(0, path)


_install_backend()
import chat_server  # noqa: E402  (import needs the path above)
import connections as connections_setup  # noqa: E402  (one-click client setup)
import chat_tools  # noqa: E402  (local tools; browser control)
import external_tools  # noqa: E402  (MCP servers, HTTP tools, plugins)
import free_proxies  # noqa: E402  (shared free proxy lists, best effort)


class AppHandler(chat_server.ChatHandler):
    """chat_server's routes plus this folder's static files and host controls."""

    def _host_callback(self, name: str):
        callback = self.server.callbacks.get(name)
        if not callback:
            self._error(501, "The desktop host is not attached.", "no_host")
            return None
        return callback

    def _host_get(self, name: str, *args) -> None:
        callback = self._host_callback(name)
        if callback is None:
            return
        try:
            self._json(200, callback(*args))
        except Exception as error:
            self._error(500, str(error), "host_failed")

    def do_GET(self):  # noqa: N802
        path = self._route_path()
        if path == "/api/host":
            self.server.touch()
            self._host_get("host_view")
            return
        if path == "/api/host/log":
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            try:
                lines = int((query.get("lines") or ["180"])[0])
            except (TypeError, ValueError):
                lines = 180
            self.server.touch()
            self._host_get("host_log", max(20, min(lines, 600)))
            return
        if path == "/api/connections":
            self.server.touch()
            self._host_get("host_connections_view")
            return
        if path == "/api/tools":
            self.server.touch()
            self._host_get("host_tools_view")
            return
        if path == "/api/host/infinall":
            self.server.touch()
            self._host_get("host_infinall_view")
            return
        if path == "/api/host/gptree":
            self.server.touch()
            self._host_get("host_gptree_view")
            return
        if path == "/api/host/apimodels":
            self.server.touch()
            self._host_get("host_apimodels_view")
            return
        if path.startswith("/api/"):
            return super().do_GET()
        rel = path.lstrip("/") or "index.html"
        if "/" in rel or "\\" in rel:
            return self._error(404, f"Unknown route: {path}", "not_found")
        suffix = Path(rel).suffix.lower()
        if suffix not in UI_SUFFIXES:
            return self._error(404, f"Unknown route: {path}", "not_found")
        target = UI_DIR / rel
        try:
            body = target.read_bytes()
        except OSError:
            return self._error(404, f"Unknown route: {path}", "not_found")
        self._send(200, body, UI_MIME.get(suffix) or mimetypes.guess_type(rel)[0] or "application/octet-stream")

    def do_HEAD(self):  # noqa: N802
        self.do_GET()

    def do_POST(self):  # noqa: N802
        path = self._route_path()
        if not path.startswith("/api/host/"):
            return super().do_POST()
        if not self._same_origin():
            self._error(403, "This page may not change the desktop host.", "forbidden")
            return
        self.server.touch()

        if path == "/api/host/leaving":
            callback = self._host_callback("host_leaving")
            if callback is not None:
                try:
                    callback()
                    self._json(200, {"ok": True})
                except Exception as error:
                    self._error(500, str(error), "host_failed")
            return

        routes = {
            "/api/host/settings": "host_settings",
            "/api/host/proxy": "host_proxy",
            "/api/host/proxy/clear": "host_clear_proxy",
            "/api/host/proxy/test": "host_proxy_test",
            "/api/host/stop-lane": "host_stop_lane",
            "/api/host/start-lane": "host_start_lane",
            "/api/host/restart-lane": "host_restart_lane",
            "/api/host/browser": "host_browser",
            "/api/host/open": "host_open",
            "/api/host/connections": "host_connections",
            "/api/host/tools/save": "host_tools_save",
            "/api/host/tools/test": "host_tools_test",
            "/api/host/tools/reload": "host_tools_reload",
            "/api/host/infinall/generate": "host_infinall_generate",
            "/api/host/infinall/lane": "host_infinall_lane",
            "/api/host/gptree/run": "host_gptree_run",
            "/api/host/gptree/stop": "host_gptree_stop",
            "/api/host/gptree/lane": "host_gptree_lane",
            "/api/host/gptree/accounts": "host_gptree_accounts",
            "/api/host/apimodels/run": "host_apimodels_run",
            "/api/host/apimodels/stop": "host_apimodels_stop",
            "/api/host/apimodels/lane": "host_apimodels_lane",
            "/api/host/apimodels/accounts": "host_apimodels_accounts",
        }
        name = routes.get(path)
        if name is None:
            self._error(404, f"Unknown route: {path}", "not_found")
            return
        callback = self._host_callback(name)
        if callback is None:
            return
        try:
            body = self._read_json()
            self._json(200, callback(body))
        except ValueError as error:
            self._error(400, str(error), "invalid_request")
        except Exception as error:
            self._error(500, str(error), "host_failed")


class Host:
    def __init__(self) -> None:
        self.settings = load_settings()
        self.port = bridge_port(self.settings)
        self.bridge = Bridge(self.port)
        self.infinall = InfinallBridge(infinall_port(self.settings))
        self.gptree_bridge = GptreeBridge(gptree_port(self.settings))
        self.apimodels_bridge = ApimodelsBridge(apimodels_port(self.settings))
        self._gptree_lane_try = 0.0
        self._apimodels_lane_try = 0.0
        self.browser = Browser(browser_port(self.settings), secrets.token_urlsafe(18))
        self.gptree = gptree_lane.Gptree(
            DATA_DIR,
            lambda: self.settings,
            self.save_settings,
            lambda: node_exe(self.settings),
            log,
            route_exits=lambda: route_exits(self.settings),
            route_summary=lambda: route_summary(self.settings),
        )
        self.apimodels = apimodels_lane.Apimodels(
            DATA_DIR,
            lambda: self.settings,
            self.save_settings,
            lambda: node_exe(self.settings),
            log,
            route_exits=lambda: route_exits(self.settings),
            route_summary=lambda: route_summary(self.settings),
        )
        self.handle = None
        self.url = ""
        self.quitting = False
        self.chat_opened = False
        self.window_proc = None
        self.page_seen = 0.0
        self._stop = threading.Event()
        self._leave_timer: threading.Timer | None = None
        self._lock = threading.Lock()

    # -- server ------------------------------------------------------------ #

    def serve(self):
        chat_server.ui_dir = lambda: UI_DIR
        chat_server.ChatHandler = AppHandler
        chat_server.PORT_TRIES = CHAT_PORT_TRIES
        chat_tools.set_browser_starter(self.ensure_browser)
        chat_tools.browser_token(self.browser.token)
        chat_tools.browser_endpoint(self.browser.base_url)
        external_tools.configure(self.tools_config(), DATA_DIR)
        handle = chat_server.start(
            ports={
                LANE: self.port,
                INFINALL_LANE: self.infinall.port,
                GPTREE_LANE: self.gptree_bridge.port,
                APIMODELS_LANE: self.apimodels_bridge.port,
            },
            data_dir=DATA_DIR,
            callbacks={
                "start_lane": self.start_lane,
                "open_center": self.open_center,
                "quit": self.quit,
                "host_view": self.control_view,
                "host_log": self.host_log,
                "host_settings": self.save_host_settings,
                "host_proxy": self.save_capriole_proxy,
                "host_clear_proxy": self.clear_capriole_proxy,
                "host_proxy_test": self.test_capriole_proxy,
                "host_stop_lane": self.stop_lane,
                "host_start_lane": self.start_lane_view,
                "host_restart_lane": self.restart_lane,
                "host_browser": self.browser_action,
                "lane_state": self.lane_states,
                "host_open": self.open_target,
                "host_connections_view": self.connections_view,
                "host_connections": self.connections_apply,
                "host_tools_view": self.tools_view,
                "host_tools_save": self.tools_save,
                "host_tools_test": self.tools_test,
                "host_tools_reload": self.tools_reload,
                "host_leaving": self.note_leaving,
                "host_infinall_view": self.infinall_view,
                "host_infinall_generate": self.generate_infinall,
                "host_infinall_lane": self.infinall_action,
                "host_gptree_view": self.gptree_view,
                "host_gptree_run": self.gptree_run,
                "host_gptree_stop": self.gptree_stop,
                "host_gptree_lane": self.gptree_action,
                "host_gptree_accounts": self.gptree_accounts_action,
                "host_apimodels_view": self.apimodels_view,
                "host_apimodels_run": self.apimodels_run,
                "host_apimodels_stop": self.apimodels_stop,
                "host_apimodels_lane": self.apimodels_action,
                "host_apimodels_accounts": self.apimodels_accounts_action,
            },
            idle_exit=False,
            log=log,
        )
        self.handle = handle
        self.url = handle.url
        return handle

    # -- callbacks --------------------------------------------------------- #

    def start_lane(self, lane: str = LANE) -> bool:
        if lane == INFINALL_LANE:
            return self.infinall.start(self.settings)
        if lane == GPTREE_LANE:
            return self.gptree_bridge.start(self.settings)
        if lane == APIMODELS_LANE:
            return self.apimodels_bridge.start(self.settings)
        if lane != LANE:
            return False
        return self.bridge.start(self.settings)

    def start_lane_view(self, payload: dict | None = None) -> dict:
        lane = str((payload or {}).get("lane") or LANE).strip().lower()
        started = self.start_lane(lane)
        if started and lane == INFINALL_LANE:
            self.infinall.wait_ready(20.0)
        elif started and lane == APIMODELS_LANE:
            self.apimodels_bridge.wait_ready(20.0)
        view = self.control_view()
        view["started"] = bool(started)
        return view

    def stop_lane(self, payload: dict | None = None) -> dict:
        lane = str((payload or {}).get("lane") or LANE).strip().lower()
        if lane == INFINALL_LANE:
            self.infinall.stop()
        elif lane == GPTREE_LANE:
            self.gptree_bridge.stop()
        elif lane == APIMODELS_LANE:
            self.apimodels_bridge.stop()
        else:
            self.bridge.stop()
        return self.control_view()

    def restart_lane(self, payload: dict | None = None) -> dict:
        lane = str((payload or {}).get("lane") or LANE).strip().lower()
        if lane == INFINALL_LANE:
            started = self.infinall.restart(self.settings, wait=True)
        elif lane == GPTREE_LANE:
            started = self.gptree_bridge.restart(self.settings, wait=True)
        elif lane == APIMODELS_LANE:
            started = self.apimodels_bridge.restart(self.settings, wait=True)
        else:
            started = self.bridge.restart(self.settings, wait=False)
        view = self.control_view()
        view["started"] = bool(started)
        return view

    def lane_states(self) -> dict:
        return {
            INFINALL_LANE: {
                "state": self.infinall.state,
                "note": self.infinall.state_note,
                "lastError": self.infinall.last_error,
                "since": self.infinall.state_since,
                # Known even when the lane is stopped, so the sidebar can say
                # "no accounts" instead of "not running".
                "accounts": 1 if str((read_infinall_state() or {}).get("email") or "") else 0,
            },
            GPTREE_LANE: {
                "state": self.gptree_bridge.state,
                "note": self.gptree_bridge.state_note,
                "lastError": self.gptree_bridge.last_error,
                "since": self.gptree_bridge.state_since,
                "accounts": len(gptree_accounts()),
            },
            APIMODELS_LANE: {
                "state": self.apimodels_bridge.state,
                "note": self.apimodels_bridge.state_note,
                "lastError": self.apimodels_bridge.last_error,
                "since": self.apimodels_bridge.state_since,
                "accounts": len(apimodels_accounts()),
            },
        }

    def infinall_view(self) -> dict:
        state = read_infinall_state()
        health = self.infinall.health()
        cookies = state.get("cookies") if isinstance(state.get("cookies"), dict) else {}
        route = infinall_route(self.settings)
        return {
            "ok": True,
            "infinall": {
                "email": str(state.get("email") or ""),
                "userId": str(state.get("userId") or ""),
                "createdAt": str(state.get("createdAt") or ""),
                "hasSession": bool(cookies.get("refresh_token")),
                "port": self.infinall.port,
                "up": bool(health),
                "state": "up" if health else self.infinall.state,
                "note": self.infinall.state_note,
                "lastError": self.infinall.last_error,
                "proxyConfigured": bool(route["urls"]),
                "proxyCount": len(route["urls"]),
                "proxyMode": route["mode"],
                "serversDown": True,
                "disabledReason": INFINALL_DOWN_REASON,
                "log": self.infinall.log_text(80),
            },
        }

    def generate_infinall(self, payload: dict | None = None) -> dict:
        payload = payload or {}
        raise ValueError(INFINALL_DOWN_REASON)
        folder = infinall_folder()
        if not folder:
            raise ValueError("The Infinall folder is missing from this build.")
        script = folder / "signup.js"
        if not script.is_file():
            raise ValueError("The Infinall signup script is missing.")
        node = node_exe(self.settings)
        if not node:
            raise ValueError("Node.js was not found (install it or set node_path).")

        base_args = [
            node,
            str(script),
            "--count",
            "1",
            "--json",
            "--out",
            str(INFINALL_RUNS),
        ]
        explicit = str(payload.get("proxy") or "").strip()
        candidates = [explicit] if explicit else infinall_proxies(self.settings)
        if not candidates:
            candidates = [""]
        # Infinall's edge can refuse an exit outright (403). With a SimplyProxies
        # list there are more exits to try, so one burned IP is not a dead end.
        candidates = candidates[:4]

        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        log(f"infinall: generating an account ({len(candidates)} exit(s) available)")
        result: dict = {}
        last_error = ""
        retry_codes = {"NO_DOMAIN", "IDENTIFY", "DISPOSABLE"}
        # The edge sometimes blocks every temp-mail domain for a minute, then
        # lets the very next attempt through. One extra pass turns that into a
        # few seconds of waiting instead of an error the user has to retry.
        for attempt in range(1, 3):
            if attempt > 1:
                log("infinall: every inbox domain was refused; retrying once")
                time.sleep(4)
            for index, proxy in enumerate(candidates, 1):
                args = list(base_args)
                if proxy:
                    args += ["--proxy", proxy]
                try:
                    done = subprocess.run(
                        args,
                        capture_output=True,
                        text=True,
                        timeout=600,
                        creationflags=flags,
                        cwd=str(folder),
                    )
                except subprocess.TimeoutExpired as error:
                    raise ValueError("The Infinall signup timed out after ten minutes.") from error

                line = ""
                for row in (done.stdout or "").splitlines():
                    row = row.strip()
                    if row.startswith("{"):
                        line = row
                if not line:
                    detail = (done.stderr or done.stdout or "").strip().splitlines()
                    last_error = detail[-1] if detail else "The Infinall signup produced no result."
                    continue
                try:
                    result = json.loads(line)
                except json.JSONDecodeError as error:
                    raise ValueError("The Infinall signup returned unreadable output.") from error
                if str(result.get("status")) == "ok":
                    break

                last_error = str(result.get("error") or "The Infinall signup failed.")
                if str(result.get("code")) not in retry_codes:
                    break
                if index < len(candidates):
                    log(f"infinall: exit {index} was refused ({last_error}); trying the next")
            if str(result.get("status")) == "ok":
                break
            if str(result.get("code")) not in retry_codes:
                break

        if str(result.get("status")) != "ok":
            raise ValueError(last_error or "The Infinall signup failed.")

        cookies = result.get("cookies") if isinstance(result.get("cookies"), dict) else {}
        refresh = str(cookies.get("refresh_token") or "")
        if not refresh:
            raise ValueError("The Infinall signup finished without a refresh cookie.")

        account = {
            "email": str(result.get("email") or ""),
            "userId": str(result.get("userId") or ""),
            "createdAt": str(result.get("ts") or ""),
            "cookies": {"refresh_token": refresh},
        }
        write_infinall_state(account)

        settings = dict(self.settings)
        info = dict(settings.get("infinall") or {})
        info.update(
            {
                "email": account["email"],
                "userId": account["userId"],
                "createdAt": account["createdAt"],
            }
        )
        settings["infinall"] = info
        self.save_settings(settings)

        self.infinall.start(self.settings)
        view = self.infinall_view()
        view["message"] = f"Infinall account created: {account['email']}"
        return view

    def infinall_action(self, payload: dict | None = None) -> dict:
        action = str((payload or {}).get("action") or "status").strip().lower()
        if action == "start":
            self.infinall.start(self.settings)
            self.infinall.wait_ready(20.0)
        elif action == "stop":
            self.infinall.stop()
        elif action == "restart":
            self.infinall.restart(self.settings, wait=True)
        return self.infinall_view()

    def gptree_view(self) -> dict:
        view = self.gptree.view()
        account = gptree_account()
        health = self.gptree_bridge.health()
        # Once an account exists the chat lane wants to be running, including
        # right after a fresh signup. Polling the tab is enough to wake it, so
        # the user never has to press a start button for the common case.
        if (
            account.get("email")
            and not health
            and self.gptree_bridge.state not in ("starting", "failed")
            and time.time() - self._gptree_lane_try > 15
        ):
            self._gptree_lane_try = time.time()

            def _kick() -> None:
                self.gptree_bridge.start(self.settings)
                self.gptree_bridge.wait_ready(20.0)

            threading.Thread(target=_kick, name="gptree-lane", daemon=True).start()
        lane_view = {
            "id": GPTREE_LANE,
            "label": GPTREE_LABEL,
            "port": self.gptree_bridge.port,
            "up": bool(health),
            "state": "up" if health else self.gptree_bridge.state,
            "note": self.gptree_bridge.state_note,
            "lastError": self.gptree_bridge.last_error,
            "account": str(account.get("email") or ""),
            "accounts": len(gptree_accounts()),
            "log": self.gptree_bridge.log_text(60),
        }
        view["lane"] = lane_view
        if isinstance(view.get("gptree"), dict):
            view["gptree"]["lane"] = lane_view
        return view

    def gptree_run(self, payload: dict | None = None) -> dict:
        return self.gptree.start(payload)

    def gptree_stop(self, payload: dict | None = None) -> dict:
        return self.gptree.stop(payload)

    def gptree_action(self, payload: dict | None = None) -> dict:
        action = str((payload or {}).get("action") or "start").strip().lower()
        if action == "stop":
            self.gptree_bridge.stop()
        elif action == "restart":
            self.gptree_bridge.restart(self.settings, wait=True)
        else:
            self.gptree_bridge.start(self.settings)
            self.gptree_bridge.wait_ready(20.0)
        return self.gptree_view()

    def apimodels_view(self) -> dict:
        view = self.apimodels.view()
        account = apimodels_account()
        health = self.apimodels_bridge.health()
        # Once an account exists the chat lane wants to be running, including
        # right after a fresh signup. Polling the tab is enough to wake it, so
        # the user never has to press a start button for the common case.
        if (
            account.get("email")
            and not health
            and self.apimodels_bridge.state not in ("starting", "failed")
            and time.time() - self._apimodels_lane_try > 15
        ):
            self._apimodels_lane_try = time.time()

            def _kick() -> None:
                self.apimodels_bridge.start(self.settings)
                self.apimodels_bridge.wait_ready(20.0)

            threading.Thread(target=_kick, name="apimodels-lane", daemon=True).start()
        lane_view = {
            "id": APIMODELS_LANE,
            "label": APIMODELS_LABEL,
            "port": self.apimodels_bridge.port,
            "up": bool(health),
            "state": "up" if health else self.apimodels_bridge.state,
            "note": self.apimodels_bridge.state_note,
            "lastError": self.apimodels_bridge.last_error,
            "account": str(account.get("email") or ""),
            "accounts": len(apimodels_accounts()),
            "log": self.apimodels_bridge.log_text(60),
        }
        view["lane"] = lane_view
        if isinstance(view.get("apimodels"), dict):
            view["apimodels"]["lane"] = lane_view
        return view

    def apimodels_run(self, payload: dict | None = None) -> dict:
        return self.apimodels.start(payload)

    def apimodels_stop(self, payload: dict | None = None) -> dict:
        return self.apimodels.stop(payload)

    def apimodels_action(self, payload: dict | None = None) -> dict:
        action = str((payload or {}).get("action") or "start").strip().lower()
        if action == "stop":
            self.apimodels_bridge.stop()
        elif action == "restart":
            self.apimodels_bridge.restart(self.settings, wait=True)
        else:
            self.apimodels_bridge.start(self.settings)
            self.apimodels_bridge.wait_ready(20.0)
        return self.apimodels_view()

    def gptree_accounts_action(self, payload: dict | None = None) -> dict:
        return self._lane_accounts_action(GPTREE_LANE, payload)

    def apimodels_accounts_action(self, payload: dict | None = None) -> dict:
        return self._lane_accounts_action(APIMODELS_LANE, payload)

    def _lane_accounts_action(self, lane: str, payload: dict | None) -> dict:
        payload = payload or {}
        action = str(payload.get("action") or "").strip().lower()
        if lane == GPTREE_LANE:
            controller = self.gptree
            bridge = self.gptree_bridge
            label = GPTREE_LABEL
            view_fn = self.gptree_view
        else:
            controller = self.apimodels
            bridge = self.apimodels_bridge
            label = APIMODELS_LABEL
            view_fn = self.apimodels_view
        removed: list[str] = []
        if action in ("auto-delete", "auto_delete", "toggle"):
            enabled = bool(payload.get("enabled"))
            settings = dict(self.settings)
            info = settings.get(lane)
            info = dict(info) if isinstance(info, dict) else {}
            info["auto_delete_dead"] = enabled
            settings[lane] = info
            self.save_settings(settings)
            bridge.set_auto_delete_dead(enabled)
            if enabled:
                removed = controller.delete_dead()
                message = f"Autodelete of dead {label} accounts enabled."
                if removed:
                    message += f" Removed {len(removed)} dead account{'s' if len(removed) != 1 else ''}."
            else:
                message = f"Autodelete of dead {label} accounts disabled."
        elif action == "delete-dead":
            removed = controller.delete_dead()
            message = (
                f"Deleted {len(removed)} dead {label} account{'s' if len(removed) != 1 else ''}."
                if removed
                else f"No dead {label} accounts to delete."
            )
        elif action == "delete":
            email = str(payload.get("email") or "").strip()
            removed = controller.delete_account(email)
            if not removed:
                raise ValueError(f"That {label} account is no longer saved.")
            message = f"Deleted {label} account {removed[0]}."
        else:
            raise ValueError(f"Unknown {label} account action.")
        view = view_fn()
        view["message"] = message
        view["removed"] = removed
        return view

    def ensure_browser(self) -> str:
        base = self.browser.ensure(self.settings)
        chat_tools.browser_endpoint(base)
        chat_tools.browser_token(self.browser.token)
        return base

    def browser_action(self, payload: dict | None = None) -> dict:
        action = str((payload or {}).get("action") or "start").strip().lower()
        try:
            if action in ("start", "ensure", "open"):
                self.ensure_browser()
            elif action == "stop":
                self.browser.stop()
            elif action == "reset":
                self.browser.reset(self.settings)
                chat_tools.browser_endpoint(self.browser.base_url)
            elif action == "show":
                self.ensure_browser()
                self.browser.request("POST", "/show", {})
            elif action != "state":
                raise ValueError(f"Unknown browser action: {action}")
        except RuntimeError as error:
            view = self.control_view()
            view["started"] = False
            view["lastError"] = str(error)
            return view
        return self.control_view()

    def open_center(self) -> None:
        # The control center is part of the chat window now. The old native
        # window is gone, so an old page's callback is a harmless no-op.
        log("host: the control center is in the chat window")

    def save_host_settings(self, payload: dict) -> dict:
        raw = payload.get("port", self.bridge.port)
        try:
            port = int(str(raw).strip())
        except (TypeError, ValueError) as error:
            raise ValueError("The lane port must be a number between 1 and 65535.") from error
        if not 1 <= port <= 65535:
            raise ValueError("The lane port must be a number between 1 and 65535.")
        settings = dict(self.settings)
        ports = dict(settings.get("ports") or {})
        ports[LANE] = port
        settings["ports"] = ports
        settings["start_on_launch"] = bool(
            payload.get("startOnLaunch", settings.get("start_on_launch", START_ON_LAUNCH_DEFAULT))
        )
        settings["open_chat_on_launch"] = bool(
            payload.get("openChatOnLaunch", settings.get("open_chat_on_launch", True))
        )
        changed = port != self.bridge.port
        self.save_settings(settings)
        if changed:
            if self.bridge.owned:
                self.bridge.stop()
            self.bridge.port = port
        view = self.control_view()
        view["portChanged"] = changed
        return view

    def save_capriole_proxy(self, payload: dict) -> dict:
        payload = payload or {}
        settings = dict(self.settings)
        proxy = dict(settings.get("proxy") or {})
        route = proxy_route(settings)
        mode = str(payload.get("mode") or route["mode"]).strip().lower()
        if mode in {"scrape.do", "proxyscrape"}:
            mode = "simplyproxies"
        if mode not in {"direct", "pool", "simplyproxies", "custom"}:
            raise ValueError("Choose a proxy route.")

        free = dict(proxy.get("free") or {})
        sp = dict(proxy.get("simplyproxies") or {})
        custom = dict(proxy.get("custom") or {})

        # Bring an older single-exit config into the custom store once, so the
        # password is encrypted and the fields survive a route change.
        if not str(custom.get("host") or "") and route["custom"]["host"]:
            custom["host"] = route["custom"]["host"]
            custom["port"] = route["custom"]["port"]
            custom["username"] = route["custom"]["username"]
            custom["rotate_on_dead"] = route["custom"]["rotate_on_dead"]
            custom["tls"] = bool(route["custom"].get("tls"))
            if route["custom"]["password"]:
                custom["password_enc"] = protect_secret(route["custom"]["password"])

        if mode == "simplyproxies":
            username = str(payload.get("username") or sp.get("username") or "").strip()
            if not username:
                raise ValueError("Enter the SimplyProxies username.")
            host = str(payload.get("host") or sp.get("host") or "").strip() or "proxy.simplyproxies.com"
            port = str(payload.get("port") or sp.get("port") or "").strip() or "6889"
            if not port.isdigit() or not 1 <= int(port) <= 65535:
                raise ValueError("Enter the proxy port as a number between 1 and 65535.")
            sp.update({"username": username, "host": host, "port": port})
            password = payload.get("password")
            if isinstance(password, str) and password:
                sp["password_enc"] = protect_secret(password)
            if payload.get("clearPassword"):
                sp.pop("password_enc", None)
            if not str(sp.get("password_enc") or "") and not route["simplyproxies"]["password"]:
                raise ValueError("Enter the SimplyProxies password.")
            proxy["mode"] = "simplyproxies"
            free["enabled"] = False
        elif mode == "custom":
            host = str(payload.get("host") or custom.get("host") or "").strip()
            port = str(payload.get("port") or custom.get("port") or "").strip()
            username = str(payload.get("username") or custom.get("username") or "").strip()
            if not host:
                raise ValueError("Enter the proxy host.")
            if not port:
                raise ValueError("Enter the proxy port.")
            if not username:
                raise ValueError("Enter the proxy username.")
            custom.update({"host": host, "port": port, "username": username})
            password = payload.get("password")
            if isinstance(password, str) and password:
                custom["password_enc"] = protect_secret(password)
            if payload.get("clearPassword"):
                custom.pop("password_enc", None)
            if not str(custom.get("password_enc") or "") and not route["custom"]["password"]:
                raise ValueError("Enter the proxy password.")
            custom["rotate_on_dead"] = bool(
                payload.get("rotateOnDead", custom.get("rotate_on_dead", True))
            )
            custom["tls"] = bool(payload.get("tls", custom.get("tls", False)))
            if str(host).lower().startswith("https://"):
                custom["tls"] = True
            proxy["mode"] = "custom"
            free["enabled"] = False
        elif mode == "pool":
            proxy["mode"] = "pool"
            free["enabled"] = True
        else:
            proxy["mode"] = "direct"
            free["enabled"] = False

        proxy["simplyproxies"] = sp
        proxy["custom"] = custom
        proxy["free"] = free
        proxy.pop("proxyscrape", None)
        proxy.pop("scrape", None)
        proxy.pop("capriole", None)
        proxy.pop("oxylabs", None)
        settings["proxy"] = proxy
        self.save_settings(settings)
        # Both lanes share this route, so a running Infinall lane has to pick
        # up the new exits. Do not hold the request while it restarts.
        if self.infinall.proc is not None or self.infinall.state == "up":
            threading.Thread(
                target=lambda: self.infinall.restart(self.settings, wait=True),
                name="infinall-proxy-restart",
                daemon=True,
            ).start()
        return self.control_view()

    def clear_capriole_proxy(self, payload: dict | None = None) -> dict:
        settings = dict(self.settings)
        proxy = dict(settings.get("proxy") or {})
        proxy["mode"] = "direct"
        proxy.pop("simplyproxies", None)
        proxy.pop("proxyscrape", None)
        proxy.pop("scrape", None)
        proxy.pop("custom", None)
        proxy.pop("capriole", None)
        proxy.pop("oxylabs", None)
        free = dict(proxy.get("free") or {})
        free["enabled"] = False
        proxy["free"] = free
        settings["proxy"] = proxy
        self.save_settings(settings)
        if self.infinall.proc is not None or self.infinall.state == "up":
            threading.Thread(
                target=lambda: self.infinall.restart(self.settings, wait=True),
                name="infinall-proxy-restart",
                daemon=True,
            ).start()
        return self.control_view()

    def test_capriole_proxy(self, payload: dict | None = None) -> dict:
        """Send one real request through the saved route and report what came back."""
        payload = payload or {}
        route = proxy_route(self.settings)
        mode = str(payload.get("mode") or route["mode"]).strip().lower()
        if mode in {"scrape.do", "proxyscrape"}:
            mode = "simplyproxies"
        if mode == "direct":
            raise ValueError("Direct uses this PC, so there is no exit to test.")
        if mode == "pool":
            raise ValueError("Start the lane to download the free list, then test it there.")

        if mode == "simplyproxies":
            sp = route["simplyproxies"]
            if not (sp["username"] and sp["password"]):
                raise ValueError("Save your SimplyProxies username and password first.")
            if not sp["endpoints"]:
                raise ValueError("Save the SimplyProxies host and port first.")
            candidates = [
                (sp["host"], sp["port"], sp["username"], sp["password"], False, True)
            ]
        elif mode == "custom":
            custom = route["custom"]
            if not (
                custom["host"] and custom["port"] and custom["username"] and custom["password"]
            ):
                raise ValueError("Save the custom host, port, username and password first.")
            candidates = [
                (
                    custom["host"],
                    custom["port"],
                    custom["username"],
                    custom["password"],
                    # A Custom route can still point at scrape.do (its token in
                    # the username), and that host re-signs TLS with its own CA.
                    is_scrape_do(custom["host"]),
                    bool(custom.get("tls")),
                )
            ]
        else:
            raise ValueError("Unknown proxy route.")

        curl = shutil.which("curl")
        if not curl:
            raise RuntimeError("curl.exe was not found, so the route could not be tested.")

        result = {}
        for index, (host, port, user, password, insecure, tls) in enumerate(candidates, 1):
            result = self._route_test_once(curl, host, port, user, password, insecure, tls)
            result["mode"] = mode
            result["tried"] = index
            if result["ok"]:
                break
        return result

    def _route_test_once(
        self,
        curl: str,
        host: str,
        port: str,
        user: str,
        password: str,
        insecure: bool,
        tls: bool = False,
    ) -> dict:
        scheme = "https" if tls else "http"
        proxy_url = (
            f"{scheme}://{urllib.parse.quote(user, safe='')}:"
            f"{urllib.parse.quote(password, safe='')}@{host}:{port}"
        )
        headers_file = DATA_DIR / f"route-test-{secrets.token_hex(4)}.tmp"
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        args = [
            curl,
            "-sS",
            "--max-time",
            "15",
            "-D",
            str(headers_file),
            "-x",
            proxy_url,
            "-w",
            "\n%{http_code}",
        ]
        if insecure:
            # scrape.do terminates TLS with its own CA; the bridge already
            # scopes this exception to its host, and the test does the same.
            args.insert(1, "-k")
        started = time.time()
        try:
            proc = subprocess.run(
                args + ["https://api.ipify.org?format=json"],
                capture_output=True,
                text=True,
                timeout=22,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except subprocess.TimeoutExpired:
            headers_file.unlink(missing_ok=True)
            return {
                "ok": False,
                "status": 0,
                "ip": "",
                "ms": int((time.time() - started) * 1000),
                "detail": f"{host}:{port} did not answer within 15 seconds.",
            }
        except OSError as error:
            headers_file.unlink(missing_ok=True)
            raise RuntimeError(f"The route test could not start: {error}") from error
        elapsed = int((time.time() - started) * 1000)
        lines = (proc.stdout or "").strip().splitlines()
        status = 0
        body = ""
        if lines:
            try:
                status = int(lines[-1].strip())
            except ValueError:
                status = 0
            body = "\n".join(lines[:-1]).strip()
        ip = ""
        if body:
            try:
                data = json.loads(body)
                if isinstance(data, dict):
                    ip = str(data.get("ip") or "").strip()
            except (TypeError, ValueError):
                pass
        credits = ""
        try:
            for line in headers_file.read_text(encoding="utf-8", errors="ignore").splitlines():
                if "credit" in line.lower() and ":" in line:
                    credits = line.split(":", 1)[1].strip()
                    break
        except OSError:
            pass
        finally:
            headers_file.unlink(missing_ok=True)
        ok = status == 200 and bool(ip)
        detail = ""
        if not ok:
            detail = (proc.stderr or body or f"HTTP {status}").strip()
            # Some providers report quota and policy failures as JSON. Show
            # their own sentence instead of a wall of escaped JSON.
            try:
                data = json.loads(body)
            except (TypeError, ValueError):
                data = None
            if isinstance(data, dict):
                message = data.get("Message")
                if isinstance(message, list) and message:
                    detail = str(message[0])
                elif isinstance(message, str) and message:
                    detail = message
            detail = detail[:300]
            if detail and ip:
                detail = f"{detail} (exit {ip})"
        return {
            "ok": ok,
            "status": status,
            "ip": ip,
            "ms": elapsed,
            "credits": credits,
            "detail": detail,
            "host": f"{host}:{port}",
        }

    def connection_catalogue(self) -> dict:
        return connections_setup.load_catalogue(self.bridge_home() / "models-live.json")

    # -- tools (MCP servers, HTTP tools, plugins) -------------------------- #

    def tools_config(self) -> dict:
        tools = self.settings.get("tools")
        tools = tools if isinstance(tools, dict) else {}
        return {
            "mcp": [row for row in (tools.get("mcp") or []) if isinstance(row, dict)],
            "http": [row for row in (tools.get("http") or []) if isinstance(row, dict)],
        }

    def tools_view(self) -> dict:
        view = external_tools.status()
        view["config"] = self.tools_config()
        view["pluginsDir"] = str(DATA_DIR / "plugins")
        view["baseUrl"] = self.api_base_url()
        return view

    def tools_save(self, payload: dict | None = None) -> dict:
        payload = payload or {}
        tools = dict(self.settings.get("tools") or {})
        for key in ("mcp", "http"):
            if key not in payload:
                continue
            rows = payload.get(key)
            if not isinstance(rows, list):
                raise ValueError(f"{key} must be a list.")
            tools[key] = [row for row in rows if isinstance(row, dict)]
        self.settings["tools"] = tools
        self.save_settings(self.settings)
        external_tools.configure(tools, DATA_DIR)
        return self.tools_view()

    def tools_test(self, payload: dict | None = None) -> dict:
        payload = payload or {}
        kind = str(payload.get("kind") or "mcp").strip().lower()
        row = payload.get("row")
        return external_tools.test(kind, row if isinstance(row, dict) else {})

    def tools_reload(self, payload: dict | None = None) -> dict:
        external_tools.configure(self.tools_config(), DATA_DIR)
        return self.tools_view()

    def connections_view(self) -> dict:
        return connections_setup.snapshot(
            self.api_base_url(),
            self.connection_catalogue(),
            home=Path.home(),
        )

    def connections_apply(self, payload: dict | None = None) -> dict:
        app = str((payload or {}).get("app") or "").strip()
        return connections_setup.apply(
            app,
            self.api_base_url(),
            self.connection_catalogue(),
            home=Path.home(),
        )

    def host_log(self, lines: int = 180) -> dict:
        text = ""
        try:
            rows = HOST_LOG.read_text(encoding="utf-8", errors="replace").splitlines()
            text = "\n".join(rows[-max(20, int(lines)) :])
        except OSError:
            text = ""
        return {
            "ok": True,
            "text": text,
            "path": str(HOST_LOG),
        }

    def open_target(self, payload: dict | None = None) -> dict:
        target = str((payload or {}).get("target") or "").strip()
        if target == "data":
            os.startfile(str(DATA_DIR))
        elif target == "logs":
            path = self.bridge_home()
            path.mkdir(parents=True, exist_ok=True)
            os.startfile(str(path))
        elif target == "plugins":
            path = DATA_DIR / "plugins"
            path.mkdir(parents=True, exist_ok=True)
            os.startfile(str(path))
        elif target == "dashboard":
            webbrowser.open(self.bridge.dashboard_url)
        else:
            raise ValueError("Unknown folder.")
        return {"ok": True, "target": target}

    def note_leaving(self) -> None:
        """The page is unloading. Quit unless a reload starts talking again."""
        if self.quitting:
            return
        # A headless engine belongs to freeclaude-code, not to a chat window.
        # A stray page (or the desktop app sharing the port) must not stop it.
        if HEADLESS or not self.chat_opened:
            return
        left_at = time.time()

        def check() -> None:
            if self.quitting or not self.handle or self.handle.server is None:
                return
            # A reload or a second tab asks for the host view within a second.
            # No such request means the last window really went away.
            if self.page_seen <= left_at + 0.5:
                log("host: chat window closed")
                self.quit()

        with self._lock:
            if self._leave_timer is not None:
                self._leave_timer.cancel()
            timer = threading.Timer(15.0, check)
            timer.daemon = True
            self._leave_timer = timer
            timer.start()

    def quit(self) -> None:
        with self._lock:
            if self.quitting:
                return
            self.quitting = True
            timer, self._leave_timer = self._leave_timer, None
        if timer is not None:
            timer.cancel()
        log("host: shutting down")
        self.bridge.stop()
        self.infinall.stop()
        self.gptree_bridge.stop()
        self.apimodels_bridge.stop()
        try:
            self.apimodels.stop()
        except Exception:
            pass
        self.browser.stop()
        external_tools.close()
        if self.handle and self.handle.server is not None:
            try:
                self.handle.server.shutdown()
            except Exception:
                pass
        self._close_window()
        self._stop.set()

    def wait(self) -> None:
        self._stop.wait()

    # -- helpers ----------------------------------------------------------- #

    def control_view(self) -> dict:
        # The UI asks for this on load and after each action, so it doubles as
        # "a real page is still here" for the close-window timer.
        self.page_seen = time.time()
        route = proxy_route(self.settings)
        cap = route["capriole"]
        line = capriole_exit_line(route)
        health = self.bridge.health()
        session = (health or {}).get("session")
        if not isinstance(session, dict):
            session = self.bridge.session() if health else {}
        active_proxy = str((session or {}).get("proxy") or "")
        pool_count = max(
            int(self.bridge.free_pool or 0),
            int((session or {}).get("proxyPool") or 0),
        )
        folder = bridge_folder(self.settings)
        return {
            "ok": True,
            "app": APP_NAME,
            "version": APP_VERSION,
            "lane": LANE,
            "laneLabel": LANE_LABEL,
            "laneUp": bool(health),
            "laneState": self.bridge.state,
            "laneNote": self.bridge.state_note,
            "laneSince": self.bridge.state_since,
            "browserPort": self.browser.port,
            "browserBase": self.browser.base_url,
            "browserUp": self.browser.refresh(),
            "browserState": self.browser.state,
            "browserToken": self.browser.token,
            "browserError": self.browser.last_error,
            "models": int((health or {}).get("models") or 0),
            "bridgePort": self.bridge.port,
            "bridgeBase": self.api_base_url(),
            "dashboard": self.bridge.dashboard_url,
            "chatPort": self.handle.port if self.handle else 0,
            "chatUrl": self.url,
            "startOnLaunch": bool(self.settings.get("start_on_launch", START_ON_LAUNCH_DEFAULT)),
            "openChatOnLaunch": bool(self.settings.get("open_chat_on_launch", True)),
            "lastError": self.bridge.last_error,
            "proxy": {
                "mode": route["mode"],
                "host": cap["host"],
                "port": cap["port"],
                "username": cap["username"],
                "hasPassword": bool(route["custom"]["password"]),
                "simplyproxies": {
                    "username": route["simplyproxies"]["username"],
                    "host": route["simplyproxies"]["host"],
                    "port": route["simplyproxies"]["port"],
                    "count": len(route["simplyproxies"]["endpoints"]),
                    "hasPassword": bool(route["simplyproxies"]["password"]),
                },
                "custom": {
                    "host": route["custom"]["host"],
                    "port": route["custom"]["port"],
                    "username": route["custom"]["username"],
                    "hasPassword": bool(route["custom"]["password"]),
                    "tls": bool(route["custom"].get("tls")),
                },
                "rotateOnDead": bool(cap["rotate_on_dead"]),
                "rotateMode": (
                    "request" if line and is_scrape_do(cap["host"]) else "messages"
                ),
                "configured": bool(line)
                or bool(route["simplyproxies"]["endpoints"] and route["simplyproxies"]["password"]),
                "usingThisPc": (
                    active_proxy == "direct"
                    if active_proxy
                    else route["mode"] == "direct"
                    or (route["mode"] == "pool" and pool_count == 0)
                ),
                "free": {
                    "enabled": route["mode"] == "pool",
                    "pool": pool_count,
                    "note": self.bridge.free_note,
                },
            },
            "session": session or {},
            "infinall": self.infinall_view()["infinall"],
            "paths": {
                "data": str(DATA_DIR),
                "bridge": str(self.bridge_home()),
                "bridgeCode": str(folder) if folder else "",
                "node": node_exe(self.settings),
                "ui": str(UI_DIR),
                "hostLog": str(HOST_LOG),
                "bridgeLog": str(HOST_LOG),
            },
        }

    def bridge_home(self) -> Path:
        home = str(self.settings.get("bridge_home") or "").strip()
        return Path(home) if home else DATA_DIR / "host"

    def api_base_url(self) -> str:
        """One OpenAI-compatible endpoint for outside apps, taken from a live lane.

        The guest image lane is gone, so the local bridge no longer serves /v1.
        Every chat lane does, so point the connection snippets at whichever one
        is running and fall back to GPTree's default port when none is up yet.
        """
        for lane in (self.gptree_bridge, self.infinall, self.apimodels_bridge):
            if str(getattr(lane, "state", "")) == "up":
                return lane.base_url + "/v1"
        return self.gptree_bridge.base_url + "/v1"

    def reload_settings(self) -> dict:
        self.settings = load_settings()
        self.bridge.port = bridge_port(self.settings)
        return self.settings

    def save_settings(self, data: dict) -> None:
        save_settings(data)
        self.settings = data

    def open_chat(self) -> None:
        if not self.url:
            return
        try:
            opened = chat_server.open_chat_window(self.url, DATA_DIR)
        except Exception as error:
            log(f"host: could not open chat window: {error}")
            return
        if opened:
            self.window_proc = opened
        if opened and not getattr(self, "_chat_watch", False):
            self.chat_opened = True
            self._chat_watch = True
            threading.Thread(target=self._watch_chat, name="chat-watch", daemon=True).start()

    def _close_window(self) -> None:
        """Close the Edge app window this host opened, not the user's browser."""
        proc, self.window_proc = self.window_proc, None
        if proc is None or proc.poll() is not None:
            return
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            # A plain taskkill asks the window to close, so Edge can shut the
            # throwaway profile down cleanly instead of restoring it next time.
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=flags,
                timeout=5,
            )
            proc.wait(timeout=4)
            log("host: closed the chat window")
            return
        except Exception:
            pass
        try:
            proc.terminate()
            log("host: closed the chat window")
        except Exception as error:
            log(f"host: could not close the chat window: {error}")

    def _watch_chat(self) -> None:
        """Last-resort shutdown if the window vanishes without a page event."""
        # Headless engines are owned by freeclaude-code and have no window.
        if HEADLESS:
            return
        while not self._stop.wait(10.0):
            if self.quitting or not self.handle or self.handle.server is None:
                return
            if time.time() - self.handle.server.last_ping > 90:
                log("host: chat window went away")
                self.quit()
                return

    def open_dashboard(self) -> None:
        try:
            webbrowser.open(self.bridge.dashboard_url)
        except Exception as error:
            log(f"host: could not open dashboard: {error}")


# --------------------------------------------------------------------------- #
# entry point
# --------------------------------------------------------------------------- #


def main() -> int:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    log(f"host: freeclaude {APP_VERSION} starting" + (" (headless)" if HEADLESS else ""))
    log(f"host: ui={UI_DIR} backend={BACKEND_DIR} bridge={BRIDGE_DIR}")

    host = Host()
    handle = host.serve()
    if handle.server is None:
        # Another copy already owns the chat server. Open it and leave the
        # lane and lifecycle to that copy.
        log(f"host: attaching to the freeclaude already on {handle.url}")
        if not HEADLESS:
            try:
                chat_server.open_chat_window(handle.url, DATA_DIR)
            except Exception:
                pass
        return 0

    # The lanes start while the window opens; nothing waits on Edge.
    # Infinall is a second, independent lane. It only starts once an account
    # has been generated, so a fresh install does not spawn an idle process.
    saved = read_infinall_state()
    cookies = saved.get("cookies") if isinstance(saved.get("cookies"), dict) else {}
    if cookies.get("refresh_token"):

        def _autostart_infinall() -> None:
            host.start_lane(INFINALL_LANE)
            host.infinall.wait_ready(20.0)

        threading.Thread(
            target=_autostart_infinall,
            name="infinall-autostart",
            daemon=True,
        ).start()

    # GPTree's lane is chat-only and needs an account before it can start; the
    # signup tab writes one. Start it here when one already exists.
    if str(gptree_account().get("email") or ""):

        def _autostart_gptree() -> None:
            host.gptree_bridge.start(host.settings)
            host.gptree_bridge.wait_ready(20.0)

        threading.Thread(
            target=_autostart_gptree,
            name="gptree-autostart",
            daemon=True,
        ).start()

    # APIModels' chat lane works from saved sk_ API keys; one account is enough
    # to start it on launch without touching the signup route.
    if str(apimodels_account().get("apiKey") or ""):

        def _autostart_apimodels() -> None:
            host.apimodels_bridge.start(host.settings)
            host.apimodels_bridge.wait_ready(20.0)

        threading.Thread(
            target=_autostart_apimodels,
            name="apimodels-autostart",
            daemon=True,
        ).start()

    if not HEADLESS and host.settings.get("open_chat_on_launch", True):
        opener = threading.Timer(0.35, host.open_chat)
        opener.daemon = True
        opener.start()

    host.wait()
    log("host: exited")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
