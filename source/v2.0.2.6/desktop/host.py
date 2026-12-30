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
import copy
import ctypes
import json
import math
import mimetypes
import os
import platform
import re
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

import atomic_io
import crawlbase_lane
import mailfarm_bundle
import onemin_auto
import onemin_lane
import onemin_media
import setup_flow
import viktor_auto
import viktor_lane

APP_NAME = "freeclaude"
APP_VERSION = "2.0.2.6"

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
DEFAULT_BRIDGE_PORT = 8792
DEFAULT_BROWSER_PORT = 8793
ONEMIN_LANE = "onemin"
ONEMIN_LABEL = "1min.ai"
DEFAULT_ONEMIN_PORT = 8800
ONEMIN_OUT = DATA_DIR / "host" / "onemin-bridge.log"
VIKTOR_LANE = "viktor"
VIKTOR_LABEL = "Viktor"
DEFAULT_VIKTOR_PORT = 8801
VIKTOR_OUT = DATA_DIR / "host" / "viktor-bridge.log"
# MailFarm's desktop app serves this loopback API. The host asks it for
# domain-account state and domain jobs instead of touching MailFarm's files or
# network clients (challenge flows, catch-all provisioning) directly.
MAILFARM_API = os.environ.get("FREECLAUDE_MAILFARM_API", "http://127.0.0.1:8765").rstrip("/")
MAILFARM_CHECK_TTL = 20.0
# Bright Data Scraping Browser endpoint defaults. Users bring their own zone
# username and password on the Bright Data tab; nothing is pre-filled, and the
# tab saves the password encrypted with Windows DPAPI in settings.json.
DEFAULT_BRIGHTDATA_USER = ""
DEFAULT_BRIGHTDATA_PASSWORD = ""
DEFAULT_BRIGHTDATA_HOST = "brd.superproxy.io:9222"
DEFAULT_CRAWLBASE_HOST = "smartproxy.crawlbase.com"
DEFAULT_CRAWLBASE_PORT = "8012"
CHAT_PORT_TRIES = (8895, 8896, 8897, 8898)
START_ON_LAUNCH_DEFAULT = True
# Headless mode starts the same engine without a browser window. It keeps the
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


def _mask_email(value: str) -> str:
    text = str(value or "")
    if "@" not in text:
        return text
    name, domain = text.split("@", 1)
    head = name[:1] or "*"
    return f"{head}***@{domain}"


def _collect_secrets(value, out: list[str], key: str = "") -> None:
    lowered = key.lower()
    sensitive = any(
        token in lowered
        for token in ("token", "password", "passwd", "secret", "apikey", "api_key", "authorization")
    )
    if isinstance(value, dict):
        for child_key, child in value.items():
            _collect_secrets(child, out, str(child_key))
        return
    if isinstance(value, list):
        for child in value:
            _collect_secrets(child, out, key)
        return
    if sensitive and isinstance(value, str):
        text = value.strip()
        if len(text) >= 6 and not text.startswith(("http://", "https://")):
            out.append(text)


def sanitize_report(text: str, secrets=()) -> str:
    """Remove secrets, DPAPI blobs, URLs with credentials and email addresses."""
    result = str(text or "")
    for secret in sorted({str(item) for item in secrets if item and len(str(item)) >= 6}, key=len, reverse=True):
        result = result.replace(secret, "[redacted]")
    result = re.sub(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=\-]{12,}", r"\1[redacted]", result)
    result = re.sub(
        r"(?i)\b(password|passwd|api[_ -]?key|token|secret|authorization)\b(\s*[:=]\s*)[^\s,;]+",
        r"\1\2[redacted]",
        result,
    )
    result = re.sub(r"(?i)\b(wss?|https?)://([^/\s:@]+):([^/\s@]+)@", r"\1://***:***@", result)
    result = re.sub(r"\b[A-Za-z0-9+/]{80,}={0,2}\b", "[blob]", result)
    result = re.sub(
        r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b",
        lambda match: _mask_email(match.group(0)),
        result,
    )
    return result


# --------------------------------------------------------------------------- #
# settings
# --------------------------------------------------------------------------- #


def load_settings() -> dict:
    # A custom FREECLAUDE_DATA directory (fresh-profile tests, portable runs)
    # must be fully isolated: never fall back to the default profile's
    # settings, which would leak the operator's accounts and keys into it.
    paths = [SETTINGS_FILE]
    if not str(os.environ.get("FREECLAUDE_DATA") or "").strip():
        paths.append(LEGACY_SETTINGS)
    for path in paths:
        try:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
        except Exception:
            continue
        if isinstance(data, dict):
            return data
    return {}


def save_settings(data: dict) -> None:
    atomic_io.atomic_write_json(SETTINGS_FILE, data, indent=2)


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


def _default_brightdata() -> dict:
    return {
        "user": DEFAULT_BRIGHTDATA_USER,
        "password_enc": "",
        "host": DEFAULT_BRIGHTDATA_HOST,
        "country": "",
        "rotate": True,
        "useForOnemin": False,
    }


def brightdata_config(settings: dict) -> dict:
    """Effective Bright Data settings from the user's own saved values."""
    raw = settings.get("brightdata") if isinstance(settings, dict) else None
    saved = isinstance(raw, dict)
    raw = raw if saved else _default_brightdata()
    user = str(raw.get("user") or "").strip()
    host = str(raw.get("host") or DEFAULT_BRIGHTDATA_HOST).strip()
    host = re.sub(r"^wss?://", "", host).rstrip("/")
    country = re.sub(r"[^a-zA-Z]", "", str(raw.get("country") or ""))[:2].lower()
    password = unprotect_secret(str(raw.get("password_enc") or ""))
    rotate = bool(raw.get("rotate", True))
    use_for_onemin = bool(raw.get("useForOnemin", False))
    last_test = raw.get("lastTest") if isinstance(raw.get("lastTest"), dict) else None
    view = {
        "user": user,
        "host": host,
        "country": country,
        "rotate": rotate,
        "useForOnemin": use_for_onemin,
        "hasPassword": bool(password),
        "configured": bool(user and password and host),
        "endpoint": f"wss://{user}:***@{host}" if user and host else "",
        "lastTest": last_test,
    }
    return {"user": user, "password": password, "host": host,
            "country": country, "rotate": rotate,
            "use_for_onemin": use_for_onemin, "view": view}


def brightdata_stored(settings: dict) -> dict:
    """The settings.json shape for Bright Data (never stores plaintext)."""
    raw = settings.get("brightdata") if isinstance(settings, dict) else None
    if isinstance(raw, dict) and raw.get("password_enc"):
        return dict(raw)
    cfg = brightdata_config(settings)
    return {
        "user": cfg["user"],
        "password_enc": protect_secret(cfg["password"]),
        "host": cfg["host"],
        "country": cfg["country"],
        "rotate": cfg["rotate"],
        "useForOnemin": cfg["use_for_onemin"],
    }


def brightdata_cdp_url(settings: dict, fresh_session: bool = True) -> str:
    """Build the CDP websocket URL; fresh_session appends a fresh -session-id."""
    cfg = brightdata_config(settings)
    if not cfg["view"]["configured"]:
        return ""
    user = cfg["user"]
    base = re.sub(r"-session-[A-Za-z0-9]+$", "", user)
    if cfg["country"] and "-country-" not in base:
        base += f"-country-{cfg['country']}"
    if fresh_session and cfg["rotate"]:
        base += "-session-" + secrets.token_hex(4)
    password = urllib.parse.quote(cfg["password"], safe="")
    return f"wss://{base}:{password}@{cfg['host']}"


def proxy_route(settings: dict) -> dict:
    """Resolve the saved proxy choice into one active route.

    The four routes are exclusive: ``direct``, ``pool``, ``crawlbase`` and
    ``custom``.  Older settings kept a single exit under ``proxy.capriole``;
    the custom store absorbs those on read, so an upgrade keeps the route the
    user last had.  A retired route name falls back to direct.
    """
    route = settings.get("proxy")
    if not isinstance(route, dict):
        route = {}
    free_raw = route.get("free") if isinstance(route.get("free"), dict) else {}
    custom_raw = route.get("custom") if isinstance(route.get("custom"), dict) else {}
    cb_raw = route.get("crawlbase") if isinstance(route.get("crawlbase"), dict) else {}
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
    custom_pass = (
        str(custom_raw.get("password") or "")
        or unprotect_secret(str(custom_raw.get("password_enc") or ""))
        or (legacy_pass if legacy_host and not legacy_scrape else "")
    )
    custom_tls = bool(custom_raw.get("tls", legacy.get("tls", False)))
    custom_rotate = bool(custom_raw.get("rotate_on_dead", True))

    cb_token = str(cb_raw.get("token") or "").strip() or unprotect_secret(
        str(cb_raw.get("token_enc") or "")
    ).strip()
    cb_host = str(cb_raw.get("host") or "").strip() or DEFAULT_CRAWLBASE_HOST
    cb_port = str(cb_raw.get("port") or "").strip() or DEFAULT_CRAWLBASE_PORT

    mode = str(route.get("mode") or "").strip().lower()
    if mode in {"scrape.do", "proxyscrape", "scrapeops"}:
        mode = "direct"
    if mode not in {"direct", "pool", "crawlbase", "custom"}:
        if bool(free_raw.get("enabled", False)):
            mode = "pool"
        elif legacy_host and legacy_user and not legacy_scrape:
            mode = "custom"
        elif custom_host and custom_user:
            mode = "custom"
        else:
            mode = "direct"
    if mode == "crawlbase" and not cb_token:
        mode = "direct"

    host, port, username, password = custom_host, custom_port or "8000", custom_user, custom_pass
    tls = custom_tls
    if mode == "crawlbase":
        host, port, username, password = cb_host, cb_port, cb_token, ""
        tls = False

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
            "enabled": mode in {"crawlbase", "custom"},
            "rotate_on_dead": custom_rotate,
        },
        "crawlbase": {
            "token": cb_token,
            "host": cb_host,
            "port": cb_port,
            "count": 1 if cb_token else 0,
        },
        "custom": {
            "host": custom_host,
            "port": custom_port,
            "username": custom_user,
            "password": custom_pass,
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


def crawlbase_proxy_url(route: dict, tls: bool = False) -> str:
    """Crawlbase Smart AI Proxy URL for direct HTTP clients."""
    cb = route.get("crawlbase") or {}
    token = urllib.parse.quote(str(cb.get("token") or ""), safe="")
    host = str(cb.get("host") or DEFAULT_CRAWLBASE_HOST)
    port = str(cb.get("port") or DEFAULT_CRAWLBASE_PORT)
    if not token:
        return ""
    scheme = "https" if tls else "http"
    return f"{scheme}://{token}:@{host}:{port}"


CRAWLBASE_ERROR_RE = re.compile(
    r"smartproxy\.crawlbase|crawlbase(?:\.com)?\b|"
    r"proxy[\s_-]*(?:authentication|auth|credentials?|connection|connect|tunnel|"
    r"refused|rejected|denied|unauthori[sz]ed|required|failed|error)|"
    r"(?:unable|failed|could not) to (?:connect|reach|establish)[^.]{0,40}proxy|"
    r"tunnel connection failed|\b407\b|"
    r"account is blocked|pc_status[\"']?\s*[:=]\s*403|crawlbase\.com/console/billing",
    re.IGNORECASE,
)


def looks_like_crawlbase_error(text: str, code: str = "") -> bool:
    """True when a failure text/code looks like a rejected Crawlbase exit."""
    code_text = str(code or "").lower()
    if any(token in code_text for token in ("proxy_blocked", "proxy_quota", "proxy_failed", "proxy_auth")):
        return True
    return bool(CRAWLBASE_ERROR_RE.search(str(text or "")))


def _route_static_urls(route: dict) -> list[str]:
    """Exit URLs the saved route already carries (no network download)."""
    urls: list[str] = []
    mode = route.get("mode")
    if mode == "crawlbase":
        url = crawlbase_proxy_url(route, tls=False)
        if url:
            urls.append(url)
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
    elif mode in ("custom", "crawlbase", "pool"):
        count = 0
        note = "The saved route is missing credentials or endpoints."
    else:
        count = 0
        note = ""
    return {"mode": mode, "count": count, "note": note}


def route_exits(settings: dict, limit: int = 8) -> dict:
    """Resolve the Proxy page route into signup exit URLs.

    Used only by the 1min.ai signup browser: ``direct``, the free ``pool``,
    ``crawlbase`` or ``custom``. Viktor never uses a proxy (its signup runs
    native Edge directly and its chat bridge talks to viktor.com directly).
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


def onemin_port(settings: dict) -> int:
    ports = settings.get("ports") if isinstance(settings.get("ports"), dict) else {}
    try:
        value = int(ports.get("onemin") or 0)
    except (TypeError, ValueError):
        value = 0
    if 1024 < value < 65536:
        return value
    return DEFAULT_ONEMIN_PORT


def onemin_bridge_folder() -> Path | None:
    custom = os.environ.get("FREECLAUDE_ONEMIN") or ""
    candidates: list[Path] = []
    if custom:
        candidates.append(Path(custom).expanduser())
    candidates += [ROOT / "onemin", BUNDLE / "onemin-node"]
    for candidate in candidates:
        try:
            if (candidate / "bridge.mjs").is_file():
                return candidate
        except OSError:
            continue
    return None


def viktor_port(settings: dict) -> int:
    ports = settings.get("ports") if isinstance(settings.get("ports"), dict) else {}
    try:
        value = int(ports.get("viktor") or 0)
    except (TypeError, ValueError):
        value = 0
    if 1024 < value < 65536:
        return value
    return DEFAULT_VIKTOR_PORT


def viktor_bridge_folder() -> Path | None:
    custom = os.environ.get("FREECLAUDE_VIKTOR") or ""
    candidates: list[Path] = []
    if custom:
        candidates.append(Path(custom).expanduser())
    candidates += [ROOT / "viktor", BUNDLE / "viktor"]
    for candidate in candidates:
        try:
            if (candidate / "bridge.mjs").is_file():
                return candidate
        except OSError:
            continue
    return None


def viktor_saved_accounts() -> list[dict]:
    """Saved Viktor logins (newest row per email that carries a token)."""
    path = DATA_DIR / "viktor" / "viktor-accounts.json"
    try:
        rows = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if isinstance(rows, dict) and isinstance(rows.get("accounts"), list):
        rows = rows["accounts"]
    if not isinstance(rows, list):
        return []
    latest: dict[str, dict] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        email = str(row.get("email") or "").strip().lower()
        if not email or not str(row.get("token") or "").strip():
            continue
        prev = latest.get(email)
        stamp = str(row.get("loggedInAt") or row.get("createdAt") or "")
        prev_stamp = str(prev.get("loggedInAt") or prev.get("createdAt") or "") if prev else ""
        if prev is None or stamp >= prev_stamp:
            latest[email] = row
    return list(latest.values())


def onemin_saved_accounts() -> list[dict]:
    """Saved 1min.ai accounts that hold an API key, newest row per email."""
    path = DATA_DIR / "onemin" / "onemin-accounts.json"
    try:
        rows = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(rows, list):
        return []
    latest: dict[str, dict] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        email = str(row.get("email") or "").strip().lower()
        if email and str(row.get("apiKey") or "").strip():
            latest[email] = row
    return list(latest.values())


def onemin_accounts() -> list[dict]:
    return [
        row
        for row in onemin_saved_accounts()
        if str(row.get("status") or "ACTIVE").upper() not in ("DELETED", "BANNED", "DISABLED")
    ]


def lane_auto_delete_dead(settings: dict, lane: str) -> bool:
    info = settings.get(lane) if isinstance(settings, dict) else None
    return bool(isinstance(info, dict) and info.get("auto_delete_dead"))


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


def json_call(
    url: str,
    body: dict | None = None,
    timeout: float = 12.0,
    method: str | None = None,
):
    """Call a loopback helper and keep structured 4xx answers.

    Media quotes and job creation can legitimately answer 402 with the quote
    attached; urllib would turn that into an exception and lose the numbers the
    composer needs, so this returns ``(status, parsed)`` instead.
    """
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"content-type": "application/json"} if data is not None else {}
    request = urllib.request.Request(
        url,
        data=data,
        headers=headers,
        method=method or ("POST" if data is not None else "GET"),
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8")
            parsed = json.loads(raw) if raw.strip() else {}
            return response.status, parsed
    except urllib.error.HTTPError as error:
        try:
            raw = error.read().decode("utf-8")
            parsed = json.loads(raw) if raw.strip() else {}
        except Exception:
            parsed = {"error": {"message": str(error)}}
        if not isinstance(parsed, dict):
            parsed = {"error": {"message": str(parsed)}}
        return error.code, parsed
    except Exception as error:  # connection refused, timeout
        return 0, {"error": {"message": str(error)}, "ok": False}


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
            # Loopback ports that nothing listens on take the full timeout to
            # refuse on some Windows setups, so keep this probe short.
            payload = get_json(self.base_url + "/health", 0.25)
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
        elif route["mode"] == "crawlbase":
            # The bridge pool path understands credentials and TLS upstream;
            # Crawlbase supplies one rotating proxy URL.
            url = crawlbase_proxy_url(route, tls=False)
            if url:
                env["CAPRIOLE_PROXY_POOL"] = url
                env["CAPRIOLE_PROXY_POOL_LABEL"] = "Crawlbase"
                env["CAPRIOLE_PROXY_POOL_TLS"] = "0"
                env["CAPRIOLE_REQUIRE_PROXY"] = "1"
                env.pop("CAPRIOLE_PROXY", None)
                env.pop("CAPRIOLE_PROXY_TLS", None)
                log("bridge: Crawlbase rotating proxy route")
            else:
                env.pop("CAPRIOLE_PROXY", None)
                env.pop("CAPRIOLE_PROXY_POOL", None)
                env["CAPRIOLE_REQUIRE_PROXY"] = "1"
                log("bridge: the Crawlbase route has no saved token")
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
            self._set_state("starting", "Starting the guest laneâ€¦")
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


class OneminBridge:
    """The 1min.ai chat lane. A Node sidecar rotates saved account API keys."""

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
            log(f"onemin: {state}{' - ' + note if note else ''}")
        self.state_note = note

    def health(self) -> dict | None:
        try:
            payload = get_json(self.base_url + "/health", 0.35)
            if payload.get("ok") and payload.get("lane") == ONEMIN_LANE:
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
                log(f"onemin: {self.last_error}")
                return False
            if not onemin_saved_accounts():
                self.last_error = "no 1min.ai API key yet"
                self._set_state("down", "Create an account in the 1min.ai tab.")
                return False
            folder = onemin_bridge_folder()
            if not folder:
                self.last_error = "the 1min.ai bridge folder is missing"
                self._set_state("failed", self.last_error)
                return False
            node = node_exe(settings)
            if not node:
                self.last_error = "Node.js was not found (install it or set node_path)"
                self._set_state("failed", self.last_error)
                return False

            env = os.environ.copy()
            env["ONEMIN_PORT"] = str(self.port)
            env["ONEMIN_STATE_DIR"] = str(DATA_DIR / "onemin")
            env.pop("__COMPAT_LAYER", None)

            ONEMIN_OUT.parent.mkdir(parents=True, exist_ok=True)
            output = ONEMIN_OUT.open("ab")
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
                self._set_state("failed", "The 1min.ai lane could not be started.")
                log(f"onemin: could not start: {error}")
                return False
            finally:
                try:
                    output.close()
                except Exception:
                    pass

            self.last_error = ""
            self._set_state("starting", "Starting the 1min.ai lane\u2026")
            log(f"onemin: started {node} bridge.mjs on port {self.port}")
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
        self.last_error = f"the 1min.ai lane did not answer on port {self.port}"
        self._set_state("failed", "The 1min.ai lane did not start. Open the log.")
        return False

    def log_text(self, lines: int = 120) -> str:
        try:
            text = ONEMIN_OUT.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""
        return "\n".join(text.splitlines()[-lines:])


class MailfarmBridge:
    """Client for MailFarm's loopback API (domain-account key + domain jobs).

    MailFarm owns the ddnss account creation/refresh and host provisioning
    logic (including its headless-browser signup flow). The host only relays
    state and requests, caching the account validity check so the 1.5 s UI
    poll does not hammer ddnss.de.
    """

    def __init__(self, base_url: str | None = None) -> None:
        self.base_url = (base_url or MAILFARM_API).rstrip("/")
        self._lock = threading.Lock()
        self._status: dict | None = None
        self._checked_at = 0.0
        self._last_job_finished = ""

    def _call(self, path: str, method: str = "GET", body: dict | None = None,
              timeout: float = 6.0) -> tuple[int, dict]:
        try:
            status, payload = json_call(self.base_url + path, body, method=method,
                                        timeout=timeout)
        except Exception as error:  # noqa: BLE001 - offline is a state, not a crash
            return 0, {"ok": False, "error": str(error)}
        if not isinstance(payload, dict):
            payload = {}
        return status, payload

    @staticmethod
    def _error_text(status: int, payload: dict, fallback: str = "") -> str:
        raw = payload.get("error") if isinstance(payload, dict) else ""
        if isinstance(raw, dict):
            raw = raw.get("message") or raw.get("code") or ""
        text = str(raw or payload.get("message") or "").strip() if isinstance(payload, dict) else ""
        return text or fallback or f"MailFarm API answered HTTP {status or 'error'}."

    def _check(self, force: bool = False) -> dict:
        now = time.time()
        if not force and self._status is not None and now - self._checked_at < MAILFARM_CHECK_TTL:
            return dict(self._status)

        def accept(payload: dict) -> dict:
            data = dict(payload)
            data.pop("ok", None)
            data["available"] = True
            data["error"] = str(data.get("error") or "")
            return data

        # The live check asks dynv6.com and can take longer than a UI poll or
        # hit a transient network error. Fall back to a cached local read
        # (no dynv6 round-trip) before marking the key state unavailable, so a
        # saved VoidCaptcha key never looks missing just because dynv6 was slow.
        status, payload = self._call("/api/v1/dynv6?check=1", timeout=18.0)
        if status == 200 and payload.get("ok"):
            data = accept(payload)
            previous = self._status or {}
            if (data.get("tokenValid") is None and data.get("hasToken")
                    and previous.get("tokenValid") is True):
                # The API reached us but dynv6 timed out; keep the last
                # confirmed key verdict so it does not look missing.
                data["tokenValid"] = True
                if previous.get("zones") is not None:
                    data["zones"] = previous["zones"]
                data["checkNote"] = "ddnss check timed out; showing the saved account state"
        elif status == 404:
            data = {
                "available": False, "hasToken": None, "tokenValid": None,
                "hasVoidcaptcha": None, "hasAccount": None, "email": "",
                "error": "This MailFarm API build has no domain-account endpoints. Restart freeclaude on the updated build.",
            }
        else:
            live_error = self._error_text(status, payload, "Could not read ddnss account state from MailFarm.")
            fallback_status, fallback = self._call("/api/v1/dynv6", timeout=4.0)
            if fallback_status == 200 and fallback.get("ok"):
                data = accept(fallback)
                previous = self._status or {}
                if (data.get("tokenValid") is None and data.get("hasToken")
                        and previous.get("tokenValid") is True):
                    # Keep the last confirmed verdict while dynv6 is unreachable.
                    data["tokenValid"] = True
                    if previous.get("zones") is not None:
                        data["zones"] = previous["zones"]
                data["error"] = ""
                data["checkNote"] = f"ddnss check unavailable ({live_error}); showing saved account state"
                self._status = data
                # Retry the live check soon instead of waiting the full TTL.
                self._checked_at = now - max(0.0, MAILFARM_CHECK_TTL - 5.0)
                return dict(data)
            data = {
                "available": False, "hasToken": None, "tokenValid": None,
                "hasVoidcaptcha": self._status.get("hasVoidcaptcha") if self._status else None,
                "hasAccount": self._status.get("hasAccount") if self._status else None,
                "email": str((self._status or {}).get("email") or ""),
                "error": live_error,
            }
        if data.get("available") and data.get("hasToken") and data.get("tokenValid") is None:
            # Transient dynv6 failure: retry the live check soon rather than
            # holding the unknown verdict for the full cache TTL.
            self._status = data
            self._checked_at = now - max(0.0, MAILFARM_CHECK_TTL - 5.0)
            return dict(data)
        self._status = data
        self._checked_at = now
        return dict(data)

    def view(self, force_check: bool = False) -> dict:
        with self._lock:
            health_status, health = self._call("/api/v1/health", timeout=2.5)
            online = bool(health_status == 200 and health.get("ok"))
            base = {
                "ok": True,
                "api": self.base_url,
                "online": online,
                "version": str(health.get("version") or ""),
                "error": "",
                "domains": [],
                "liveDomains": [],
                "resumableDomains": [],
                "job": None,
                "dynv6": {},
                "hasVoidcaptcha": bool((self._status or {}).get("hasVoidcaptcha")),
                "checkedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }
            if not online:
                base["error"] = (
                    f"MailFarm's local API is not answering at {self.base_url}. "
                    "The bundled service starts with freeclaude; restart freeclaude if this persists."
                )
                base["dynv6"] = {
                    "available": False, "hasToken": None, "tokenValid": None,
                    "hasVoidcaptcha": None, "hasAccount": None, "email": "",
                    "error": base["error"],
                }
                return base

            job_status, job_payload = self._call("/api/v1/jobs/current", timeout=3.0)
            job = job_payload.get("job") if job_status == 200 and isinstance(job_payload.get("job"), dict) else None
            finished = str((job or {}).get("finishedAt") or "")
            if finished and finished != self._last_job_finished:
                self._last_job_finished = finished
                force_check = True
            base["job"] = job
            base["jobsSupported"] = bool(job_status == 200)

            domains_status, domains_payload = self._call("/api/v1/domains", timeout=4.0)
            if domains_status == 200 and isinstance(domains_payload.get("domains"), list):
                rows = []
                for row in domains_payload["domains"]:
                    if not isinstance(row, dict):
                        continue
                    verdict = str(row.get("verdict") or "")
                    domain = str(row.get("domain") or "")
                    kind = str(row.get("kind") or "")
                    inbox = str(row.get("inbox") or "")
                    resumable = bool(row.get("resumable")) or (
                        verdict in ("pending", "error")
                        and kind in ("", "inboxes", "external")
                        and bool(inbox)
                        and bool(domain)
                    )
                    rows.append({
                        "domain": domain,
                        "verdict": verdict,
                        "kind": kind,
                        "inbox": inbox,
                        "addresses": [str(a) for a in (row.get("addresses") or []) if str(a)],
                        "lastError": str(row.get("last_error") or ""),
                        "createdAt": str(row.get("created_at") or ""),
                        "lastChecked": str(row.get("last_checked") or ""),
                        "resumable": resumable,
                    })
                base["domains"] = rows
                base["liveDomains"] = [row["domain"] for row in rows if row["verdict"] == "live"]
                base["resumableDomains"] = [row["domain"] for row in rows if row["resumable"]]

            status = self._check(force=force_check)
            base["dynv6"] = status
            base["hasVoidcaptcha"] = bool(status.get("hasVoidcaptcha"))
            if not status.get("available"):
                base["error"] = str(status.get("error") or "")
            return base

    def post(self, path: str, body: dict | None = None, timeout: float = 10.0) -> dict:
        status, payload = self._call(path, method="POST", body=body or {}, timeout=timeout)
        if status == 0:
            raise ValueError(
                f"MailFarm's local API is not answering at {self.base_url}. "
                "The bundled service starts with freeclaude; restart freeclaude if this persists."
            )
        if status >= 400 or payload.get("ok") is False:
            raise ValueError(self._error_text(status, payload, "MailFarm refused that request."))
        return payload

    def ensure_dynv6(self) -> dict:
        data = self.post("/api/v1/dynv6/ensure")
        self._checked_at = 0.0
        return {**self.view(), "message": "Creating or refreshing the ddnss domain account..."}

    def cancel(self) -> dict:
        data = self.post("/api/v1/jobs/cancel")
        return {**self.view(), "message": str(data.get("message") or "Stopping the job...")}

    def save_settings(self, payload: dict) -> dict:
        body = {"voidcaptcha_key": str((payload or {}).get("voidcaptcha_key") or "").strip()}
        self.post("/api/v1/settings", body)
        self._checked_at = 0.0
        message = "VoidCaptcha key saved." if body["voidcaptcha_key"] else "VoidCaptcha key cleared."
        return {**self.view(force_check=True), "message": message}

    def create_domain(self, payload: dict) -> dict:
        payload = payload or {}
        body = {}
        label = str(payload.get("domain") or payload.get("label") or "").strip()
        target = str(payload.get("target") or "").strip()
        if label:
            body["domain"] = label
        if target:
            body["target"] = target
        for key in ("root", "suffix", "provider", "roots",
                    "excludeRoots", "excludeDomains", "randomRoot"):
            value = payload.get(key)
            if value not in (None, "", []):
                body[key] = value
        if not label and not body.get("root") and not body.get("randomRoot"):
            body["root"] = "random"
            body["provider"] = "ddnss"
        data = self.post("/api/v1/domains", body)
        job = data.get("job") if isinstance(data.get("job"), dict) else {}
        domain = ""
        if isinstance(job.get("result"), dict):
            domain = str(job["result"].get("domain") or "")
        if not domain:
            domain = label or (
                str((job.get("result") or {}).get("domain") or "")
                if isinstance(job.get("result"), dict) else ""
            )
        message = str(data.get("message") or "")
        if not message:
            job_label = str(job.get("label") or "")
            if job_label.lower().startswith("resume"):
                message = f"Retrying {domain or 'the existing domain'}..."
            elif job:
                message = f"Creating {domain or 'domain'}..."
            else:
                message = "Creating domain..."
        return {**self.view(), "message": message}

    def verify_domain(self, payload: dict) -> dict:
        body = {}
        zone = str((payload or {}).get("domain") or "").strip()
        if zone:
            body["domain"] = zone
        if (payload or {}).get("wait"):
            body["wait"] = True
        data = self.post("/api/v1/domains/verify", body)
        message = str(data.get("message") or "Checking the domain's DNS records...")
        return {**self.view(), "message": message}


class ViktorBridge:
    """The Viktor chat lane. A Node sidecar reuses saved browser login JWTs."""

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
            log(f"viktor: {state}{' - ' + note if note else ''}")
        self.state_note = note

    def health(self) -> dict | None:
        try:
            payload = get_json(self.base_url + "/health", 0.35)
            if payload.get("ok") and payload.get("lane") == VIKTOR_LANE:
                if self.state != "up":
                    self._set_state("up", "")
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
                log(f"viktor: {self.last_error}")
                return False
            if not viktor_saved_accounts():
                self.last_error = "no Viktor login saved yet"
                self._set_state("down", "Create an account in the Viktor tab.")
                return False
            folder = viktor_bridge_folder()
            if not folder:
                self.last_error = "the Viktor bridge folder is missing"
                self._set_state("failed", self.last_error)
                return False
            node = node_exe(settings)
            if not node:
                self.last_error = "Node.js was not found (install it or set node_path)"
                self._set_state("failed", self.last_error)
                return False

            env = os.environ.copy()
            env["VIKTOR_PORT"] = str(self.port)
            env["VIKTOR_STATE_DIR"] = str(DATA_DIR / "viktor")
            env.pop("__COMPAT_LAYER", None)

            VIKTOR_OUT.parent.mkdir(parents=True, exist_ok=True)
            output = VIKTOR_OUT.open("ab")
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
                self._set_state("failed", "The Viktor lane could not be started.")
                log(f"viktor: could not start: {error}")
                return False
            finally:
                try:
                    output.close()
                except Exception:
                    pass

            self.last_error = ""
            self._set_state("starting", "Starting the Viktor lane\u2026")
            log(f"viktor: started {node} bridge.mjs on port {self.port}")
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
        self.last_error = f"the Viktor lane did not answer on port {self.port}"
        self._set_state("failed", "The Viktor lane did not start. Open the log.")
        return False

    def log_text(self, lines: int = 120) -> str:
        try:
            text = VIKTOR_OUT.read_text(encoding="utf-8", errors="replace")
            if text.strip():
                return "\n".join(text.splitlines()[-lines:])
        except OSError:
            pass
        try:
            text = (DATA_DIR / "viktor" / "viktor-bridge.log").read_text(
                encoding="utf-8", errors="replace"
            )
        except OSError:
            return ""
        return "\n".join(text.splitlines()[-lines:])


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
        if path == "/api/host/status-report":
            self.server.touch()
            self._host_get("host_status_report")
            return
        if path == "/api/tools":
            self.server.touch()
            self._host_get("host_tools_view")
            return
        if path == "/api/host/brightdata":
            self.server.touch()
            self._host_get("host_brightdata_view")
            return
        if path == "/api/host/onemin":
            self.server.touch()
            self._host_get("host_onemin_view")
            return
        if path == "/api/host/viktor":
            self.server.touch()
            self._host_get("host_viktor_view")
            return
        if path == "/api/host/viktor/auto":
            self.server.touch()
            self._host_get("host_viktor_auto_view")
            return
        if path == "/api/host/mailfarm":
            self.server.touch()
            self._host_get("host_mailfarm_view")
            return
        if path == "/api/host/setup":
            self.server.touch()
            self._host_get("host_setup_view")
            return
        if path == "/api/host/bootstrap":
            self.server.touch()
            self._host_get("host_bootstrap_view")
            return
        if path == "/api/host/crawlbase":
            self.server.touch()
            self._host_get("host_crawlbase_view")
            return
        if path == "/api/host/onemin/auto":
            self.server.touch()
            self._host_get("host_onemin_auto_view")
            return
        if path == "/api/host/media/models":
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            force = str((query.get("refresh") or ["0"])[0]).lower() in ("1", "true", "yes")
            self.server.touch()
            callback = self._host_callback("host_media_models")
            if callback is not None:
                try:
                    self._json(200, callback(force))
                except Exception as error:
                    self._error(500, str(error), "host_failed")
            return
        if path == "/api/host/media/jobs":
            self.server.touch()
            self._host_get("host_media_jobs")
            return
        if path == "/api/host/media/job":
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            self.server.touch()
            callback = self._host_callback("host_media_job")
            if callback is not None:
                try:
                    self._json(200, callback({"id": (query.get("id") or query.get("job") or [""])[0]}))
                except onemin_media.MediaError as error:
                    self._json(error.status, {"ok": False, "code": error.code, "error": {"message": str(error), "code": error.code}})
                except Exception as error:
                    self._error(500, str(error), "host_failed")
            return
        if path == "/api/host/media/asset":
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            self.server.touch()
            callback = self._host_callback("host_media_asset")
            if callback is None:
                return
            try:
                status, ctype, body, headers = callback(query)
            except onemin_media.MediaError as error:
                self._error(error.status, str(error), error.code)
                return
            except Exception as error:
                self._error(500, str(error), "asset_failed")
                return
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Content-Type-Options", "nosniff")
            for key, value in (headers or {}).items():
                self.send_header(key, str(value))
            self.end_headers()
            if self.command != "HEAD":
                try:
                    self.wfile.write(body)
                except OSError:
                    pass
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
            "/api/host/tools/save": "host_tools_save",
            "/api/host/tools/test": "host_tools_test",
            "/api/host/tools/reload": "host_tools_reload",
            "/api/host/brightdata/save": "host_brightdata_save",
            "/api/host/brightdata/toggle": "host_brightdata_toggle",
            "/api/host/brightdata/test": "host_brightdata_test",
            "/api/host/onemin/run": "host_onemin_run",
            "/api/host/onemin/stop": "host_onemin_stop",
            "/api/host/onemin/accounts": "host_onemin_accounts",
            "/api/host/onemin/auto": "host_onemin_auto_configure",
            "/api/host/onemin/auto/retry": "host_onemin_auto_retry",
            "/api/host/viktor/run": "host_viktor_run",
            "/api/host/viktor/stop": "host_viktor_stop",
            "/api/host/viktor/accounts": "host_viktor_accounts",
            "/api/host/viktor/auto": "host_viktor_auto_configure",
            "/api/host/viktor/auto/retry": "host_viktor_auto_retry",
            "/api/host/mailfarm/dynv6": "host_mailfarm_dynv6",
            "/api/host/mailfarm/cancel": "host_mailfarm_cancel",
            "/api/host/mailfarm/settings": "host_mailfarm_settings",
            "/api/host/mailfarm/domain": "host_mailfarm_domain",
            "/api/host/mailfarm/verify": "host_mailfarm_verify",
            "/api/host/crawlbase/get": "host_crawlbase_get",
            "/api/host/crawlbase/cancel": "host_crawlbase_cancel",
            "/api/host/bootstrap": "host_bootstrap_start",
            "/api/host/media/quote": "host_media_quote",
            "/api/host/media/create": "host_media_create",
            "/api/host/media/release": "host_media_release",
            "/api/host/setup/start": "host_setup_start",
            "/api/host/setup/stop": "host_setup_stop",
            "/api/host/setup/settings": "host_setup_settings",
            "/api/host/repair": "host_repair",
            "/api/host/first-run": "host_first_run",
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
        except onemin_media.MediaError as error:
            self._json(
                error.status,
                {
                    "ok": False,
                    "code": error.code,
                    "message": str(error),
                    "error": {"message": str(error), "code": error.code},
                },
            )
        except Exception as error:
            self._error(500, str(error), "host_failed")


class Host:
    def __init__(self) -> None:
        self.settings = load_settings()
        self.port = bridge_port(self.settings)
        self.bridge = Bridge(self.port)
        self.onemin_bridge = OneminBridge(onemin_port(self.settings))
        self.viktor_bridge = ViktorBridge(viktor_port(self.settings))
        # MailFarm ships inside freeclaude: the vendored loopback API starts
        # here so the MailFarm page and the Viktor lane never need a separate
        # MailFarm install.
        # Only migrate the user's own legacy onemin credentials (if they have
        # any). No credentials ship inside the app: a fresh install signs up
        # for its own ddnss account through MailFarm.
        self.mailfarm_bundle = mailfarm_bundle.BundledMailfarm(
            DATA_DIR / "mailfarm",
            seed_dirs=[DATA_DIR / "onemin"],
            log=log,
        )
        mailfarm_url = self.mailfarm_bundle.start()
        viktor_lane.MAILFARM_API = mailfarm_url
        self.mailfarm = MailfarmBridge(mailfarm_url)
        self.media = onemin_media.OneminMedia(DATA_DIR, log=log)
        self._lane_stopped: set[str] = set()
        self.browser = Browser(browser_port(self.settings), secrets.token_urlsafe(18))
        self.onemin = onemin_lane.Onemin(
            DATA_DIR,
            lambda: self.settings,
            self.save_settings,
            lambda: node_exe(self.settings),
            log,
            route_exits=lambda: route_exits(self.settings),
            route_summary=lambda: route_summary(self.settings),
            browser_source=lambda: self.onemin_browser_source(),
            mail_provision=self._onemin_mail_provision,
        )
        self.viktor = viktor_lane.Viktor(
            DATA_DIR,
            lambda: self.settings,
            self.save_settings,
            lambda: node_exe(self.settings),
            log,
        )
        self._settings_update_lock = threading.RLock()
        self._chat_handle = None
        self._bootstrap_lock = threading.Lock()
        self._bootstrap_thread: threading.Thread | None = None
        self._bootstrap = {
            "running": False,
            "startedAt": "",
            "finishedAt": "",
            "note": "Startup checks have not run yet.",
        }
        self.crawlbase = crawlbase_lane.CrawlbaseAuto(
            DATA_DIR,
            mode_get=lambda: proxy_route(self.settings)["mode"],
            token_get=lambda: proxy_route(self.settings)["crawlbase"]["token"],
            save_token=self._save_crawlbase_auto_token,
            log_cb=log,
            drop_token=self._drop_crawlbase_auto_token,
        )
        self.onemin_auto = onemin_auto.OneminAuto(
            DATA_DIR,
            lambda: self.settings,
            self._update_onemin_settings,
            self.onemin,
            self.media,
            resolve_pick=self._resolve_chat_pick,
            prefer_cb=self._prefer_onemin_account,
            log_cb=log,
        )
        self.viktor_auto = viktor_auto.ViktorAuto(
            DATA_DIR,
            self.viktor,
            self.viktor_bridge,
            lambda: self.settings,
            log=log,
        )
        if not isinstance(self.settings.get("viktor"), dict):
            self.settings["viktor"] = {}
        if "autoCreate" not in self.settings["viktor"]:
            self.settings["viktor"]["autoCreate"] = True
            self.save_settings(self.settings)
        self.setup = setup_flow.SetupFlow(
            DATA_DIR,
            lambda: self.settings,
            self.save_settings,
            {
                "prepare_route": self._setup_prepare_route,
                "crawlbase_view": self._setup_crawlbase_view,
                "crawlbase_verify": self._setup_crawlbase_verify,
                "crawlbase_start": lambda force=True: self.crawlbase.start(
                    reason="setup", activate=False, force=bool(force)
                ),
                "crawlbase_ensure": self._setup_crawlbase_ensure,
                "plug_crawlbase": self._setup_plug_crawlbase,
                "use_crawlbase_for_all": self._setup_use_crawlbase_for_all,
                "onemin_view": self._setup_onemin_view,
                "onemin_start": self._setup_onemin_start,
                "onemin_refresh": self._setup_onemin_refresh,
                "onemin_auto_view": self._setup_onemin_auto_view,
                "onemin_auto_check": self._setup_onemin_auto_check,
                "lanes_view": self._setup_lanes_view,
                "lanes_ensure": self._setup_lanes_ensure,
                "lanes_refresh": self._setup_lanes_refresh,
                "mailfarm_view": self._setup_mailfarm_view,
                "mailfarm_ensure_dynv6": self._setup_mailfarm_ensure_dynv6,
                "mailfarm_create_domain": self._setup_mailfarm_create_domain,
                "viktor_view": self._setup_viktor_view,
                "viktor_start": self._setup_viktor_start,
            },
            logger=log,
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
                VIKTOR_LANE: self.viktor_bridge.port,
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
                "host_status_report": self.status_report,
                "host_tools_view": self.tools_view,
                "host_tools_save": self.tools_save,
                "host_tools_test": self.tools_test,
                "host_tools_reload": self.tools_reload,
                "host_leaving": self.note_leaving,
                "host_brightdata_view": self.brightdata_view,
                "host_brightdata_save": self.brightdata_save,
                "host_brightdata_toggle": self.brightdata_toggle,
                "host_brightdata_test": self.brightdata_test,
                "host_onemin_view": self.onemin_view,
                "host_onemin_run": self.onemin_run,
                "host_onemin_stop": self.onemin_stop,
                "host_onemin_accounts": self.onemin_accounts_action,
                "host_media_models": self.media_models,
                "host_media_quote": self.media_quote,
                "host_media_create": self.media_create,
                "host_media_jobs": self.media_jobs,
                "host_media_job": self.media_job,
                "host_media_asset": self.media_asset,
                "host_media_release": self.media_release,
                "host_setup_view": self.setup_view,
                "host_setup_start": self.setup_start,
                "host_setup_stop": self.setup_stop,
                "host_setup_settings": self.setup_settings,
                "host_bootstrap_view": self.bootstrap_view,
                "host_bootstrap_start": self.start_bootstrap,
                "host_crawlbase_view": self.crawlbase_view,
                "host_crawlbase_get": self.crawlbase_get,
                "host_crawlbase_cancel": self.crawlbase_cancel,
                "host_onemin_auto_view": self.onemin_auto_view,
                "host_onemin_auto_configure": self.onemin_auto_configure,
                "host_onemin_auto_retry": self.onemin_auto_retry,
                "host_viktor_view": self.viktor_view,
                "host_viktor_run": self.viktor_run,
                "host_viktor_stop": self.viktor_stop,
                "host_viktor_accounts": self.viktor_accounts_action,
                "host_viktor_auto_view": self.viktor_auto_view,
                "host_viktor_auto_configure": self.viktor_auto_configure,
                "host_viktor_auto_retry": self.viktor_auto_retry,
                "host_mailfarm_view": self.mailfarm_view,
                "host_mailfarm_dynv6": self.mailfarm_ensure_dynv6,
                "host_mailfarm_cancel": self.mailfarm_cancel,
                "host_mailfarm_settings": self.mailfarm_save_settings,
                "host_mailfarm_domain": self.mailfarm_create_domain,
                "host_mailfarm_verify": self.mailfarm_verify_domain,
                "host_pick": self.note_chat_pick,
                "host_repair": self.repair_all,
                "host_first_run": self.first_run_update,
                "host_proxy_error": self._note_proxy_error_from_chat,
            },
            idle_exit=False,
            log=log,
        )
        self.handle = handle
        self.url = handle.url
        self._chat_handle = handle
        return handle

    # -- startup bootstrap, Crawlbase route and 1min.ai auto-create --------- #

    def _update_onemin_settings(self, mutator):
        """Thread-safe settings update for the 1min.ai auto-create controller."""
        with self._settings_update_lock:
            settings = copy.deepcopy(self.settings)
            result = mutator(settings)
            self.save_settings(settings)
            return result

    def _save_crawlbase_auto_token(self, token: str, activate: bool = False) -> None:
        """Persist an automatically acquired Crawlbase Smart AI Proxy token."""
        token = str(token or "").strip()
        if not token:
            raise ValueError("Crawlbase returned no Smart AI Proxy token.")
        with self._settings_update_lock:
            settings = copy.deepcopy(self.settings)
            proxy = dict(settings.get("proxy") or {})
            cb = dict(proxy.get("crawlbase") or {})
            cb["host"] = str(cb.get("host") or DEFAULT_CRAWLBASE_HOST).strip()
            cb["port"] = str(cb.get("port") or DEFAULT_CRAWLBASE_PORT).strip()
            cb["token_enc"] = protect_secret(token)
            cb["tokenTail"] = token[-4:]
            cb["tokenSavedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            proxy["crawlbase"] = cb
            if activate:
                proxy["mode"] = "crawlbase"
                free = dict(proxy.get("free") or {})
                free["enabled"] = False
                proxy["free"] = free
            settings["proxy"] = proxy
            self.save_settings(settings)
        log(f"crawlbase: saved Smart AI Proxy token (…{token[-4:]})")

    def _drop_crawlbase_auto_token(self) -> None:
        """Delete the saved Crawlbase token after it stopped working."""
        with self._settings_update_lock:
            settings = copy.deepcopy(self.settings)
            proxy = dict(settings.get("proxy") or {})
            cb = dict(proxy.get("crawlbase") or {})
            for key in ("token_enc", "tokenTail", "tokenSavedAt"):
                cb.pop(key, None)
            proxy["crawlbase"] = cb
            settings["proxy"] = proxy
            self.save_settings(settings)
        log("crawlbase: deleted the non-working saved token; a fresh token is needed")

    def note_crawlbase_error(self, reason: str = "", code: str = "") -> bool:
        """Detect a dead Crawlbase token from a live proxy/route error.

        Only acts when the selected route is Crawlbase and the error looks
        like a proxy rejection.  Deletes the saved token and flips the lane
        view to ``needsToken`` so the UI asks for a new token.
        """
        if not looks_like_crawlbase_error(reason, code):
            return False
        try:
            route = proxy_route(self.settings)
        except Exception:  # noqa: BLE001
            return False
        if route.get("mode") != "crawlbase":
            return False
        self.crawlbase.invalidate_saved_token(reason or "Crawlbase rejected the proxy request.")
        return True

    def _note_proxy_error_from_chat(self, reason: str = "", code: str = "", lane: str = "") -> None:
        try:
            self.note_crawlbase_error(reason, code)
        except Exception as error:  # noqa: BLE001 - never break a chat stream
            log(f"crawlbase: error check failed: {error}")

    def _resolve_chat_pick(self, body: dict | None) -> dict | None:
        """Resolve a picker body with the chat server's own picker rules."""
        handle = self._chat_handle
        server = getattr(handle, "server", None)
        if server is None or not isinstance(body, dict):
            return None
        try:
            return chat_server.resolve_pick(server.state(), body)
        except Exception:
            return None

    def _prefer_onemin_account(self, email: str) -> None:
        """Point the 1min.ai bridge at a freshly verified account first."""
        email = str(email or "").strip().lower()
        if not email or not self.onemin_bridge.health():
            return
        request = urllib.request.Request(
            self.onemin_bridge.base_url + "/__bridge/prefer",
            data=json.dumps({"email": email}).encode("utf-8"),
            headers={"Content-Type": "application/json", "Accept": "application/json"},
            method="POST",
        )
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(request, timeout=5) as response:
                response.read(200)
            log(f"onemin-auto: bridge now uses {email} first")
        except Exception as error:  # noqa: BLE001 - bridge rotation still works
            log(f"onemin-auto: could not prefer {email} in bridge: {error}")

    def note_chat_pick(
        self,
        pick: dict | None,
        messages: list[dict] | None = None,
        source: str = "chat",
    ) -> None:
        """Remember the model chosen for the next chat turn, for cost checks."""
        if not isinstance(pick, dict):
            return
        data = dict(pick)
        if source == "picker" and not data.get("name"):
            resolved = self._resolve_chat_pick(data)
            if isinstance(resolved, dict):
                data.update({k: v for k, v in resolved.items() if v not in (None, "")})
        if isinstance(messages, list):
            prompt = ""
            for row in messages[-4:]:
                if isinstance(row, dict) and row.get("role") == "user":
                    prompt = str(row.get("content") or "")
            data["promptTokens"] = max(1, (len(prompt) + 3) // 4) if prompt else 0
        self.onemin_auto.note_pick(data, source=source)

    def crawlbase_view(self) -> dict:
        view = self.crawlbase.view()
        return {"ok": True, "crawlbase": view, "message": view.get("note") or ""}

    def crawlbase_get(self, payload: dict | None = None) -> dict:
        payload = payload or {}
        result = self.crawlbase.start(
            reason=str(payload.get("reason") or "manual"),
            activate=bool(payload.get("activate")),
            force=bool(payload.get("force")),
        )
        message = result.get("note") or "Crawlbase token automation finished."
        return {"ok": True, **result, "crawlbase": result, "message": message}

    def crawlbase_cancel(self, payload: dict | None = None) -> dict:
        result = self.crawlbase.stop()
        return {"ok": True, "crawlbase": result, "message": result.get("note") or "Crawlbase token automation stopped."}

    def onemin_auto_view(self) -> dict:
        return {"ok": True, "auto": self.onemin_auto.view()}

    def onemin_auto_configure(self, payload: dict | None = None) -> dict:
        result = self.onemin_auto.configure(payload or {})
        view = result["view"]
        if result["cfg"]["enabled"]:
            message = "Auto-create is on: a new 1min.ai account will be added when the chosen model costs more than your credits."
        else:
            message = "Auto-create is off: no new 1min.ai accounts will be created automatically."
        return {"ok": True, "auto": view, "message": message}

    def onemin_auto_retry(self, payload: dict | None = None) -> dict:
        self.onemin_auto.kick(0.0)
        view = self.onemin_auto.view()
        return {"ok": True, "auto": view, "message": "Re-checking the chosen model against your 1min.ai credits."}

    def bootstrap_view(self) -> dict:
        cb = self.crawlbase.view()
        om = self.onemin_auto.view().get("startup") or {}
        with self._bootstrap_lock:
            phase = dict(self._bootstrap)
        return {
            "ok": True,
            "bootstrap": {
                **phase,
                "crawlbase": {
                    "status": cb.get("status"),
                    "running": cb.get("running"),
                    "note": cb.get("note"),
                    "hasToken": cb.get("hasToken"),
                    "tokenTail": cb.get("tokenTail"),
                    "routeMode": cb.get("routeMode"),
                    "cooldownSeconds": cb.get("cooldownSeconds"),
                    "lastError": cb.get("lastError"),
                    "verifiedAt": cb.get("lastVerifiedAt"),
                },
                "onemin": om,
            },
        }

    def start_bootstrap(self, payload: dict | None = None) -> dict:
        """Kick the startup checks without blocking the UI or the chat server."""
        payload = payload or {}
        force = bool(payload.get("force"))
        with self._bootstrap_lock:
            if self._bootstrap["running"]:
                return self.bootstrap_view()
            self._bootstrap = {
                "running": True,
                "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "finishedAt": "",
                "note": "Checking the proxy route and 1min.ai accounts in the background…",
            }
        # Queue the 1min.ai validation/bootstrap right away: its controller has
        # its own loop and never blocks this thread.
        self.onemin_auto.startup_check()

        def work() -> None:
            try:
                if proxy_route(self.settings)["mode"] == "crawlbase":
                    self.crawlbase.ensure("startup")
                cb = self.crawlbase.view()
                with self._bootstrap_lock:
                    self._bootstrap["running"] = False
                    self._bootstrap["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                    self._bootstrap["note"] = (
                        "Startup check finished: Crawlbase "
                        + str(cb.get("note") or cb.get("status") or "checked")
                        + (
                            " (still working in the background)"
                            if cb.get("running")
                            else ""
                        )
                        + " · 1min.ai saved keys are validated in the background."
                    )
            except Exception as error:  # noqa: BLE001
                log(f"bootstrap: {error}")
                with self._bootstrap_lock:
                    self._bootstrap["running"] = False
                    self._bootstrap["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                    self._bootstrap["note"] = f"Startup check hit an error: {error}"

        threading.Thread(target=work, name="startup-bootstrap", daemon=True).start()
        return self.bootstrap_view()

    # -- callbacks --------------------------------------------------------- #

    def start_lane(self, lane: str = LANE) -> bool:
        self._lane_stopped.discard(lane)
        if lane == ONEMIN_LANE:
            return self.onemin_bridge.start(self.settings)
        if lane == VIKTOR_LANE:
            return self.viktor_bridge.start(self.settings)
        if lane != LANE:
            return False
        return self.bridge.start(self.settings)

    def start_lane_view(self, payload: dict | None = None) -> dict:
        lane = str((payload or {}).get("lane") or LANE).strip().lower()
        started = self.start_lane(lane)
        view = self.control_view()
        view["started"] = bool(started)
        return view

    def stop_lane(self, payload: dict | None = None) -> dict:
        lane = str((payload or {}).get("lane") or LANE).strip().lower()
        self._lane_stopped.add(lane)
        if lane == ONEMIN_LANE:
            self.onemin_bridge.stop()
        elif lane == VIKTOR_LANE:
            self.viktor_bridge.stop()
        else:
            self.bridge.stop()
        return self.control_view()

    def restart_lane(self, payload: dict | None = None) -> dict:
        lane = str((payload or {}).get("lane") or LANE).strip().lower()
        self._lane_stopped.discard(lane)
        if lane == ONEMIN_LANE:
            started = self.onemin_bridge.restart(self.settings, wait=False)
        elif lane == VIKTOR_LANE:
            started = self.viktor_bridge.restart(self.settings, wait=False)
        else:
            started = self.bridge.restart(self.settings, wait=False)
        view = self.control_view()
        view["started"] = bool(started)
        return view

    def lane_states(self, om_probe: dict | None = None, vk_probe: dict | None = None) -> dict:
        om_health = (self.onemin_bridge.health() if om_probe is None else om_probe) or {}
        om_rows = onemin_accounts()
        om_healthy = int(om_health.get("healthy") or 0)
        if om_health:
            om_state = "up" if om_healthy > 0 else "degraded"
        else:
            om_state = self.onemin_bridge.state
            if om_state not in ("starting", "stopping", "failed", "degraded"):
                om_state = "down"
        vk_health = (self.viktor_bridge.health() if vk_probe is None else vk_probe) or {}
        vk_rows = self.viktor.accounts(50)
        vk_healthy = int(vk_health.get("healthy") or 0)
        if vk_health:
            vk_state = "up" if vk_healthy > 0 else "degraded"
        else:
            vk_state = self.viktor_bridge.state
            if vk_state not in ("starting", "stopping", "failed", "degraded"):
                vk_state = "down"
        return {
            ONEMIN_LANE: {
                "state": om_state,
                "note": self.onemin_bridge.state_note,
                "lastError": self.onemin_bridge.last_error,
                "since": self.onemin_bridge.state_since,
                "accounts": len(om_rows),
                "healthy": om_healthy,
                "keys": int(om_health.get("keys") or len(om_rows)),
            },
            VIKTOR_LANE: {
                "state": vk_state,
                "note": self.viktor_bridge.state_note,
                "lastError": self.viktor_bridge.last_error,
                "since": self.viktor_bridge.state_since,
                "accounts": len(vk_rows),
                "healthy": vk_healthy,
                "keys": int(vk_health.get("keys") or vk_healthy),
            },
        }

    def brightdata_view(self) -> dict:
        cfg = brightdata_config(self.settings)
        view = cfg["view"]
        return {
            "ok": True,
            "brightdata": {
                **view,
                "routeMode": proxy_route(self.settings)["mode"],
                "defaults": {
                    "user": "",
                    "host": DEFAULT_BRIGHTDATA_HOST,
                },
            },
        }

    def onemin_browser_source(self, load_pool: bool = True) -> dict:
        """How the 1min.ai lane gets its Chromium and exit IP.

        Bright Data's switch (default off) keeps its remote Scraping Browser.
        Otherwise the lane launches a local Playwright Chromium and routes it
        through the shared Proxy tab: Direct, the free proxy list, Crawlbase
        or a Custom exit. A missing/empty route raises, so a run never
        silently falls back to this PC's IP.
        """
        cfg = brightdata_config(self.settings)
        if cfg.get("use_for_onemin"):
            url = brightdata_cdp_url(self.settings, fresh_session=True)
            if not url:
                raise RuntimeError(
                    "Bright Data is switched on for 1min.ai, but its CDP endpoint "
                    "is not configured. Fill in the Bright Data tab or switch it "
                    "back to the Proxy tab.")
            return {
                "kind": "brightdata",
                "cdp": url,
                "label": "Bright Data CDP",
                "routeMode": "brightdata",
                "exits": 1,
                "note": "Bright Data Scraping Browser CDP, fresh session per run",
            }
        route = proxy_route(self.settings)
        mode = str(route["mode"] or "direct")
        if mode == "pool":
            if not load_pool:
                return {
                    "kind": "local",
                    "routeMode": "pool",
                    "label": "Proxy list",
                    "proxy": None,
                    "exits": 0,
                    "note": "Local Chromium via the free proxy list (downloaded when a run starts)",
                }
            pool, note = free_proxies.load(self.settings)
            if not pool:
                raise RuntimeError(
                    "The free proxy list is empty"
                    + (f" ({note})" if note else "")
                    + ". Pick another route on the Proxy tab."
                )
            entry = secrets.choice(pool)
            server = entry if "://" in entry else f"http://{entry}"
            return {
                "kind": "local",
                "routeMode": "pool",
                "label": "Proxy list",
                "proxy": {"server": server},
                "exits": len(pool),
                "note": f"Local Chromium via the free proxy list ({len(pool)} exits)",
            }
        if mode in ("crawlbase", "custom"):
            cap = route["capriole"]
            label = "Crawlbase" if mode == "crawlbase" else "Custom"
            if not (cap["host"] and cap["port"] and cap["username"]):
                raise RuntimeError(
                    f"The {label} route is missing its credentials or endpoint. "
                    "Save it on the Proxy tab first."
                )
            if mode == "custom" and not cap["password"]:
                raise RuntimeError(
                    "The Custom proxy route has no saved password. Save it on the "
                    "Proxy tab first."
                )
            scheme = "https" if cap.get("tls") and mode == "custom" else "http"
            proxy = {
                "server": f"{scheme}://{cap['host']}:{cap['port']}",
                "username": cap["username"],
                "password": cap["password"] or "",
            }
            return {
                "kind": "local",
                "routeMode": mode,
                "label": label,
                "proxy": proxy,
                "exits": 1,
                "note": f"Local Chromium via the {label} route",
            }
        return {
            "kind": "local",
            "routeMode": "direct",
            "label": "Direct (this PC)",
            "proxy": None,
            "exits": 1,
            "note": "Local Chromium directly from this PC",
        }

    def _onemin_mail_provision(self, progress=None, stop=None) -> dict:
        """Mint a fresh readable address for the 1min.ai lane via MailFarm.

        A brand-new user has no ddnss account, Forward Email session or
        domain yet, so MailFarm creates (or reuses) its own ddnss account and
        live ``*.ddnss.eu`` host first. Returns ``{address, inbox, zone}`` for
        the inboxes.com throwaway inbox behind that address.
        """
        deadline = time.time() + 1200.0

        def say(message: str) -> None:
            if callable(progress):
                try:
                    progress(str(message))
                except Exception:  # noqa: BLE001 - progress is best effort
                    pass

        def stopped() -> bool:
            return bool(stop is not None and stop.is_set())

        def remaining() -> float:
            if stopped():
                raise RuntimeError("Stopped.")
            left = deadline - time.time()
            if left <= 0:
                raise RuntimeError(
                    "MailFarm took too long to prepare a live domain. Check the "
                    "MailFarm tab for the domain-account error."
                )
            return left

        def job_running(view: dict) -> bool:
            job = view.get("job") if isinstance(view.get("job"), dict) else {}
            return str(job.get("status") or "") in ("queued", "running")

        # 1. MailFarm API online.
        say("Waiting for MailFarm's local API...")
        while True:
            view = self.mailfarm.view(force_check=False)
            if view.get("online"):
                break
            remaining()
            time.sleep(2.0)

        # 2. A linked MailFarm domain account (ddnss; MailFarm signs up for
        #    a new account automatically on a fresh install).
        dyn = view.get("dynv6") if isinstance(view.get("dynv6"), dict) else {}
        dyn_saved = bool(
            dyn.get("tokenValid") is None
            and dyn.get("hasToken")
            and dyn.get("hasAccount")
            and not dyn.get("pending")
        )
        if not ((dyn.get("tokenValid") is True or dyn_saved) and dyn.get("hasAccount")):
            say("Creating or refreshing the MailFarm domain account...")
            try:
                self.mailfarm.ensure_dynv6()
            except Exception as error:  # noqa: BLE001 - an existing job is fine
                if "already" not in str(error).lower() and "running" not in str(error).lower():
                    raise
            while True:
                remaining()
                view = self.mailfarm.view(force_check=False)
                job = view.get("job") if isinstance(view.get("job"), dict) else {}
                if job_running(view):
                    say("MailFarm: " + str(job.get("message") or job.get("progress") or "working on domain account..."))
                    time.sleep(2.0)
                    continue
                if str(job.get("status") or "") == "failed":
                    raise RuntimeError(
                        "MailFarm could not create the domain account: "
                        + str(job.get("error") or job.get("message") or "unknown error")
                    )
                dyn = view.get("dynv6") if isinstance(view.get("dynv6"), dict) else {}
                saved = bool(
                    dyn.get("tokenValid") is None
                    and dyn.get("hasToken")
                    and dyn.get("hasAccount")
                    and not dyn.get("pending")
                )
                if (dyn.get("tokenValid") is True or saved) and dyn.get("hasAccount"):
                    break
                time.sleep(2.0)

        # 3. A live readable MailFarm domain (random ddnss root; DNS + MX + TXT).
        ddnss_suffixes = (
            "ddnss.eu", "ddnss.de", "ddnss.org", "ddnss.at", "ddnss.nl",
            "ddnss.be", "ddnss.fr", "ddnss.pl", "ddnss.dk", "ddnss.lu",
            "ddnss.li", "myddnss.de", "ddnss24.de", "dyndns1.de",
            "home-webserver.de", "myhome-server.de", "dyn-ip24.de",
            "dynip24.eu", "dyn-ip24.eu", "ddnss-production.de", "dyn.ddnss.de",
            "dyndns.ddnss.de", "dyn.home-webserver.de",
        )

        def is_ddnss_domain(zone: str) -> bool:
            name = str(zone or "").strip().lower()
            return any(name.endswith("." + suffix) for suffix in ddnss_suffixes)

        def live_domains(current: dict) -> list[str]:
            return [
                str(row.get("domain") or "")
                for row in (current.get("domains") or [])
                if isinstance(row, dict)
                and row.get("verdict") == "live"
                and is_ddnss_domain(str(row.get("domain") or ""))
                and str(row.get("domain") or "")
                and (row.get("kind") in (None, "", "inboxes"))
            ]

        def resumable_domains(current: dict) -> list[str]:
            rows = [
                row for row in (current.get("domains") or [])
                if isinstance(row, dict)
                and str(row.get("verdict") or "") in ("pending", "error")
                and is_ddnss_domain(str(row.get("domain") or ""))
                and str(row.get("domain") or "")
                and str(row.get("inbox") or "")
                and (row.get("kind") in (None, "", "inboxes"))
            ]
            rows.sort(key=lambda row: str(row.get("createdAt") or ""), reverse=True)
            return [str(row.get("domain") or "") for row in rows]

        if not live_domains(view):
            resumable = resumable_domains(view)
            if resumable:
                zone = resumable[0]
                say(f"Retrying existing MailFarm domain {zone} (DNS may still be propagating)...")
                body = {"domain": zone}
            else:
                say("Creating a live MailFarm random *.ddnss.* domain for 1min.ai signup mail...")
                body = {"root": "random", "provider": "ddnss"}
            posted = False
            while True:
                remaining()
                if not posted:
                    view = self.mailfarm.view(force_check=False)
                    if live_domains(view):
                        break
                    job = view.get("job") if isinstance(view.get("job"), dict) else {}
                    if job_running(view):
                        say("MailFarm: " + str(job.get("message") or job.get("progress") or "working on MailFarm..."))
                        time.sleep(2.0)
                        continue
                    # A previous failed job is fine here: retry its pending zone
                    # instead of raising before the retry has been posted.
                    # Another job may have just left a pending zone; reuse it.
                    waiting = resumable_domains(view)
                    if waiting and body.get("domain") != waiting[0]:
                        zone = waiting[0]
                        say(f"Retrying existing MailFarm domain {zone} (DNS may still be propagating)...")
                        body = {"domain": zone}
                    try:
                        self.mailfarm.post("/api/v1/domains", body)
                        posted = True
                    except Exception as error:  # noqa: BLE001 - an existing job is fine
                        lower = str(error).lower()
                        if "already" not in lower and "running" not in lower:
                            raise
                        time.sleep(1.0)
                    continue
                view = self.mailfarm.view(force_check=False)
                job = view.get("job") if isinstance(view.get("job"), dict) else {}
                if job_running(view):
                    say("MailFarm: " + str(job.get("message") or job.get("progress") or "provisioning domain..."))
                    time.sleep(2.0)
                    continue
                if str(job.get("status") or "") == "failed":
                    raise RuntimeError(
                        "MailFarm could not prepare a live domain: "
                        + str(job.get("error") or job.get("message") or "unknown error")
                        + " (the domain is kept in MailFarm; retrying reuses it)"
                    )
                if live_domains(view):
                    break
                if (str(job.get("kind") or "") == "domain"
                        and str(job.get("status") or "") in ("done", "cancelled")):
                    raise RuntimeError(
                        "MailFarm's domain job finished without a live domain; "
                        "retry on the MailFarm tab or press Start again."
                    )
                # Our job vanished/finished without a live domain; try again.
                posted = False
                time.sleep(1.0)

        # 4. A fresh address on a live domain, backed by its own inboxes.com inbox.
        say("Minting a fresh MailFarm address...")
        zones = live_domains(view)
        last_error = ""
        for zone in zones or [""]:
            try:
                created = self.mailfarm.post(
                    "/api/v1/addresses",
                    {"domain": zone} if zone else {},
                )
            except Exception as error:  # noqa: BLE001 - try the next live domain
                last_error = str(error)
                continue
            address = str(created.get("address") or "").strip().lower()
            inbox = str(created.get("inbox") or "").strip()
            zone_out = str(created.get("zone") or zone).strip()
            if address and inbox:
                return {"address": address, "inbox": inbox, "zone": zone_out}
            last_error = "MailFarm returned no address/inbox"
        raise RuntimeError(f"MailFarm could not mint an address: {last_error or 'no live domain'}")

    def onemin_browser_summary(self) -> dict:
        """Cheap, non-raising version of onemin_browser_source for the UI."""
        try:
            return self.onemin_browser_source(load_pool=False)
        except Exception as error:  # noqa: BLE001 - show the problem, don't crash the panel
            return {
                "kind": "none",
                "routeMode": str(proxy_route(self.settings)["mode"]),
                "label": "Not configured",
                "exits": 0,
                "note": str(error),
            }

    def brightdata_save(self, payload: dict | None = None) -> dict:
        payload = payload or {}
        cfg = brightdata_config(self.settings)
        stored = brightdata_stored(self.settings)
        user = str(payload.get("user", cfg["user"]) or "").strip()
        host = str(payload.get("host", cfg["host"]) or "").strip()
        host = re.sub(r"^wss?://", "", host).rstrip("/")
        country = re.sub(
            r"[^a-zA-Z]", "",
            str(payload.get("country", cfg["country"]) or ""),
        )[:2].lower()
        password = str(payload.get("password") or "").strip() or cfg["password"]
        rotate = bool(payload.get("rotate", cfg["rotate"]))
        if not user or not host:
            raise ValueError("Bright Data needs a zone username and a CDP host.")
        settings = dict(self.settings)
        settings["brightdata"] = {
            "user": user,
            "password_enc": protect_secret(password),
            "host": host,
            "country": country,
            "rotate": rotate,
            "useForOnemin": bool(payload.get("useForOnemin", cfg.get("use_for_onemin", False))),
            "lastTest": stored.get("lastTest"),
        }
        self.save_settings(settings)
        return {**self.brightdata_view(),
                "message": "Bright Data settings saved."}

    def brightdata_toggle(self, payload: dict | None = None) -> dict:
        """Flip the 1min.ai switch: Bright Data CDP on, or the Proxy tab route."""
        payload = payload or {}
        on = bool(payload.get("useForOnemin", False))
        settings = dict(self.settings)
        stored = brightdata_stored(self.settings)
        stored["useForOnemin"] = on
        settings["brightdata"] = stored
        self.save_settings(settings)
        route = proxy_route(self.settings)
        label = self._setup_route_label(str(route["mode"]))
        message = (
            "Bright Data is now used for 1min.ai signups, logins and key "
            "refreshes. Viktor uses MailFarm and does not touch Bright Data."
            if on
            else f"1min.ai now uses the default Proxy tab route ({label}) "
            "with a local Chromium."
        )
        return {**self.brightdata_view(), "message": message}

    def brightdata_test(self, payload: dict | None = None) -> dict:
        url = brightdata_cdp_url(self.settings, fresh_session=True)
        if not url:
            return {"ok": False, "lastTest": {
                "ok": False, "error": "Bright Data CDP endpoint is not configured."}}
        started = time.time()
        result: dict
        try:
            from playwright.sync_api import sync_playwright
            with sync_playwright() as pw:
                browser = pw.chromium.connect_over_cdp(url, timeout=60000)
                try:
                    ctx = browser.contexts[0] if browser.contexts else browser.new_context()
                    page = ctx.new_page()
                    try:
                        page.goto("https://api.ipify.org?format=json",
                                  wait_until="domcontentloaded", timeout=30000)
                        body = page.inner_text("body")
                        try:
                            ip = str(json.loads(body).get("ip") or "").strip()
                        except ValueError:
                            ip = body.strip()[:80]
                    finally:
                        page.close()
                finally:
                    browser.close()
            result = {"ok": True, "ip": ip,
                      "ms": int((time.time() - started) * 1000),
                      "at": time.time()}
        except Exception as error:  # noqa: BLE001
            result = {"ok": False, "error": str(error)[:300],
                      "ms": int((time.time() - started) * 1000),
                      "at": time.time()}
        settings = dict(self.settings)
        stored = brightdata_stored(self.settings)
        stored["lastTest"] = result
        settings["brightdata"] = stored
        self.save_settings(settings)
        view = self.brightdata_view()
        return {**view, "lastTest": result,
                "message": ("Bright Data CDP works: exit IP " + str(result.get("ip"))
                            if result.get("ok") else
                            "Bright Data CDP test failed: " + str(result.get("error")))}

    def onemin_view(self) -> dict:
        view = self.onemin.view(self.onemin_browser_summary())
        health = self.onemin_bridge.health()
        info = view.get("onemin") if isinstance(view.get("onemin"), dict) else {}
        account_rows = self.onemin.accounts(50)
        info.update(
            {
                "apiKeyCount": sum(1 for row in account_rows if row.get("hasApiKey")),
                "lane": {
                    "id": ONEMIN_LANE,
                    "label": ONEMIN_LABEL,
                    "port": self.onemin_bridge.port,
                    "up": bool(health),
                    "state": "up" if health else self.onemin_bridge.state,
                    "note": self.onemin_bridge.state_note,
                    "lastError": self.onemin_bridge.last_error,
                    "healthy": int((health or {}).get("healthy") or 0),
                    "keys": int((health or {}).get("keys") or 0),
                    "accounts": [
                        {
                            key: row.get(key)
                            for key in (
                                "email", "status", "hasKey", "apiKeyTail", "error",
                                "errorLevel", "cooldownSeconds", "requests", "failures",
                            )
                        }
                        for row in ((health or {}).get("accountRows") or [])
                    ],
                },
                "bridgeLog": self.onemin_bridge.log_text(80),
            }
        )
        view["onemin"] = info
        return view

    def onemin_run(self, payload: dict | None = None) -> dict:
        return self.onemin.start(payload)

    def onemin_stop(self, payload: dict | None = None) -> dict:
        return self.onemin.stop(payload)

    def onemin_accounts_action(self, payload: dict | None = None) -> dict:
        payload = payload or {}
        action = str(payload.get("action") or "").strip().lower()
        if action in ("delete", "delete-account"):
            email = str(payload.get("email") or "")
            removed = self.onemin.delete_account(email)
            message = (
                f"Deleted {removed[0]} from this app."
                if removed
                else "That 1min.ai account was not saved in this app."
            )
            return {**self.onemin_view(), "message": message}
        if action in ("refresh-keys", "refresh-keys", "mint-keys", "ensure-keys", "keys"):
            result = self.onemin.refresh_keys(payload)
            health = self.onemin_bridge.health() or {}
            if result.get("changed") or (health.get("keys") or 0) > 0:
                if self.onemin_bridge.proc is None or not self.onemin_bridge.proc.poll() is None:
                    self.onemin_bridge.start(self.settings)
            merged = {**self.onemin_view(), **result}
            merged["onemin"] = self.onemin_view().get("onemin", {})
            merged["message"] = result.get("message") or (
                f"{result.get('changed', 0)} 1min.ai API key(s) created."
                if result.get("changed")
                else "All saved 1min.ai accounts already have an API key."
            )
            return merged
        raise ValueError(f"Unknown 1min.ai accounts action: {action or '(none)'}")

    # -- MailFarm relay / dynv6 key ------------------------------------------ #

    def mailfarm_view(self) -> dict:
        return {"ok": True, "mailfarm": self.mailfarm.view()}

    def mailfarm_ensure_dynv6(self, payload: dict | None = None) -> dict:
        return {"ok": True, "mailfarm": self.mailfarm.ensure_dynv6()}

    def mailfarm_cancel(self, payload: dict | None = None) -> dict:
        return {"ok": True, "mailfarm": self.mailfarm.cancel()}

    def mailfarm_save_settings(self, payload: dict | None = None) -> dict:
        return {"ok": True, "mailfarm": self.mailfarm.save_settings(payload or {})}

    def mailfarm_create_domain(self, payload: dict | None = None) -> dict:
        return {"ok": True, "mailfarm": self.mailfarm.create_domain(payload or {})}

    def mailfarm_verify_domain(self, payload: dict | None = None) -> dict:
        return {"ok": True, "mailfarm": self.mailfarm.verify_domain(payload or {})}

    # -- Viktor --------------------------------------------------------------- #

    def viktor_view(self, probe: dict | None = None) -> dict:
        view = self.viktor.view()
        health = probe if probe is not None else self.viktor_bridge.health()
        info = view.get("viktor") if isinstance(view.get("viktor"), dict) else {}
        info.update(
            {
                "lane": {
                    "id": VIKTOR_LANE,
                    "label": VIKTOR_LABEL,
                    "port": self.viktor_bridge.port,
                    "up": bool(health),
                    "state": "up" if health else self.viktor_bridge.state,
                    "note": self.viktor_bridge.state_note,
                    "lastError": self.viktor_bridge.last_error,
                    "healthy": int((health or {}).get("healthy") or 0),
                    "keys": int((health or {}).get("keys") or 0),
                    "accounts": list((health or {}).get("accounts") or []),
                    "lowFunds": int((health or {}).get("lowFunds") or 0),
                    "funded": int((health or {}).get("funded") or (health or {}).get("healthy") or 0),
                },
                "auto": self.viktor_auto.view(health or {}),
                "bridgeLog": self.viktor_bridge.log_text(80),
                "node": node_exe(self.settings),
            }
        )
        view["viktor"] = info
        return view

    def viktor_run(self, payload: dict | None = None) -> dict:
        return self.viktor.start(payload or {})

    def viktor_stop(self, payload: dict | None = None) -> dict:
        return self.viktor.stop(payload or {})

    def _update_viktor_settings(self, mutator):
        with self._settings_update_lock:
            settings = copy.deepcopy(self.settings)
            result = mutator(settings)
            self.save_settings(settings)
            return result

    def viktor_auto_view(self) -> dict:
        probe = self.viktor_bridge.health()
        view = self.viktor_auto.view(health=probe or {})
        view["healthy"] = int((probe or {}).get("healthy") or 0)
        view["lowFunds"] = int((probe or {}).get("lowFunds") or 0)
        return {"ok": True, "auto": view}

    def viktor_auto_configure(self, payload: dict | None = None) -> dict:
        payload = payload or {}
        if "enabled" not in payload:
            raise ValueError("Send enabled: true or false to change Viktor auto-create.")
        enabled = bool(payload.get("enabled"))

        def mutate(settings: dict) -> None:
            block = settings.get("viktor")
            block = dict(block) if isinstance(block, dict) else {}
            block["autoCreate"] = enabled
            settings["viktor"] = block

        self._update_viktor_settings(mutate)
        view = self.viktor_auto.view()
        return {
            "ok": True,
            "auto": view,
            "message": (
                "Auto-create is on: a new Viktor account is created automatically when saved logins run out of funds."
                if enabled
                else "Auto-create is off: Viktor will not create replacement accounts automatically."
            ),
        }

    def viktor_auto_retry(self, payload: dict | None = None) -> dict:
        if not self.viktor_auto.view().get("enabled"):
            raise ValueError("Turn Viktor auto-create on first.")
        started = self.viktor_auto.start_create("manual retry")
        view = self.viktor_auto.view()
        return {
            "ok": True,
            "auto": view,
            "started": started,
            "message": (
                "Creating a new Viktor account with MailFarm + Edge."
                if started
                else "A Viktor signup is already running or cooling down."
            ),
        }

    def viktor_accounts_action(self, payload: dict | None = None) -> dict:
        payload = payload or {}
        action = str(payload.get("action") or "").strip().lower()
        if action in ("delete", "delete-account"):
            email = str(payload.get("email") or "")
            removed = self.viktor.delete_account(email)
            message = (
                f"Deleted {removed[0]} from this app."
                if removed
                else "That Viktor account was not saved in this app."
            )
            return {**self.viktor_view(), "message": message}
        if action in ("delete-dead", "delete_dead", "purge"):
            removed = self.viktor.delete_dead()
            message = (
                f"Deleted {len(removed)} dead Viktor account{'s' if len(removed) != 1 else ''}."
                if removed
                else "No dead Viktor accounts to delete."
            )
            return {**self.viktor_view(), "removed": removed, "message": message}
        if action in ("refresh-keys", "refresh", "check", "keys"):
            result = self.viktor.refresh_keys(payload)
            health = self.viktor_bridge.health() or {}
            if (result.get("checked") or 0) > 0 or (health.get("keys") or 0) > 0:
                if self.viktor_bridge.proc is None or self.viktor_bridge.proc.poll() is not None:
                    self.viktor_bridge.start(self.settings)
            merged = {**self.viktor_view(), **result}
            merged["viktor"] = self.viktor_view().get("viktor", {})
            return merged
        raise ValueError(f"Unknown Viktor accounts action: {action or '(none)'}")

    # -- 1min.ai media (Create tab) --------------------------------------- #

    @staticmethod
    def _create_only_payload(payload: dict | None) -> dict:
        """Reject anything that tries to route a Create request through Viktor."""
        body = dict(payload or {})
        for key in ("lane", "laneId", "lane_id", "provider", "engine"):
            value = str(body.get(key) or "").strip().lower()
            if value and value not in ("onemin", "1min", "1min.ai", "onemin.ai"):
                raise onemin_media.MediaError(
                    "The Create tab only uses 1min.ai models. Viktor is chat-only.",
                    400,
                    "create_only_onemin",
                )
        model = str(body.get("model") or "").strip().lower()
        if model and (
            model in ("viktor", "gptree")
            or model.startswith("viktor:")
            or model.startswith("viktor/")
            or model.startswith("gptree:")
        ):
            raise onemin_media.MediaError(
                "Viktor is chat-only and cannot be used in the Create tab. Pick a 1min.ai model.",
                400,
                "create_only_onemin",
            )
        for key in ("lane", "laneId", "lane_id", "provider", "engine"):
            body.pop(key, None)
        return body

    def media_models(self, force: bool = False) -> dict:
        try:
            view = self.media.models_view(force=bool(force))
            view["lane"] = {"id": "onemin", "label": "1min.ai"}
            view["chatOnly"] = ["viktor"]
            return view
        except Exception as error:  # noqa: BLE001
            return {"ok": False, "models": [], "error": str(error)}

    def media_quote(self, payload: dict | None = None) -> dict:
        body = self._create_only_payload(payload)
        result = self.media.quote(body)
        try:
            row = result.get("model") or {}
            quote = result.get("quote") or {}
            self.onemin_auto.note_pick(
                {
                    "lane": "onemin",
                    "id": str(row.get("id") or body.get("model") or ""),
                    "name": str(row.get("name") or row.get("id") or body.get("model") or ""),
                    "credits": quote.get("amount"),
                    "affordable": quote.get("affordable"),
                },
                source="create",
            )
        except Exception:  # noqa: BLE001 - pricing telemetry is best effort
            pass
        return result

    def media_create(self, payload: dict | None = None) -> dict:
        body = self._create_only_payload(payload)
        job = self.media.create(body)
        return {
            "ok": True,
            "job": job,
            "balance": self.media.balance(),
        }

    def media_jobs(self) -> dict:
        return self.media.jobs_view(refresh=True)

    def media_job(self, payload: dict | None = None) -> dict:
        job_id = str((payload or {}).get("id") or (payload or {}).get("job") or "").strip()
        if not job_id:
            raise ValueError("Missing media job id.")
        return self.media.job_view(job_id)

    def media_release(self, payload: dict | None = None) -> dict:
        return {"ok": True}

    def media_asset(self, query: dict) -> tuple[int, str, bytes, dict]:
        job_id = str((query.get("job") or [""])[0] or "").strip()
        try:
            index = int((query.get("i") or ["0"])[0])
        except (TypeError, ValueError):
            index = 0
        data, ctype, filename, extra = self.media.asset(job_id, max(0, index))
        headers = {
            "Cache-Control": "private, max-age=3600",
            "Content-Disposition": f'inline; filename="{filename}"',
            **extra,
        }
        return 200, ctype, data, headers

    # -- guided setup callbacks --------------------------------------------- #

    @staticmethod
    def _setup_route_label(mode: str) -> str:
        return {
            "direct": "Direct (this PC)",
            "pool": "Free proxy list",
            "crawlbase": "Crawlbase",
            "custom": "Custom exit",
        }.get(mode, mode or "Direct (this PC)")

    def _setup_prepare_route(self) -> dict:
        """Make the optional Proxy tab safe for setup and describe it.

        A fresh install starts on Direct, which always works and is what the
        UI recommends (use your own VPN on Direct when an exit change is
        wanted). When a saved Crawlbase or custom route is missing credentials
        or fails its test, setup silently falls back to Direct instead of
        blocking. Viktor is never affected: its lane always connects directly.
        """
        direct_note = (
            "Proxy tab is on Direct. Viktor always connects directly and never "
            "uses a proxy. Keep Direct and turn on your own VPN in Windows if "
            "chat or 1min.ai is refused or rate-limited by this PC's IP."
        )
        route = proxy_route(self.settings)
        mode = str(route.get("mode") or "direct").strip().lower()
        if mode == "direct":
            return {"mode": "direct", "changed": False, "note": direct_note}
        if mode == "pool":
            return {
                "mode": "pool",
                "changed": False,
                "note": (
                    "Proxy tab is on the free Proxy list for 1min.ai/chat; it is "
                    "used per run and may be unreliable. Viktor never uses a "
                    "proxy. Switch to Direct and use your own VPN if signups fail."
                ),
            }
        reason = ""
        label = "Crawlbase" if mode == "crawlbase" else "Custom"
        if mode == "crawlbase":
            if not str((route.get("crawlbase") or {}).get("token") or "").strip():
                reason = "no saved Crawlbase token"
        elif mode == "custom":
            cap = route.get("capriole") or {}
            if not all(str(cap.get(k) or "").strip() for k in ("host", "port", "username", "password")):
                reason = "the saved custom proxy is missing its host, port, username or password"
        else:
            reason = "unknown proxy mode"
        if not reason:
            try:
                probe = self.test_capriole_proxy({"mode": mode}) or {}
                if probe.get("ok"):
                    ip = str(probe.get("ip") or "").strip()
                    return {
                        "mode": mode,
                        "changed": False,
                        "note": (
                            f"Proxy tab uses {label}"
                            + (f" (exit IP {ip})" if ip else "")
                            + " for chat and 1min.ai. Viktor never uses a proxy; "
                            "if 1min.ai refuses this exit, switch to Direct and use "
                            "your own VPN."
                        ),
                    }
                reason = str(
                    probe.get("error")
                    or probe.get("detail")
                    or f"the {label} exit test failed"
                )
            except Exception as error:  # noqa: BLE001 - setup falls back, never blocks
                reason = str(error)
        # Fall back to Direct. This keeps credentials saved but stops any
        # background Crawlbase signup and makes proxy_route() return Direct.
        try:
            self.save_capriole_proxy({"mode": "direct"})
            changed = True
        except Exception:  # noqa: BLE001 - settings write is best effort
            changed = False
        return {
            "mode": "direct",
            "changed": changed,
            "fallback": True,
            "warning": True,
            "note": (
                f"{label} is not usable right now ({reason}); switched the Proxy "
                "tab to Direct so setup can continue. Viktor always connects "
                "directly. Turn on your own VPN in Windows if chat or 1min.ai "
                "needs a different exit, or fix the proxy on the Proxy tab."
            ),
        }

    def _setup_bridge_health(self, lane: str) -> bool:
        if lane == "onemin":
            return bool(self.onemin_bridge.health())
        if lane == "viktor":
            return bool(self.viktor_bridge.health())
        return False

    def _setup_crawlbase_view(self) -> dict:
        return self.crawlbase.view()

    def _setup_crawlbase_verify(self) -> tuple[bool, str]:
        route = proxy_route(self.settings)
        token = str(route["crawlbase"]["token"] or "")
        if not token:
            return False, "no token"
        return self.crawlbase.verify_token(token)

    def _setup_plug_crawlbase(self) -> dict:
        route = proxy_route(self.settings)
        if not route["crawlbase"]["token"]:
            raise ValueError("Generate a Crawlbase token before plugging it in.")
        with self._settings_update_lock:
            settings = copy.deepcopy(self.settings)
            proxy = dict(settings.get("proxy") or {})
            cb = dict(proxy.get("crawlbase") or {})
            cb["host"] = str(cb.get("host") or "").strip() or DEFAULT_CRAWLBASE_HOST
            cb["port"] = str(cb.get("port") or "").strip() or DEFAULT_CRAWLBASE_PORT
            proxy["crawlbase"] = cb
            proxy["mode"] = "crawlbase"
            settings["proxy"] = proxy
            self.save_settings(settings)
        saved = proxy_route(self.settings)
        token = str(saved["crawlbase"]["token"] or "")
        return {
            "mode": saved["mode"],
            "host": saved["crawlbase"]["host"],
            "port": saved["crawlbase"]["port"],
            "tokenTail": token[-4:] if token else "",
        }

    def _setup_use_crawlbase_for_all(self) -> dict:
        route = proxy_route(self.settings)
        if route["mode"] != "crawlbase":
            raise ValueError("The Crawlbase route is not plugged in yet.")
        with self._settings_update_lock:
            settings = copy.deepcopy(self.settings)
            proxy = dict(settings.get("proxy") or {})
            was_mode = str(proxy.get("mode") or "direct")
            proxy["mode"] = "crawlbase"
            settings["proxy"] = proxy
            bright_on = bool(brightdata_config(settings).get("use_for_onemin"))
            if bright_on:
                stored = brightdata_stored(settings)
                stored["useForOnemin"] = False
                settings["brightdata"] = stored
            self.save_settings(settings)
        return {
            "mode": proxy_route(self.settings)["mode"],
            "routeChanged": bright_on or was_mode != "crawlbase",
            "brightDataWasOn": bright_on,
        }

    def _setup_onemin_view(self) -> dict:
        view = self.onemin_view()
        inner = dict(view.get("onemin") or {})
        inner["running"] = bool(self.onemin.running() or inner.get("running"))
        return inner

    def _setup_onemin_start(self) -> dict:
        result = self.onemin.start({})
        inner = dict(result.get("onemin") or result or {})
        return inner

    def _setup_onemin_refresh(self) -> dict:
        return self.onemin.refresh_keys({})

    def _setup_onemin_auto_view(self) -> dict:
        return self.onemin_auto.view()

    def _setup_onemin_auto_check(self) -> dict:
        return self.onemin_auto.startup_check(force=True)

    def _setup_crawlbase_ensure(self) -> dict:
        return self.crawlbase.ensure("setup")

    def _setup_lanes_view(self) -> dict:
        om_probe = self.onemin_bridge.health()
        vk_probe = self.viktor_bridge.health()
        states = self.lane_states(om_probe=om_probe, vk_probe=vk_probe)
        out = {}
        for name, probe in (("onemin", om_probe), ("viktor", vk_probe)):
            row = dict(states.get(name) or {})
            row["up"] = bool(probe)
            out[name] = row
        return out

    def _setup_lanes_ensure(self) -> dict:
        for lane in ("onemin", "viktor"):
            self._lane_stopped.discard(lane)
            self.ensure_lane(lane)
        return self._setup_lanes_view()

    def _setup_lanes_refresh(self, targets) -> dict:
        wanted = [str(lane) for lane in (targets or []) if str(lane) in ("onemin", "viktor")]
        for lane in wanted:
            self._lane_stopped.discard(lane)
            if lane == "onemin":
                self.onemin_bridge.restart(self.settings, wait=False)
            elif lane == "viktor":
                self.viktor_bridge.restart(self.settings, wait=False)
        return self._setup_lanes_view()

    def _setup_mailfarm_view(self, force: bool = False) -> dict:
        return self.mailfarm.view(force_check=bool(force))

    def _setup_mailfarm_ensure_dynv6(self) -> dict:
        return self.mailfarm.ensure_dynv6()

    def _setup_mailfarm_create_domain(self) -> dict:
        # Prefer retrying a pending/errored zone from an earlier attempt over
        # minting a brand-new label: fresh DNS can lag and each orphaned zone
        # used to get a new random inbox + domain.
        view = self.mailfarm.view()
        resumable = [
            row for row in (view.get("domains") or [])
            if isinstance(row, dict)
            and row.get("resumable")
            and str(row.get("domain") or "")
            and not str(row.get("domain") or "").endswith(".dynv6.net")
        ]
        if not resumable:
            resumable = [
                row for row in (view.get("domains") or [])
                if isinstance(row, dict)
                and str(row.get("verdict") or "") in ("pending", "error")
                and str(row.get("inbox") or "")
                and str(row.get("domain") or "")
                and not str(row.get("domain") or "").endswith(".dynv6.net")
            ]
        if resumable:
            resumable.sort(key=lambda row: str(row.get("createdAt") or ""), reverse=True)
            return self.mailfarm.create_domain({"domain": resumable[0]["domain"]})
        return self.mailfarm.create_domain({"root": "random", "provider": "ddnss"})

    def _setup_viktor_view(self) -> dict:
        view = self.viktor_view()
        return dict(view.get("viktor") or {})

    def _setup_viktor_start(self) -> dict:
        result = self.viktor.start({"attempts": 2})
        return dict(result.get("viktor") or result or {})

    def setup_view(self) -> dict:
        return self.setup.view()

    def setup_start(self, payload: dict | None = None) -> dict:
        return self.setup.start(payload)

    def setup_stop(self, payload: dict | None = None) -> dict:
        return self.setup.stop(payload)

    def setup_settings(self, payload: dict | None = None) -> dict:
        return self.setup.update(payload)

    def ensure_browser(self) -> str:
        base = self.browser.ensure(self.settings)
        chat_tools.browser_endpoint(base)
        chat_tools.browser_token(self.browser.token)
        return base

    # -- live balance and media ------------------------------------------- #

    # -- account generation and repair ------------------------------------ #

    def _watch_generated_account(self, lane: str, controller) -> None:
        deadline = time.time() + 900
        while time.time() < deadline and controller.running():
            if self._stop.wait(2.0):
                return
        if lane == ONEMIN_LANE:
            if onemin_saved_accounts():
                self._lane_stopped.discard(lane)
                self.ensure_lane(lane)
                self.media.refresh_models(force=True)
        elif lane == VIKTOR_LANE:
            if viktor_saved_accounts():
                self._lane_stopped.discard(lane)
                self.ensure_lane(lane)

    def repair_all(self, payload: dict | None = None) -> dict:
        checks: list[str] = []
        errors: list[str] = []
        removed: list[str] = []

        # Viktor: delete logins that expired or were rejected, then make sure
        # the lane is running again when a usable account remains.
        try:
            rows = self.viktor.accounts(200)
            dead = sum(
                1
                for row in rows
                if not row.get("hasToken")
                or row.get("expired")
                or str(row.get("status") or "").lower() in ("dead", "banned", "expired", "rejected")
            )
            removed = self.viktor.delete_dead()
            checks.append(
                f"Viktor: {len(removed)} dead account{'s' if len(removed) != 1 else ''} removed"
                + (f" ({dead} found)" if dead else "")
            )
            self._lane_stopped.discard(VIKTOR_LANE)
            started = self.ensure_lane(VIKTOR_LANE)
            health = self.viktor_bridge.health()
            checks.append(
                f"Viktor: lane {'running' if health else 'started' if started else 'not running (no usable account)'}"
            )
        except Exception as error:  # noqa: BLE001
            errors.append(f"Viktor: {error}")

        # 1min.ai: refresh missing/rejected API keys, keep the accounts.
        refresh: dict = {}
        try:
            refresh = self.onemin.refresh_keys({}) or {}
            cleared = int(refresh.get("changed") or 0)
            checks.append(
                f"1min.ai: {cleared} key{'s' if cleared != 1 else ''} refreshed"
                + (f" ({refresh.get('message')})" if refresh.get("message") else "")
            )
            health = self.onemin_bridge.health() or {}
            if refresh.get("changed") or int(health.get("keys") or 0) > 0:
                proc = self.onemin_bridge.proc
                if proc is None or proc.poll() is not None:
                    self.onemin_bridge.start(self.settings)
                self.media.refresh_models(force=True)
        except Exception as error:  # noqa: BLE001
            errors.append(f"1min.ai: {error}")

        message = (
            f"Fix all finished: {len(removed)} dead Viktor account{'s' if len(removed) != 1 else ''} deleted."
            if removed
            else "Fix all finished: no dead Viktor accounts found."
        )
        if refresh.get("changed"):
            message += f" {refresh.get('changed')} 1min.ai key{'s' if refresh.get('changed') != 1 else ''} refreshed."
        if errors:
            message += " " + " ".join(errors)
        return {
            "ok": not errors,
            "message": message,
            "deleted": removed,
            "checks": checks,
            "errors": errors,
        }

    def ensure_lane(self, lane: str) -> bool:
        if lane in self._lane_stopped:
            return False
        if lane == ONEMIN_LANE:
            bridge = self.onemin_bridge
            present = bool(onemin_saved_accounts())
        elif lane == VIKTOR_LANE:
            bridge = self.viktor_bridge
            present = bool(viktor_saved_accounts())
        else:
            return False
        if not present:
            return False
        if bridge.health():
            return True
        if bridge.state in ("starting", "stopping"):
            return False
        return bridge.start(self.settings)

    def _lane_watch(self) -> None:
        while not self._stop.wait(3.0):
            for lane in (ONEMIN_LANE, VIKTOR_LANE):
                try:
                    self.ensure_lane(lane)
                except Exception as error:  # noqa: BLE001 - keep the watcher alive
                    log(f"host: lane watch: {error}")

    def watch_lanes(self) -> None:
        """Start the chat lanes now and keep watch for a freshly created account."""
        for lane in (ONEMIN_LANE, VIKTOR_LANE):
            try:
                self.ensure_lane(lane)
            except Exception as error:  # noqa: BLE001
                log(f"host: lane start: {error}")
        threading.Thread(target=self._lane_watch, name="lane-watch", daemon=True).start()

    def first_run_view(
        self,
        vk_probe: dict | None = None,
        mf_view: dict | None = None,
    ) -> dict:
        dismissed = bool(self.settings.get("first_run_dismissed"))
        # The Proxy tab is optional (Direct + the user's own VPN is the
        # recommended route), and Viktor never uses a proxy.
        try:
            om_rows = self.onemin.accounts(50)
        except Exception:  # noqa: BLE001
            om_rows = []
        om_done = any(row.get("hasApiKey") for row in om_rows)
        try:
            mf = mf_view if mf_view is not None else self.mailfarm.view()
        except Exception:  # noqa: BLE001
            mf = {}
        mailfarm_done = bool(mf.get("liveDomains"))
        viktor_done = bool(viktor_saved_accounts())
        started = bool(vk_probe if vk_probe is not None else self.viktor_bridge.health())
        return {
            "needsSetup": not (om_done and mailfarm_done and viktor_done) and not dismissed,
            "dismissed": dismissed,
            "hasAccount": viktor_done,
            "started": started,
            "steps": [
                {"id": "route", "label": "Proxy tab is optional: Direct + your own VPN recommended", "done": True},
                {"id": "mailfarm", "label": "Set up MailFarm (automatic ddnss domain)", "done": mailfarm_done},
                {"id": "account", "label": "Create a 1min.ai account", "done": om_done},
                {"id": "viktor", "label": "Create a Viktor account (always direct)", "done": viktor_done},
                {"id": "start", "label": "Start chatting", "done": started},
            ],
        }

    def first_run_update(self, payload: dict | None = None) -> dict:
        payload = payload or {}
        settings = dict(self.settings)
        if "dismissed" in payload:
            settings["first_run_dismissed"] = bool(payload.get("dismissed"))
        self.save_settings(settings)
        return {"ok": True, "firstRun": self.first_run_view()}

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
        if mode not in {"direct", "pool", "crawlbase", "custom"}:
            raise ValueError("Choose a proxy route.")

        free = dict(proxy.get("free") or {})
        cb = dict(proxy.get("crawlbase") or {})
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

        if mode == "crawlbase":
            token = payload.get("token")
            manual_token = token.strip() if isinstance(token, str) and token.strip() else ""
            if manual_token:
                # Verify a pasted token before saving; a non-working key is
                # not kept, and the caller is told to generate a new one.
                ok, detail = self.crawlbase.verify_token(manual_token)
                if not ok:
                    cb.pop("token_enc", None)
                    cb.pop("tokenTail", None)
                    cb.pop("tokenSavedAt", None)
                    proxy["mode"] = "crawlbase"
                    free["enabled"] = False
                    proxy["crawlbase"] = cb
                    proxy["custom"] = custom
                    proxy["free"] = free
                    for retired in ("scrapeops", "proxyscrape", "scrape", "capriole", "oxylabs"):
                        proxy.pop(retired, None)
                    proxy.pop("scrapeopsAdopted", None)
                    settings["proxy"] = proxy
                    self.save_settings(settings)
                    self.crawlbase.invalidate_saved_token(detail or "pasted token failed verification")
                    view = self.control_view()
                    view["crawlbase"] = self.crawlbase.view()
                    view["ok"] = False
                    view["message"] = (
                        "That Crawlbase token did not work and was not saved. "
                        "Generate a new token and try again."
                    )
                    return view
                cb["token_enc"] = protect_secret(manual_token)
                cb["tokenTail"] = manual_token[-4:]
                cb["tokenSavedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            if payload.get("clearToken"):
                cb.pop("token_enc", None)
                cb.pop("tokenTail", None)
            host = str(payload.get("host") or cb.get("host") or DEFAULT_CRAWLBASE_HOST).strip()
            if "://" in host:
                host = host.split("://", 1)[1].split("/", 1)[0]
            port = str(payload.get("port") or cb.get("port") or DEFAULT_CRAWLBASE_PORT).strip()
            if not port.isdigit() or not 1 <= int(port) <= 65535:
                raise ValueError("Enter the proxy port as a number between 1 and 65535.")
            cb["host"] = host
            cb["port"] = port
            proxy["mode"] = "crawlbase"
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

        proxy["crawlbase"] = cb
        proxy["custom"] = custom
        proxy["free"] = free
        for retired in ("scrapeops", "proxyscrape", "scrape", "capriole", "oxylabs"):
            proxy.pop(retired, None)
        proxy.pop("scrapeopsAdopted", None)
        settings["proxy"] = proxy
        self.save_settings(settings)
        has_token = bool(proxy_route(settings)["crawlbase"]["token"])
        self.onemin_auto.kick(1.0)
        if mode != "crawlbase" and self.crawlbase.running():
            self.crawlbase.stop()
        if mode == "crawlbase" and not has_token:
            # Selecting the route with no token starts the browser signup; it
            # never blocks this request.
            self.crawlbase.start(reason="route-saved", activate=True)
        elif (
            mode == "crawlbase"
            and has_token
            and isinstance(payload.get("token"), str)
            and payload.get("token").strip()
        ):
            self.crawlbase.stop()
            self.crawlbase.note_manual_token(payload.get("token").strip())
        view = self.control_view()
        cb_view = self.crawlbase.view()
        if mode == "crawlbase" and not has_token:
            view["message"] = "Crawlbase route saved. Getting a Smart AI Proxy token automatically…"
        view["crawlbase"] = cb_view
        return view

    def clear_capriole_proxy(self, payload: dict | None = None) -> dict:
        settings = dict(self.settings)
        proxy = dict(settings.get("proxy") or {})
        proxy["mode"] = "direct"
        for key in ("crawlbase", "scrapeops", "proxyscrape", "scrape", "custom", "capriole", "oxylabs"):
            proxy.pop(key, None)
        proxy.pop("scrapeopsAdopted", None)
        free = dict(proxy.get("free") or {})
        free["enabled"] = False
        proxy["free"] = free
        settings["proxy"] = proxy
        self.save_settings(settings)
        return self.control_view()

    def test_capriole_proxy(self, payload: dict | None = None) -> dict:
        """Send one real request through the saved route and report what came back."""
        payload = payload or {}
        route = proxy_route(self.settings)
        mode = str(payload.get("mode") or route["mode"]).strip().lower()
        if mode == "direct":
            raise ValueError("Direct uses this PC, so there is no exit to test.")
        if mode == "pool":
            raise ValueError("Start the lane to download the free list, then test it there.")

        if mode == "crawlbase":
            cb = route["crawlbase"]
            if not cb["token"]:
                raise ValueError("Save your Crawlbase Smart AI Proxy token first.")
            # Crawlbase re-signs HTTPS with its own CA, so the probe ignores
            # certificate errors (the browser launch does the same).
            candidates = [
                (cb["host"], cb["port"], cb["token"], "", True, False)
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
        if mode == "crawlbase" and not result.get("ok"):
            detail = str(result.get("detail") or "")
            status = int(result.get("status") or 0)
            # A rejected token (401/407, or the proxy refusing the credential)
            # is deleted so the dead key is never reused.
            if status in (0, 401, 403, 407) or looks_like_crawlbase_error(detail):
                self.crawlbase.invalidate_saved_token(
                    detail or f"Crawlbase route test answered HTTP {status}"
                )
                result["tokenDeleted"] = True
                result["needsToken"] = True
                result["prompt"] = (
                    "The Crawlbase token stopped working and was deleted. "
                    "Generate a new token to use the Crawlbase route."
                )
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

    def status_report(self) -> dict:
        """Build a copyable, sanitized support report for the Help page."""
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        route = proxy_route(self.settings)
        mode = str(route.get("mode") or "direct")
        cb = route["crawlbase"]

        def mask_email(value: str) -> str:
            text = str(value or "")
            if "@" not in text:
                return text
            name, domain = text.split("@", 1)
            head = name[:1] or "*"
            return f"{head}***@{domain}"

        def bool_word(value) -> str:
            return "on" if value else "off"

        lines: list[str] = [
            "freeclaude status report",
            "========================",
            f"Generated: {now}",
            f"Version: {APP_VERSION}",
            f"Headless: {bool_word(HEADLESS)}",
            f"Platform: {platform.platform()}",
            f"Python: {platform.python_version()}",
        ]
        try:
            log_size = HOST_LOG.stat().st_size
        except OSError:
            log_size = 0
        lines += [
            "",
            "Paths",
            "-----",
            f"Data: {DATA_DIR}",
            f"Bridge folder: {self.bridge_home()}",
            f"Bridge folder set: {bool_word(bool(str(self.settings.get('bridge_home') or '').strip()))}",
            f"Node: {node_exe(self.settings)}",
            f"UI: {UI_DIR}",
            f"Host log: {HOST_LOG} ({log_size} bytes)",
            "",
            "Route",
            "-----",
            f"Proxy mode: {mode}",
        ]
        if mode == "crawlbase":
            lines.append(f"Crawlbase endpoint: {cb['host']}:{cb['port']}")
            lines.append(f"Crawlbase token saved: {bool_word(bool(cb['token']))}")
        elif mode == "custom":
            lines.append(
                f"Custom endpoint: {route['custom']['host']}:{route['custom']['port']}"
            )
            lines.append(f"Custom username saved: {bool_word(bool(route['custom']['username']))}")
            lines.append(f"Custom password saved: {bool_word(bool(route['custom']['password']))}")
        elif mode == "pool":
            lines.append(f"Proxy list sources: {len(route['free']['sources'])}")
        else:
            lines.append("Using this PC directly.")
        bd = brightdata_config(self.settings)
        lines += [
            f"Bright Data for 1min.ai: {bool_word(bd['use_for_onemin'])}",
            f"Bright Data configured: {bool_word(bd['view']['configured'])}",
            f"Bright Data endpoint: {bd['view']['endpoint'] or '(none)'}",
        ]

        cb_view = self.crawlbase.view()
        cb_token = str(cb["token"] or "")
        cb_state = str(cb_view.get("status") or "idle")
        cb_note = str(cb_view.get("note") or "")
        cb_error = str(cb_view.get("lastError") or "")
        if cb_token and cb_token in cb_note:
            cb_note = cb_note.replace(cb_token, "[token]")
        if cb_token and cb_token in cb_error:
            cb_error = cb_error.replace(cb_token, "[token]")
        lines += [
            "",
            "Crawlbase token check",
            "---------------------",
            f"Status: {cb_state}",
            f"Running: {bool_word(bool(cb_view.get('running')))}",
            f"Token saved: {bool_word(bool(cb_view.get('hasToken')))}",
            f"Last verified: {cb_view.get('lastVerifiedAt') or 'never'}",
            f"Cooldown seconds: {cb_view.get('cooldownSeconds') or 0}",
            f"Note: {cb_note or '(none)'}",
            f"Last error: {cb_error or '(none)'}",
            f"Needs new token: {bool_word(bool(cb_view.get('needsToken')))}",
        ]
        if cb_view.get("prompt"):
            lines.append(f"Action: {cb_view.get('prompt')}")

        lines += ["", "Setup", "-----"]
        setup = self.setup.view().get("setup") or {}
        lines.append(f"Status: {setup.get('status') or 'idle'}")
        if setup.get("lastError"):
            lines.append(f"Last error: {setup.get('lastError')}")
        if setup.get("lastRun"):
            lines.append(f"Last run: {setup.get('lastRun')}")
        if setup.get("finishedAt"):
            lines.append(f"Finished: {setup.get('finishedAt')}")
        for row in setup.get("steps") or []:
            lines.append(
                f"- {row.get('label')}: {row.get('status')} - {row.get('detail') or ''}"
            )

        lines += ["", "Accounts and services", "---------------------"]
        om_auto = self.onemin_auto.view()
        om_startup = om_auto.get("startup") or {}
        lines.append(
            "1min.ai auto-create: "
            + bool_word(bool(om_auto.get("enabled")))
            + f" (no daily cap; used {om_auto.get('used')} today)"
        )
        lines.append(
            "1min.ai startup check: "
            + str(om_startup.get("status") or "not run")
            + " - "
            + str(om_startup.get("note") or "")
        )
        boot = self.bootstrap_view()
        lines.append(
            "Bootstrap: running="
            + str(bool(boot.get("running"))).lower()
            + f" - {boot.get('note') or ''}"
        )

        states = self.lane_states()
        om_view = self.onemin_view()
        om_info = om_view.get("onemin") or {}
        om_rows = list(self.onemin.accounts(100))
        om_health = self.onemin_bridge.health()
        om_state = states.get(ONEMIN_LANE, {})
        key_rows = [row for row in om_rows if row.get("hasApiKey")]
        lines += [
            "",
            "1min.ai",
            "-------",
            f"Service state: {om_state.get('state') or 'down'}",
            f"Service healthy: {bool_word(bool(om_health))}",
            f"Keys loaded: {int((om_health or {}).get('keys') or 0)}",
            f"Accounts saved: {len(om_rows)} ({len(key_rows)} with an API key)",
            f"Browser source: {om_info.get('sourceLabel') or 'not configured'} ({om_info.get('routeMode') or 'unknown'})",
            f"Generator status: {om_info.get('status') or 'idle'}",
            f"Generator running: {bool_word(bool(self.onemin.running()))}",
            f"Generator last error: {om_info.get('lastError') or '(none)'}",
        ]
        for row in om_rows[:5]:
            lines.append(
                "- "
                + mask_email(str(row.get("email") or ""))
                + f" status={row.get('status') or '?'}"
                + f" key={'yes' if row.get('hasApiKey') else 'no'}"
                + f" credit={row.get('credit') if row.get('credit') is not None else '?'}"
            )

        vk_view = self.viktor_view()
        vk_info = vk_view.get("viktor") or {}
        vk_rows = list(self.viktor.accounts(100))
        vk_health = self.viktor_bridge.health()
        vk_state = states.get(VIKTOR_LANE, {})
        vk_healthy = sum(1 for row in vk_rows if row.get("hasToken") and not row.get("expired"))
        lines += [
            "",
            "Viktor",
            "------",
            f"Service state: {vk_state.get('state') or 'down'}",
            f"Service healthy: {bool_word(bool(vk_health))}",
            f"Logins loaded: {int((vk_health or {}).get('keys') or 0)}",
            f"Accounts saved: {len(vk_rows)} ({vk_healthy} with a live login)",
            f"Browser source: {vk_info.get('sourceLabel') or 'Local Edge'} ({vk_info.get('routeMode') or 'direct'})",
            f"Generator status: {vk_info.get('status') or 'idle'}",
            f"Generator running: {bool_word(bool(self.viktor.running()))}",
            f"Generator last error: {vk_info.get('lastError') or '(none)'}",
        ]
        for row in vk_rows[:5]:
            lines.append(
                "- "
                + mask_email(str(row.get("email") or ""))
                + f" status={row.get('status') or '?'}"
                + f" login={'yes' if row.get('hasToken') else 'no'}"
                + f" expires={row.get('tokenExpiresAt') or '?'}"
            )

        lines += ["", "Tools", "-----"]
        try:
            tools = self.tools_view()
        except Exception as error:  # noqa: BLE001 - report the problem, not crash
            tools = {}
            lines.append(f"Tool catalogue unavailable: {error}")
        lines.append(
            f"MCP servers: {len(tools.get('mcp') or [])}; HTTP tools: {len(tools.get('http') or [])}; plugins: {len(tools.get('plugins') or [])}"
        )

        lines += ["", "Settings (secrets omitted)", "--------------------------"]
        lines += [
            f"Start services on launch: {bool_word(bool(self.settings.get('start_on_launch', True)))}",
            f"Open chat on launch: {bool_word(bool(self.settings.get('open_chat_on_launch', True)))}",
            f"First-run dismissed: {bool_word(bool(self.settings.get('first_run_dismissed')))}",
            f"1min.ai account creation enabled: {bool_word(bool((self.settings.get('onemin') or {}).get('enabled', True)))}",
            f"App version: {APP_VERSION}",
        ]

        lines += ["", "Recent host log", "----------------"]
        recent_host = self.host_log(80).get("text") or ""
        lines += [recent_host.strip() or "(host log is empty)"]

        other_logs = [
            ("1min.ai log", DATA_DIR / "host" / "onemin.log"),
            ("Crawlbase log", DATA_DIR / "host" / "crawlbase.log"),
            ("Setup log", DATA_DIR / "setup.log"),
        ]
        for label, path in other_logs:
            lines += ["", f"Recent {label}", "-" * (7 + len(label))]
            try:
                text = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                text = ""
            tail = "\n".join(text.strip().splitlines()[-30:])
            lines.append(tail or "(empty)")

        secrets_to_hide: list[str] = []
        _collect_secrets(self.settings, secrets_to_hide)
        _collect_secrets(self.onemin.accounts(100), secrets_to_hide, "apiKey")
        for raw_row in self.onemin._rows():
            _collect_secrets(raw_row, secrets_to_hide)
        for raw_row in self.viktor._rows():
            _collect_secrets(raw_row, secrets_to_hide)
        if cb_token:
            secrets_to_hide.append(cb_token)
        text = "\n".join(lines) + "\n"
        text = sanitize_report(text, secrets_to_hide)
        return {
            "ok": True,
            "text": text,
            "bytes": len(text.encode("utf-8")),
            "generatedAt": now,
            "version": APP_VERSION,
        }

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
        # A headless engine has no chat window to close; a stray page (or the
        # desktop app sharing the port) must not stop it.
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
        try:
            self.viktor_auto.close()
        except Exception:
            pass
        try:
            self.onemin_bridge.stop()
        except Exception:
            pass
        try:
            self.viktor_bridge.stop()
        except Exception:
            pass
        try:
            self.mailfarm_bundle.stop()
        except Exception:
            pass
        try:
            self.setup.stop()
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
        # Read the lane view before the settings snapshot.  The auto-token
        # worker saves the token first and only then marks itself done, so
        # this order never pairs a finished view with a pre-token route
        # (which left the page saying "Token saved" next to "paste the
        # token").  The opposite order can.
        crawlbase_view = self.crawlbase.view()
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
        # Probe the two services once for this snapshot so the fresh-user
        # dashboard does not wait on the same closed ports several times.
        om_probe = self.onemin_bridge.health()
        vk_probe = self.viktor_bridge.health()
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
                "host": "" if route["mode"] == "crawlbase" else cap["host"],
                "port": "" if route["mode"] == "crawlbase" else cap["port"],
                "username": "" if route["mode"] == "crawlbase" else cap["username"],
                "hasPassword": bool(
                    route["crawlbase"]["token"]
                    if route["mode"] == "crawlbase"
                    else route["custom"]["password"]
                ),
                "crawlbase": {
                    "host": route["crawlbase"]["host"],
                    "port": route["crawlbase"]["port"],
                    "hasToken": bool(route["crawlbase"]["token"]),
                    "tokenTail": str(route["crawlbase"]["token"] or "")[-4:],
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
                "configured": bool(line) or bool(route["crawlbase"]["token"]),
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
            "brightdata": self.brightdata_view().get("brightdata"),
            "crawlbase": crawlbase_view,
            "oneminAuto": self.onemin_auto.view(),
            "viktorAuto": {**self.viktor_auto.view(health=vk_probe or {}),
                           "healthy": int((vk_probe or {}).get("healthy") or 0),
                           "lowFunds": int((vk_probe or {}).get("lowFunds") or 0)},
            "bootstrap": self.bootstrap_view().get("bootstrap"),
            "firstRun": self.first_run_view(vk_probe=vk_probe),
            "setup": self.setup_view().get("setup"),
            "lanes": self.lane_states(om_probe=om_probe, vk_probe=vk_probe),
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
        """One OpenAI-compatible endpoint for outside apps (the Viktor lane)."""
        return self.viktor_bridge.base_url + "/v1"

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
        # Headless engines run without a window.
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

    # Start the chat lanes that have a saved account, then keep a small watcher
    # so a fresh signup wakes its lane immediately without opening the control center.
    host.watch_lanes()
    # Startup checks run on their own threads: the chat window opens now, the
    # saved proxy token and healthy 1min.ai accounts are validated in the
    # background, and only missing/broken things are provisioned.
    host.start_bootstrap()

    if not HEADLESS and host.settings.get("open_chat_on_launch", True):
        opener = threading.Timer(0.35, host.open_chat)
        opener.daemon = True
        opener.start()

    host.wait()
    log("host: exited")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

