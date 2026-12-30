"""MailFarm core - throwaway mail domains via ddnss -> Forward Email -> inboxes.com.

freeclaude's bundled MailFarm uses ddnss only: new domains pick a ddnss root
(``ddnss.eu`` by default, or any of ``DDNSS_ZONE_SUFFIXES`` when auto-minting)
and publish MX + forward-email TXT records for Forward Email.  Existing
``*.dynv6.net`` registry entries keep using the legacy dynv6 API.  DNSHE is
not used by this build (its roots do not deliver reliably).

Hardened for interactive desktop use: explicit API errors, bounded response
bodies, one-block configuration, registry writes under a lock, and full
error-state persistence when a domain is half-provisioned.

Dependency: Python standard library only (3.11+ for datetime.UTC).  ddnss
account signup drives a headless Chromium through Playwright (system Chrome
or Edge when installed, Playwright's browser otherwise) for the registration
form and its e-mail verification step.
"""

from __future__ import annotations

import email.utils
import html as htmllib
import http.cookiejar
import json
import os
import random
import re
import secrets
import string
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from dataclasses import dataclass, asdict
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Callable

# --------------------------------------------------------------------------- #
# Provider contract - every moving part lives in this block
# --------------------------------------------------------------------------- #

DYNV6_API = "https://dynv6.com/api/v2"
DYNV6_SITE_KEY = "6LcsA-EUAAAAABojdmWaFuD2zGGKLeScbZ5HA5bL"  # /users/confirmation form
VOIDCAPTCHA_API = "https://api.voidcaptcha.com/v1/getResult"
VOIDCAPTCHA_SIGNUP = "https://voidcaptcha.com/signup"
VOIDCAPTCHA_TIMEOUT_S = 120.0
FORWARDEMAIL = "https://forwardemail.net"
DOH_GOOGLE = "https://dns.google/resolve"
DOH_CLOUDFLARE = "https://cloudflare-dns.com/dns-query"
INBOX_API = "https://inboxes.com/api/v2"

# ddnss (https://ddnss.de) - free dynamic-DNS accounts may hold 5 hosts, each
# with 1 MX and 3 TXT records.  ddnss.eu is the alternate suffix: ddnss.de is
# on disposable-email blocklists (1min.ai refuses it) and ddnss.org mail is
# dropped somewhere between Viktor and Forward Email.
DDNSS_WEB = "https://ddnss.de"
DDNSS_API = DDNSS_WEB + "/api/v1"
DDNSS_AUTH_API = DDNSS_WEB + "/api/auth"
DDNSS_SESSION_COOKIE = "__Secure-better-auth.session_token"
DDNSS_ZONE_SUFFIX = "ddnss.eu"
# Hosted suffixes currently selectable on the free plan (the actual zone id
# is resolved live from GET /api/v1/zones, never hard-coded).
DDNSS_ZONE_SUFFIXES = (
    "ddnss.eu", "ddnss.de", "ddnss.org", "ddnss.at", "ddnss.nl", "ddnss.be",
    "ddnss.fr", "ddnss.pl", "ddnss.dk", "ddnss.lu", "ddnss.li", "myddnss.de",
    "ddnss24.de", "dyndns1.de", "home-webserver.de", "myhome-server.de",
    "dyn-ip24.de", "dynip24.eu", "dyn-ip24.eu", "ddnss-production.de",
    "dyn.ddnss.de", "dyndns.ddnss.de", "dyn.home-webserver.de",
)
# DNSHE (https://dnshe.com) - free subdomains with an API, 3 domains per free
# account.  cc.cd is the default root; ccwu.cc and bbroot.com also register
# successfully through the API (us.ci/bot.cd/new.tg refuse API registration
# and ddns.ge is paid).
DNSHE_WEB = "https://my.dnshe.com"
DNSHE_API = "https://api005.dnshe.com/index.php?m=domain_hub"
DNSHE_ROOT_SUFFIXES = ("cc.cd", "ccwu.cc", "bbroot.com")
DNSHE_ZONE_SUFFIX = "cc.cd"
DNSHE_FREE_DOMAINS = 3
DNSHE_TXT_PER_HOST = 10
DNSHE_RECORD_TTL = 600
DDNSS_FREE_TXT_PER_HOST = 3
# ddnss-only bundled build: all selectable suffixes are ddnss roots.
DOMAIN_SUFFIX_CHOICES = tuple(DDNSS_ZONE_SUFFIXES)
DDNSS_TEMP_MAIL_API = "https://api.internal.temp-mail.io/api/v3"
DDNSS_SIGNUP_CONFIRM_RE = re.compile(
    r"https://ddnss\.de/[^\s\"'<>]*(?:verify-email|confirm)[^\s\"'<>]*")
DDNSS_SIGNUP_FALLBACK_DOMAINS = (
    "ooynib.com", "temp-mail.io", "clowmail.com", "chapsmail.com",
)

DYNV6_ZONE_SUFFIX = "dynv6.net"
# freeclaude's bundled build is ddnss-only: DNSHE roots do not deliver mail
# reliably, so new domains always use a ddnss suffix.
ZONE_SUFFIX = DDNSS_ZONE_SUFFIX                  # new zones: <label>.ddnss.eu
MX_RECORDS = ("mx1.forwardemail.net.", "mx2.forwardemail.net.")
FE_MX_MATCH = "forwardemail.net"
FE_TXT_PREFIX = "forward-email="
FE_PLAN = "enhanced_protection"
LOCAL_LEN = 12
LABEL_LEN = 10
DNS_POLL_S = 4.0
# Fresh dynv6 zones can stay on SERVFAIL at public resolvers for many minutes;
# 300 s gives each job a useful wait while callers can resume the same zone on
# the next attempt instead of minting a brand-new label.
DNS_TIMEOUT_S = 120.0
FE_VERIFY_ATTEMPTS = 8
FE_VERIFY_WAIT_S = 8.0
REQUEST_TIMEOUT_S = 30.0
MAX_BODY_BYTES = 4 * 1024 * 1024                 # a corrupt or hostile reply is refused
NEW_INBOX_ATTEMPTS = 12
CODE_RE = re.compile(r"(?<![A-Za-z0-9])([A-Za-z0-9]{6})(?![A-Za-z0-9])")
CODE_HINT_RE = re.compile(
    r"(?i)\b(?:code|passcode|otp|verification|verify|sign[- ]?in|log[- ]?in|"
    r"confirm|2fa|mfa|pin)\b")
FE_SENDER_NAMES = ("forward email", "forwardemail.net")
TAG_RE = re.compile(r"<(style|script)\b.*?</\1>|<[^>]+>", re.S | re.I)
WS_RE = re.compile(r"\s+")
LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
LOCAL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$")
EMAIL_RE = re.compile(r"^[a-z0-9._%+-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$")
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

INBOX_HEADERS = {
    "User-Agent": UA,
    "Accept": "application/json",
    "Origin": "https://inboxes.com",
    "Referer": "https://inboxes.com/",
}

# --------------------------------------------------------------------------- #
# Errors and settings
# --------------------------------------------------------------------------- #


class MailFarmError(Exception):
    """Base error with a message safe to show in the UI."""


class ApiError(MailFarmError):
    def __init__(self, message: str, status: int = 0, body: str = "") -> None:
        super().__init__(message)
        self.status = status
        self.body = body


class Stopped(MailFarmError):
    """Raised when the operator presses Stop between pipeline steps."""


class ProvisionError(MailFarmError):
    def __init__(self, message: str, zone: str, stage: str) -> None:
        super().__init__(message)
        self.zone = zone
        self.stage = stage


def default_state_dir() -> Path:
    """In source, state is the package folder itself: domains.json,
    dynv6_account.json and fe_session.json are shared with rotate.py/dynv6.py.
    A frozen exe keeps writable state in %LOCALAPPDATA%\\MailFarm."""
    env = os.environ.get("MAILFARM_DATA", "").strip()
    if env:
        return Path(env).expanduser()
    if getattr(sys, "frozen", False):
        if sys.platform == "win32":
            base = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
            return base / "MailFarm"
        return Path.home() / ".mailfarm"
    return Path(__file__).resolve().parent


@dataclass
class Settings:
    state_dir: str
    base_suffix: str = ZONE_SUFFIX
    dns_timeout_s: float = DNS_TIMEOUT_S
    dns_poll_s: float = DNS_POLL_S
    fe_verify_attempts: int = FE_VERIFY_ATTEMPTS
    fe_verify_wait_s: float = FE_VERIFY_WAIT_S
    request_timeout_s: float = REQUEST_TIMEOUT_S
    inbox_poll_s: float = 6.0
    signup_timeout_s: float = 900.0
    voidcaptcha_key: str = ""

    @classmethod
    def load(cls, state_dir: Path) -> "Settings":
        data = _read_json(state_dir / "settings.json")
        def num(key: str, default: float, lo: float, hi: float) -> float:
            try:
                value = float(data.get(key, default))
            except (TypeError, ValueError):
                return default
            return max(lo, min(hi, value))
        suffix = str(data.get("base_suffix") or ZONE_SUFFIX).strip().lower().strip(".")
        # Older versions saved base_suffix=dynv6.net; new domains must use a
        # ddnss root (dynv6's authoritative DNS drops TXT for new zones).
        if (not suffix or suffix == DYNV6_ZONE_SUFFIX
                or suffix not in DDNSS_ZONE_SUFFIXES
                or not all(LABEL_RE.match(p) for p in suffix.split("."))):
            suffix = ZONE_SUFFIX
        return cls(
            state_dir=str(state_dir),
            base_suffix=suffix,
            dns_timeout_s=num("dns_timeout_s", DNS_TIMEOUT_S, 5.0, 900.0),
            dns_poll_s=num("dns_poll_s", DNS_POLL_S, 1.0, 60.0),
            fe_verify_attempts=int(num("fe_verify_attempts", FE_VERIFY_ATTEMPTS, 1, 60)),
            fe_verify_wait_s=num("fe_verify_wait_s", FE_VERIFY_WAIT_S, 1.0, 120.0),
            request_timeout_s=num("request_timeout_s", REQUEST_TIMEOUT_S, 5.0, 120.0),
            inbox_poll_s=num("inbox_poll_s", 6.0, 2.0, 120.0),
            signup_timeout_s=num("signup_timeout_s", 900.0, 60.0, 3600.0),
            voidcaptcha_key=str(data.get("voidcaptcha_key") or "").strip()
                            or os.environ.get("MAILFARM_VOIDCAPTCHA_KEY", "").strip(),
        )

    def save(self, state_dir: Path) -> None:
        data = asdict(self)
        data.pop("state_dir", None)
        _write_json(state_dir / "settings.json", data)


def open_store(state_dir: Path) -> Settings:
    state_dir.mkdir(parents=True, exist_ok=True)
    settings = Settings.load(state_dir)
    seed_state_dir(state_dir)
    return settings


def seed_state_dir(state_dir: Path, extra_seed_dir: Path | None = None) -> list[str]:
    """Copy credentials into an empty state dir, but only from folders the
    operator explicitly points at: ``MAILFARM_SEED_DIR``, an explicit
    *extra_seed_dir*, or a frozen build's own bundled ``seed`` folder.

    A normal build ships no credentials, so a brand-new user starts clean and
    the dynv6 account/key is created automatically. Existing state is never
    overwritten."""
    state_dir.mkdir(parents=True, exist_ok=True)
    candidates: list[Path] = []
    env = os.environ.get("MAILFARM_SEED_DIR", "").strip()
    if env:
        candidates.append(Path(env).expanduser())
    if extra_seed_dir is not None:
        candidates.append(Path(extra_seed_dir))
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidates.append(Path(meipass) / "seed")
    copied: list[str] = []
    for name in ("dynv6_account.json", "ddnss_account.json",
                 "fe_session.json", "domains.json"):
        target = state_dir / name
        if target.is_file():
            continue
        for folder in candidates:
            source = folder / name
            try:
                if not source.is_file():
                    continue
                payload = source.read_text(encoding="utf-8")
                json.loads(payload)
                tmp = target.with_suffix(target.suffix + ".tmp")
                tmp.write_text(payload, encoding="utf-8")
                os.replace(tmp, target)
                copied.append(name)
                break
            except (OSError, ValueError):
                continue
    return copied


def import_credential(state_dir: Path, kind: str, source: Path) -> None:
    """Import a user-picked DNSHE/ddnss/dynv6 credential or fe_session into state."""
    if kind not in ("dnshe", "ddnss", "dynv6", "fe"):
        raise ValueError("unknown credential kind")
    target_name = {
        "dnshe": "dnshe_account.json",
        "ddnss": "ddnss_account.json",
        "dynv6": "dynv6_account.json",
        "fe": "fe_session.json",
    }[kind]
    try:
        payload = json.loads(Path(source).read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise MailFarmError(f"Could not read {target_name}: {error}") from error
    if not isinstance(payload, dict):
        raise MailFarmError(f"{target_name} is not a JSON object")
    if kind == "ddnss":
        if not str(payload.get("token", "")).strip():
            raise MailFarmError("ddnss_account.json has no 'token' field")
        if not str(payload.get("account_id", "")).strip():
            raise MailFarmError("ddnss_account.json has no 'account_id' field")
    elif kind == "dnshe":
        if not str(payload.get("api_key", "")).strip():
            raise MailFarmError("dnshe_account.json has no 'api_key' field")
        if not str(payload.get("api_secret", "")).strip():
            raise MailFarmError("dnshe_account.json has no 'api_secret' field")
    elif kind == "dynv6":
        if not str(payload.get("token", "")).strip():
            raise MailFarmError("dynv6_account.json has no 'token' field")
    else:
        cookies = payload.get("cookies")
        if not isinstance(cookies, list) or not cookies:
            raise MailFarmError("fe_session.json has no 'cookies' list")
        if not all(isinstance(c, dict) and c.get("name") and c.get("value") for c in cookies):
            raise MailFarmError("fe_session.json cookies are malformed")
    state_dir.mkdir(parents=True, exist_ok=True)
    tmp = state_dir / (target_name + ".tmp")
    tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    os.replace(tmp, state_dir / target_name)


# --------------------------------------------------------------------------- #
# Small IO helpers
# --------------------------------------------------------------------------- #


def _check(stop: threading.Event | None) -> None:
    if stop is not None and stop.is_set():
        raise Stopped("stopped")


def _read_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_json(path: Path, data: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def _call_ex(url: str, method: str = "GET", body: bytes | None = None,
             headers: dict[str, str] | None = None,
             timeout: float = REQUEST_TIMEOUT_S) -> tuple[int, str, dict[str, str]]:
    """Like :func:`_call` but also returns lower-cased response headers."""
    merged = {"User-Agent": UA}
    if headers:
        merged.update(headers)
    req = urllib.request.Request(url, data=body, headers=merged, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(MAX_BODY_BYTES + 1)
            if len(raw) > MAX_BODY_BYTES:
                raise ApiError(f"response from {urllib.parse.urlsplit(url).netloc} "
                               f"exceeded {MAX_BODY_BYTES} bytes", 0)
            return (resp.status, raw.decode("utf-8", "replace"),
                    {str(k).lower(): str(v) for k, v in resp.headers.items()})
    except urllib.error.HTTPError as error:
        try:
            raw = error.read(MAX_BODY_BYTES + 1)
            text = raw[:MAX_BODY_BYTES].decode("utf-8", "replace")
        except Exception:  # noqa: BLE001 - error body is best-effort
            text = ""
        finally:
            error.close()
        hdrs: dict[str, str] = {}
        try:
            hdrs = {str(k).lower(): str(v) for k, v in (error.headers or {}).items()}
        except Exception:  # noqa: BLE001
            hdrs = {}
        return error.code, text, hdrs
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        reason = getattr(error, "reason", error)
        raise ApiError(f"network error reaching {urllib.parse.urlsplit(url).netloc}: {reason}") from error


def _call(url: str, method: str = "GET", body: bytes | None = None,
          headers: dict[str, str] | None = None,
          timeout: float = REQUEST_TIMEOUT_S) -> tuple[int, str]:
    """HTTP call returning (status, body). HTTP errors return their status;
    transport failures raise ApiError(status=0). Bodies are size-gated."""
    status, text, _ = _call_ex(url, method, body, headers, timeout)
    return status, text


def retry_after_seconds(headers: dict[str, str], default: float = 2.0,
                        cap: float = 30.0) -> float:
    """Parse Retry-After (seconds or HTTP-date); clamp to a usable range."""
    raw = str((headers or {}).get("retry-after") or "").strip()
    value = 0.0
    if raw:
        try:
            value = float(raw)
        except ValueError:
            try:
                when = email.utils.parsedate_to_datetime(raw)
                if when.tzinfo is None:
                    when = when.replace(tzinfo=UTC)
                value = (when - datetime.now(UTC)).total_seconds()
            except (TypeError, ValueError, OverflowError):
                value = 0.0
    if value <= 0:
        value = default
    return max(1.0, min(cap, value))


def _call_rate_limited(url: str, method: str = "GET", body: bytes | None = None,
                       headers: dict[str, str] | None = None,
                       timeout: float = REQUEST_TIMEOUT_S,
                       attempts: int = 2) -> tuple[int, str]:
    """Call an inboxes.com endpoint, honoring HTTP 429 Retry-After sleeps."""
    status, text = 0, ""
    for attempt in range(max(1, attempts)):
        status, text, hdrs = _call_ex(url, method, body, headers, timeout)
        if status != 429 or attempt + 1 >= attempts:
            break
        time.sleep(retry_after_seconds(hdrs, default=2.0, cap=20.0))
    return status, text


def _json_or_fail(status: int, raw: str, what: str) -> Any:
    try:
        return json.loads(raw)
    except ValueError as error:
        raise ApiError(f"{what} returned HTTP {status} with non-JSON body: "
                       f"{raw[:160]!r}", status, raw[:400]) from error


def _prompt(progress: Callable[[str], None] | None, message: str) -> None:
    if progress is not None:
        try:
            progress(message)
        except Exception:  # noqa: BLE001 - logging must never break a run
            pass


# --------------------------------------------------------------------------- #
# Names, addresses, validation
# --------------------------------------------------------------------------- #


def normalize_zone_name(raw: str, suffix: str = ZONE_SUFFIX) -> str:
    """'mymail' -> 'mymail.<suffix>'; full FQDNs are validated as-is."""
    text = str(raw or "").strip().lower()
    text = re.sub(r"^https?://", "", text).split("/", 1)[0].strip(".")
    if not text:
        raise ValueError("Enter a domain label or full domain name")
    suffix = str(suffix or ZONE_SUFFIX).strip().lower().strip(".")
    if "." not in text:
        text = f"{text}.{suffix}"
    if len(text) > 253:
        raise ValueError("Domain name is longer than 253 characters")
    labels = text.split(".")
    if len(labels) < 2 or any(not LABEL_RE.match(label) for label in labels):
        raise ValueError(f"Invalid domain name: {text!r}")
    if labels[-1].isdigit():
        raise ValueError("Domain must end in a name, not a number")
    return text


def random_zone_name(suffix: str = ZONE_SUFFIX) -> str:
    suffix = str(suffix or ZONE_SUFFIX).strip().lower().strip(".")
    first = random.choice(string.ascii_lowercase)
    rest = "".join(secrets.choice(string.ascii_lowercase + string.digits)
                   for _ in range(LABEL_LEN - 1))
    return f"{first}{rest}.{suffix}"


def normalize_local(raw: str) -> str:
    local = str(raw or "").strip().lower()
    if not local or not LOCAL_RE.match(local) or ".." in local:
        raise ValueError("Local part must be 1-64 chars of a-z, 0-9, '.', '_' or '-'")
    return local


def mint_address(zone: str, local: str | None = None) -> str:
    zone = str(zone or "").strip().lower().strip(".")
    if local:
        return f"{normalize_local(local)}@{zone}"
    local = "".join(secrets.choice(string.ascii_lowercase + string.digits)
                    for _ in range(LOCAL_LEN))
    return f"{local}@{zone}"


def normalize_email(raw: str) -> str:
    email = str(raw or "").strip().lower()
    if not EMAIL_RE.match(email):
        raise ValueError(f"Invalid forwarding address: {raw!r}")
    return email


# --------------------------------------------------------------------------- #
# inboxes.com throwaway inbox + reader
# --------------------------------------------------------------------------- #


def new_inbox(timeout: float = 25.0, attempts: int = NEW_INBOX_ATTEMPTS) -> str:
    """Create a throwaway inboxes.com inbox; skip subdomain OAST canaries."""
    headers = {**INBOX_HEADERS, "Content-Type": "application/json"}
    last = ""
    for _ in range(max(1, attempts)):
        status, raw = _call_rate_limited(f"{INBOX_API}/inbox", "POST", b"{}", headers, timeout)
        if status not in (200, 201):
            raise ApiError(f"inboxes.com create inbox failed: HTTP {status} {raw[:200]}",
                           status, raw[:400])
        data = _json_or_fail(status, raw, "inboxes.com create inbox")
        address = str((data or {}).get("inbox", "")).strip().lower()
        if "@" not in address:
            raise ApiError(f"inboxes.com returned no address: {raw[:160]}", status, raw[:400])
        last = address
        domain = address.rsplit("@", 1)[1]
        if domain.count(".") == 1 and "oast." not in domain:
            return address
    if last:
        return last
    raise ApiError("inboxes.com returned no address")


def _visible(body: dict) -> str:
    text = (body.get("text") or "").strip()
    if text:
        return text
    raw = body.get("html") or ""
    flat = htmllib.unescape(TAG_RE.sub(" ", str(raw)))
    visible = WS_RE.sub(" ", flat).strip()
    if visible:
        return visible
    return str(body.get("ph") or "").strip()


def html_to_text(raw: str) -> str:
    flat = htmllib.unescape(TAG_RE.sub(" ", str(raw or "")))
    return WS_RE.sub(" ", flat).strip()


def _raw(body: dict) -> str:
    return ((body.get("text") or "") + "\n" + (body.get("html") or "")).lower()


def is_forward_email_message(body: dict) -> bool:
    """Forward Email's own onboarding notices, never the user's mail."""
    for key in ("f", "sf", "from", "sender"):
        value = body.get(key)
        if not isinstance(value, str):
            continue
        raw = value.strip().lower()
        if not raw:
            continue
        name, addr = email.utils.parseaddr(raw)
        address = (addr or "").strip().strip("<> ").lower()
        if not address and "@" in raw:
            address = raw.strip("<> ")
        display = name.strip().strip("\"'").strip().lower()
        if not display and "@" not in raw:
            display = raw.strip("\"'").strip()
        if display in FE_SENDER_NAMES or display.startswith("forward email"):
            return True
        if address == "forwardemail.net" or address.endswith("@forwardemail.net") \
                or address.endswith(".forwardemail.net"):
            return True
    subject = str(body.get("s") or "").strip().lower()
    if subject.startswith("forward email ") and "welcome aboard" in subject:
        return True
    return False


def _code_candidate(token: str) -> str | None:
    upper = token.upper()
    if len(upper) != 6 or not any(ch.isdigit() for ch in upper):
        return None
    if any(ch.isalpha() for ch in upper) and any(ch.isdigit() for ch in upper):
        return upper
    return upper if upper.isdigit() else None


def extract_code(body: dict, address: str | None = None) -> str | None:
    """Return a 6-character verification code (numeric or alphanumeric such as
    AB12C3) when the mail belongs to address. Without an address, pull the
    code from visible text, preferring the token right after a code keyword."""
    visible = _visible(body)
    code: str | None = None
    for hint in CODE_HINT_RE.finditer(visible):
        for match in CODE_RE.finditer(visible[hint.end():hint.end() + 120]):
            candidate = _code_candidate(match.group(1))
            if candidate:
                code = candidate
                break
        if code:
            break
    if code is None:
        for match in CODE_RE.finditer(visible):
            candidate = _code_candidate(match.group(1))
            if candidate:
                code = candidate
                break
    if code is None:
        return None
    if address is None:
        return code
    addr = address.strip().lower()
    local = addr.split("@", 1)[0]
    blob = _raw(body)
    addressed = addr in blob or (len(local) >= 8 and local in blob)
    sender = str(body.get("f") or body.get("sf") or "").lower()
    subject = str(body.get("s") or "").lower()
    special = "1min.ai" in sender and "password" in subject
    if not addressed and not special:
        return None
    return code


def _fmt_date(value: Any) -> str:
    if value is None or value == "":
        return ""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return str(value)
    if number > 1e12:
        number /= 1000.0
    try:
        return datetime.fromtimestamp(number, UTC).strftime("%Y-%m-%d %H:%M UTC")
    except (OverflowError, OSError, ValueError):
        return str(value)


def normalize_message(body: dict, inbox: str, uid: str = "") -> dict:
    sender = str(body.get("sf") or body.get("f") or "").strip()
    return {
        "uid": str(body.get("uid") or uid),
        "inbox": inbox,
        "from": sender,
        "to": str(body.get("ib") or inbox),
        "subject": str(body.get("s") or "(no subject)").strip(),
        "date": _fmt_date(body.get("cr") or body.get("r")),
        "text": str(body.get("text") or ""),
        "html": str(body.get("html") or ""),
        "preview": str(body.get("ph") or "").strip() or _visible(body)[:240],
        "attachments": body.get("at") if isinstance(body.get("at"), list) else [],
        "code": extract_code(body),
    }


def message_text(message: dict) -> str:
    text = str(message.get("text") or "").strip()
    if text:
        return text
    return html_to_text(str(message.get("html") or ""))


def _fetch_inbox_rows(inbox: str, timeout: float = REQUEST_TIMEOUT_S) -> list[dict]:
    inbox = normalize_email(inbox)
    url = f"{INBOX_API}/inbox/{urllib.parse.quote(inbox, safe='')}"
    status, raw = _call_rate_limited(url, headers=INBOX_HEADERS, timeout=timeout)
    if status != 200:
        raise ApiError(f"inboxes.com inbox {inbox}: HTTP {status} {raw[:200]}", status, raw[:400])
    data = _json_or_fail(status, raw, "inboxes.com inbox")
    rows = data.get("msgs") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        return []
    return [row for row in rows if isinstance(row, dict)]


def delete_messages(inbox: str, uids: list[str],
                    timeout: float = REQUEST_TIMEOUT_S) -> int:
    """Delete message uids from an inboxes.com inbox; returns unique count."""
    normalize_email(inbox)  # validate the mailbox identifier before the call
    wanted: list[str] = []
    for raw_uid in uids:
        uid = str(raw_uid or "").strip()
        if uid and len(uid) <= 256 and uid not in wanted:
            wanted.append(uid)
    if not wanted:
        return 0
    body = json.dumps({"ids": wanted}).encode("utf-8")
    headers = {**INBOX_HEADERS, "Content-Type": "application/json"}
    status, raw = _call_rate_limited(f"{INBOX_API}/message/", "DELETE", body, headers, timeout)
    if status not in (200, 204):
        raise ApiError(f"inboxes.com delete failed: HTTP {status} {raw[:200]}",
                       status, raw[:400])
    return len(wanted)


def clear_inbox(inbox: str, timeout: float = REQUEST_TIMEOUT_S) -> int:
    """Delete every message currently in one inboxes.com mailbox."""
    rows = _fetch_inbox_rows(inbox, timeout)
    uids = [str(row.get("uid") or "").strip() for row in rows]
    return delete_messages(inbox, [uid for uid in uids if uid], timeout)


def list_inbox(inbox: str, timeout: float = REQUEST_TIMEOUT_S) -> list[dict]:
    """Fetch inbox summaries, dropping Forward Email's own notices immediately."""
    inbox = normalize_email(inbox)
    rows = _fetch_inbox_rows(inbox, timeout)
    out: list[dict] = []
    drop: list[str] = []
    for row in rows:
        uid = str(row.get("uid") or "").strip()
        if not uid:
            continue
        if is_forward_email_message(row):
            drop.append(uid)
            continue
        out.append(normalize_message(row, inbox, uid))
    if drop:
        try:
            delete_messages(inbox, drop, timeout)
        except (ApiError, ValueError):
            # Still hide them from the reader; the next poll retries cleanup.
            pass
    # newest first; rows carry unix seconds in 'r' when present
    out.sort(key=lambda m: m.get("date") or "", reverse=True)
    return out


def get_message(uid: str, inbox: str, timeout: float = REQUEST_TIMEOUT_S) -> dict:
    uid = str(uid or "").strip()
    if not uid or len(uid) > 256:
        raise ValueError("Invalid message uid")
    url = f"{INBOX_API}/message/{urllib.parse.quote(uid, safe='')}"
    status, raw = _call_rate_limited(url, headers=INBOX_HEADERS, timeout=timeout)
    if status != 200:
        raise ApiError(f"inboxes.com message {uid}: HTTP {status} {raw[:200]}", status, raw[:400])
    data = _json_or_fail(status, raw, "inboxes.com message")
    if not isinstance(data, dict):
        raise ApiError("inboxes.com message response was not an object", status)
    if is_forward_email_message(data):
        try:
            delete_messages(inbox, [uid], timeout)
        except (ApiError, ValueError):
            pass
        raise MailFarmError("Forward Email notice was removed from the mailbox")
    return normalize_message(data, inbox, uid)


class InboxesReader:
    """Polls one inboxes.com inbox for a fresh 6-digit code."""

    def __init__(self, inbox: str, timeout: float = 25.0) -> None:
        self.inbox = normalize_email(inbox)
        self.timeout = timeout
        self._seen: set[str] = set()
        self._snapshot()

    def _snapshot(self) -> None:
        try:
            for message in list_inbox(self.inbox, self.timeout):
                self._seen.add(message["uid"])
        except Exception:  # noqa: BLE001 - snapshot is best-effort baseline
            pass

    def poll(self, address: str | None = None) -> str | None:
        try:
            rows = list_inbox(self.inbox, self.timeout)
        except Exception:  # noqa: BLE001 - retry on next poll
            return None
        target = address or self.inbox
        for row in reversed(rows):
            uid = row["uid"]
            if uid in self._seen:
                continue
            try:
                body = get_message(uid, self.inbox, self.timeout)
            except Exception:  # noqa: BLE001 - retry this message next poll
                continue
            code = extract_code(body, target)
            if code:
                self._seen.add(uid)
                return code
            # Only retire a message once it has real content; a freshly
            # delivered row can appear before its body is filled in.
            if body.get("text") or body.get("html") or body.get("preview"):
                self._seen.add(uid)
        return None


def wait_for_code(reader: InboxesReader, address: str, timeout: float = 180.0,
                  interval: float = 4.0,
                  stop: threading.Event | None = None) -> str:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        _check(stop)
        code = reader.poll(address)
        if code:
            return code
        if stop is not None:
            if stop.wait(interval):
                raise Stopped("stopped")
        else:
            time.sleep(interval)
    raise MailFarmError(f"no verification mail for {address} in {timeout:.0f}s")


# --------------------------------------------------------------------------- #
# dynv6 API + Forward Email
# --------------------------------------------------------------------------- #


class Dynv6API:
    def __init__(self, token: str, timeout: float = REQUEST_TIMEOUT_S) -> None:
        token = str(token or "").strip()
        if not token:
            raise MailFarmError("dynv6 token missing: save or import dynv6_account.json")
        self.token = token
        self.timeout = timeout

    def _req(self, path: str, method: str = "GET",
             body: dict | None = None) -> tuple[int, str]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Authorization": f"Bearer {self.token}",
                   "Accept": "application/json", "User-Agent": UA}
        if data is not None:
            headers["Content-Type"] = "application/json"
        return _call(DYNV6_API + path, method, data, headers, self.timeout)

    def _fail(self, status: int, raw: str, what: str) -> ApiError:
        if status in (401, 403):
            return ApiError("dynv6 rejected the API token (HTTP "
                            f"{status}). Refresh dynv6_account.json.", status, raw[:400])
        return ApiError(f"dynv6 {what} failed: HTTP {status} {raw[:240]}", status, raw[:400])

    def list_zones(self) -> list[dict]:
        status, raw = self._req("/zones")
        if status != 200:
            raise self._fail(status, raw, "list zones")
        data = _json_or_fail(status, raw, "dynv6 list zones")
        if not isinstance(data, list):
            raise ApiError("dynv6 list zones returned a non-list payload", status)
        return [row for row in data if isinstance(row, dict) and row.get("name")]

    def get_zone(self, name: str) -> dict | None:
        status, raw = self._req(f"/zones/by-name/{urllib.parse.quote(name, safe='')}")
        if status == 404:
            return None
        if status != 200:
            raise self._fail(status, raw, f"lookup {name}")
        data = _json_or_fail(status, raw, f"dynv6 lookup {name}")
        return data if isinstance(data, dict) else None

    def create_zone(self, name: str) -> dict:
        status, raw = self._req("/zones", "POST", {"name": name})
        if status not in (200, 201):
            raise self._fail(status, raw, f"create zone {name}")
        data = _json_or_fail(status, raw, f"dynv6 create zone {name}")
        if not isinstance(data, dict) or not data.get("id"):
            raise ApiError(f"dynv6 create zone {name} returned no id: {raw[:200]}", status)
        return data

    def delete_zone(self, zone_id: int) -> None:
        status, raw = self._req(f"/zones/{int(zone_id)}", "DELETE")
        if status not in (200, 204, 404):
            raise self._fail(status, raw, f"delete zone {zone_id}")

    def list_records(self, zone_id: int) -> list[dict]:
        status, raw = self._req(f"/zones/{int(zone_id)}/records")
        if status != 200:
            raise self._fail(status, raw, f"list records for zone {zone_id}")
        data = _json_or_fail(status, raw, "dynv6 list records")
        if not isinstance(data, list):
            raise ApiError("dynv6 list records returned a non-list payload", status)
        return [row for row in data if isinstance(row, dict)]

    def add_record(self, zone_id: int, record: dict) -> dict:
        status, raw = self._req(f"/zones/{int(zone_id)}/records", "POST", record)
        if status not in (200, 201):
            raise self._fail(status, raw, f"add {record.get('type')} record for zone {zone_id}")
        data = _json_or_fail(status, raw, "dynv6 add record")
        return data if isinstance(data, dict) else {}

    def delete_record(self, zone_id: int, record_id: int) -> None:
        status, raw = self._req(f"/zones/{int(zone_id)}/records/{int(record_id)}", "DELETE")
        if status not in (200, 204, 404):
            raise self._fail(status, raw, f"delete record {record_id}")

    def configure_zone(self, zone_id: int, forward_to: str,
                       mailboxes: dict | None = None, *,
                       catch_all: bool = True) -> None:
        """Idempotently publish Forward Email MX + forward-email TXT at root.

        ``mailboxes`` maps full address -> dedicated inboxes.com inbox;
        non-default destinations get their own ``local:box`` alias record.
        """
        wanted_txts = _forward_txt_wants(forward_to, mailboxes, catch_all=catch_all)
        wanted_set = set(wanted_txts)
        existing = self.list_records(zone_id)

        def at_root(rec: dict) -> bool:
            name = str(rec.get("name") or "").strip().lower().rstrip(".")
            return name in ("", "@")

        mx_by_data: set[str] = set()
        have_txts: set[str] = set()
        for rec in existing:
            if not at_root(rec):
                continue
            rtype = str(rec.get("type") or "").upper()
            data = str(rec.get("data") or "").strip().lower()
            rid = rec.get("id")
            if rtype == "MX":
                if data.rstrip(".") in {h.rstrip(".") for h in MX_RECORDS}:
                    mx_by_data.add(data.rstrip("."))
                elif rid is not None:
                    # A stale MX would black-hole mail; drop it before adding ours.
                    self.delete_record(zone_id, rid)
            elif rtype == "TXT" and data.startswith(FE_TXT_PREFIX):
                normalized = data.strip('"').replace('" "', "").lower()
                if normalized in wanted_set:
                    have_txts.add(normalized)
                elif rid is not None:
                    self.delete_record(zone_id, rid)
        for host in MX_RECORDS:
            if host.rstrip(".") not in mx_by_data:
                self.add_record(zone_id, {"name": "", "type": "MX",
                                          "data": host, "priority": 0})
        for wanted_txt in wanted_txts:
            if wanted_txt not in have_txts:
                self.add_record(zone_id, {"name": "", "type": "TXT", "data": wanted_txt})


# --------------------------------------------------------------------------- #
# ddnss API + automatic account (the only provider used by freeclaude)
# --------------------------------------------------------------------------- #


def provider_for_suffix(suffix: str) -> str:
    """'dynv6' for dynv6.net; this bundled build uses 'ddnss' for everything else."""
    name = str(suffix or "").strip().lower().strip(".")
    if name == DYNV6_ZONE_SUFFIX or name.endswith("." + DYNV6_ZONE_SUFFIX):
        return "dynv6"
    return "ddnss"


def zone_provider(zone: str) -> str:
    """'dynv6' for legacy dynv6.net zones, else 'ddnss' (DNSHE is disabled)."""
    name = str(zone or "").strip().lower().rstrip(".")
    if name == DYNV6_ZONE_SUFFIX or name.endswith("." + DYNV6_ZONE_SUFFIX):
        return "dynv6"
    return "ddnss"


def ddnss_suffix_for(zone: str) -> str:
    name = str(zone or "").strip().lower().rstrip(".")
    for suffix in sorted(DDNSS_ZONE_SUFFIXES, key=len, reverse=True):
        if name == suffix or name.endswith("." + suffix):
            return suffix
    parts = name.split(".")
    return ".".join(parts[-2:]) if len(parts) >= 2 else name


def dnshe_root_for(zone: str) -> str:
    name = str(zone or "").strip().lower().rstrip(".")
    for root in sorted(DNSHE_ROOT_SUFFIXES, key=len, reverse=True):
        if name == root or name.endswith("." + root):
            return root
    return ""


class DdnssAPI:
    """ddnss.de REST client using the better-auth session cookie."""

    def __init__(self, session_token: str = "",
                 timeout: float = REQUEST_TIMEOUT_S) -> None:
        self._session = str(session_token or "").strip()
        self.timeout = timeout
        self.seen_account_id = ""

    def _headers(self, with_body: bool = False) -> dict[str, str]:
        headers = {"Accept": "application/json", "Origin": DDNSS_WEB,
                   "Referer": DDNSS_WEB + "/app", "User-Agent": UA}
        if with_body:
            headers["Content-Type"] = "application/json"
        if self._session:
            headers["Cookie"] = f"{DDNSS_SESSION_COOKIE}={self._session}"
        return headers

    def _remember_cookie(self, headers: dict[str, str]) -> None:
        raw = str((headers or {}).get("set-cookie") or "")
        if not raw:
            return
        for chunk in raw.split(","):
            part = chunk.strip()
            prefix = DDNSS_SESSION_COOKIE + "="
            pos = part.find(prefix)
            if pos < 0:
                continue
            value = part[pos + len(prefix):].split(";", 1)[0].strip()
            if value:
                self._session = value
                return

    def request(self, path: str, method: str = "GET",
                body: dict | None = None) -> tuple[int, str]:
        url = path if path.startswith("http") else DDNSS_WEB + path
        data = json.dumps(body).encode("utf-8") if body is not None else None
        status, text, headers = _call_ex(
            url, method, data, self._headers(with_body=body is not None),
            self.timeout)
        self._remember_cookie(headers)
        return status, text

    @staticmethod
    def _fail(status: int, raw: str, what: str) -> ApiError:
        if status in (401, 403):
            return ApiError(
                f"ddnss rejected the session (HTTP {status}) while trying to "
                f"{what}; the saved login will be refreshed automatically.",
                status, raw[:400])
        detail = raw[:240]
        try:
            data = json.loads(raw)
            if isinstance(data, dict):
                detail = str(data.get("message") or data.get("code")
                              or data.get("error") or detail)
        except ValueError:
            pass
        return ApiError(f"ddnss {what} failed: HTTP {status} {detail}", status,
                        raw[:400])

    def _json(self, status: int, raw: str, what: str) -> Any:
        if status < 200 or status >= 300:
            raise self._fail(status, raw, what)
        if not raw.strip():
            return {}
        try:
            return json.loads(raw)
        except ValueError as error:
            raise ApiError(f"ddnss {what} returned a non-JSON body", status,
                           raw[:400]) from error

    def me(self) -> dict:
        status, raw = self.request("/api/v1/me")
        data = self._json(status, raw, "session check")
        return data if isinstance(data, dict) else {}

    def check(self) -> bool:
        if not self._session:
            return False
        status, raw = self.request("/api/v1/me")
        if status in (401, 403):
            return False
        if status != 200:
            raise self._fail(status, raw, "check session")
        return True

    def account(self, account_id: str) -> dict:
        data = self._json(*self.request(f"/api/v1/accounts/{account_id}"),
                          "account lookup")
        return data if isinstance(data, dict) else {}

    def create_account(self, name: str) -> dict:
        data = self._json(*self.request("/api/v1/accounts", "POST",
                                        {"name": name}), "create account")
        return data if isinstance(data, dict) else {}

    def zones(self) -> list[dict]:
        data = self._json(*self.request("/api/v1/zones"), "list zones")
        return [row for row in data if isinstance(row, dict)] if isinstance(data, list) else []

    def zone_id(self, suffix: str) -> int:
        wanted = str(suffix or "").strip().lower().strip(".")
        for row in self.zones():
            if str(row.get("name") or "").strip().lower() == wanted:
                try:
                    return int(row.get("id"))
                except (TypeError, ValueError):
                    break
        raise MailFarmError(f"ddnss does not offer the zone {wanted} to this account")

    def list_hosts(self, account_id: str) -> list[dict]:
        data = self._json(*self.request(f"/api/v1/accounts/{account_id}/hosts"),
                          "list hosts")
        if isinstance(data, dict):
            rows = data.get("items")
            if rows is None:
                rows = data.get("hosts")
        else:
            rows = data
        return [row for row in (rows or []) if isinstance(row, dict)]

    def create_host(self, account_id: str, label: str, zone: int,
                    ipv4: str = "192.0.2.1") -> dict:
        data = self._json(
            *self.request(f"/api/v1/accounts/{account_id}/hosts", "POST",
                          {"label": label, "zoneId": int(zone),
                           "ipv4": ipv4}),
            "create host")
        return data if isinstance(data, dict) else {}

    def get_host(self, account_id: str, host_id: str) -> dict:
        data = self._json(
            *self.request(f"/api/v1/accounts/{account_id}/hosts/{host_id}"),
            "read host")
        return data if isinstance(data, dict) else {}

    def patch_host(self, account_id: str, host_id: str,
                   payload: dict) -> dict:
        data = self._json(
            *self.request(f"/api/v1/accounts/{account_id}/hosts/{host_id}",
                          "PATCH", payload),
            "update host")
        return data if isinstance(data, dict) else {}

    def delete_host(self, account_id: str, host_id: str) -> None:
        status, raw = self.request(
            f"/api/v1/accounts/{account_id}/hosts/{host_id}", "DELETE")
        if status not in (200, 204, 404):
            raise self._fail(status, raw, f"delete host {host_id}")

    def configure_host(self, account_id: str, host_id: str, forward_to: str,
                       mailboxes: dict | None = None, *,
                       catch_all: bool = True) -> dict:
        """Publish Forward Email's MX and forward-email TXT on a ddnss host.

        Free hosts allow one MX and three TXT records; the reserved TEST-NET-1
        A record is published because that is the record shape verified to
        deliver Forward Email mail for ddnss.eu hosts, and no AAAA is
        published.  ddnss expects the host's current ``version`` as an
        optimistic lock, so retry once on a version conflict.
        """
        wanted_txts = _forward_txt_wants(forward_to, mailboxes, catch_all=catch_all)
        if len(wanted_txts) > DDNSS_FREE_TXT_PER_HOST:
            raise MailFarmError(
                "ddnss free hosts allow at most "
                f"{DDNSS_FREE_TXT_PER_HOST} forward-email TXT records "
                f"(needed {len(wanted_txts)}); use the catch-all address only")
        host = self.get_host(account_id, host_id)
        # Keep a published A record (reserved TEST-NET-1 address): this is the
        # exact record shape verified to deliver Forward Email mail for
        # ddnss.eu hosts.  No AAAA record is published.
        payload = {
            "mode": host.get("mode") or "address",
            "ipv4": host.get("ipv4") or "192.0.2.1",
            "ipv6": host.get("ipv6") or "",
            "publishIpv4": True,
            "publishIpv6": bool(host.get("ipv6")),
            "keepOtherFamily": True,
            "target": host.get("target") or "",
            "redirectType": host.get("redirectType"),
            "wildcard": bool(host.get("wildcard")),
            "mxEnabled": bool(wanted_txts),
            "mx": [{"priority": 10, "ipv4": None,
                    "host": "mx1.forwardemail.net"}],
            "txt": [{"acme": False, "value": value} for value in wanted_txts],
            "srvTemplateId": host.get("srvTemplateId"),
            "comment": host.get("comment") or "",
            "nsTarget": host.get("nsTarget"),
            "nsAdditional": host.get("nsAdditional") or [],
        }
        for attempt in range(2):
            body = dict(payload)
            body["expectedVersion"] = host.get("version")
            try:
                return self.patch_host(account_id, host_id, body)
            except ApiError as error:
                if error.status == 409 and attempt == 0:
                    host = self.get_host(account_id, host_id)
                    continue
                raise
        return host


# -- DNSHE API + automatic account (default provider) ----------------------- #


class DnsheAPI:
    """dnshe.com REST client using the account's API key/secret pair."""

    def __init__(self, api_key: str = "", api_secret: str = "",
                 timeout: float = REQUEST_TIMEOUT_S) -> None:
        self.api_key = str(api_key or "").strip()
        self.api_secret = str(api_secret or "").strip()
        self.timeout = timeout

    def _headers(self, with_body: bool = False) -> dict[str, str]:
        headers = {"Accept": "application/json", "User-Agent": UA}
        if self.api_key:
            headers["X-API-Key"] = self.api_key
        if self.api_secret:
            headers["X-API-Secret"] = self.api_secret
        if with_body:
            headers["Content-Type"] = "application/json"
        return headers

    def _request(self, endpoint: str, action: str | None = None, *,
                 params: dict | None = None, payload: dict | None = None,
                 method: str | None = None) -> Any:
        query: dict[str, str] = {"endpoint": endpoint}
        if action:
            query["action"] = action
        for key, value in (params or {}).items():
            if value is not None:
                query[key] = str(value)
        url = DNSHE_API + "&" + urllib.parse.urlencode(query)
        what = f"dnshe {endpoint}" + (f"/{action}" if action else "")
        if payload is not None:
            if method is None:
                method = "GET" if endpoint in ("quota",) else "POST"
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        else:
            body = None
            method = method or "GET"
        headers = self._headers(body is not None)
        status, raw, _hdrs = _call_ex(url, method, body, headers, self.timeout)
        if not raw.strip():
            raise ApiError(f"{what} returned HTTP {status} with an empty body",
                           status)
        try:
            data = json.loads(raw)
        except ValueError as error:
            raise ApiError(f"{what} returned HTTP {status} with a non-JSON body: "
                           f"{raw[:160]!r}", status, raw[:400]) from error
        if status >= 400 or (isinstance(data, dict) and data.get("success") is False):
            message = ""
            if isinstance(data, dict):
                message = str(data.get("message") or data.get("error") or "").strip()
            raise ApiError(f"{what} failed (HTTP {status}): "
                           f"{message or raw[:240]}", status, raw[:400])
        return data

    def list_zones(self) -> list[dict]:
        data = self._request("subdomains", "list")
        rows = data.get("subdomains") if isinstance(data, dict) else None
        return [row for row in (rows or []) if isinstance(row, dict)]

    def quota(self) -> dict:
        data = self._request("quota")
        quota = data.get("quota") if isinstance(data, dict) else None
        return quota if isinstance(quota, dict) else {}

    def create_zone(self, label: str, root: str) -> dict:
        data = self._request("subdomains", "create",
                             payload={"subdomain": label, "domain": root})
        zone = str(data.get("full_domain") or f"{label}.{root}").strip().lower()
        return {
            "id": str(data.get("subdomain_id") or data.get("id") or ""),
            "zone": zone,
            "root": root,
            "provider": "dnshe",
        }

    def get_zone(self, subdomain_id: str | int) -> dict:
        data = self._request("subdomains", "get",
                             params={"subdomain_id": subdomain_id})
        zone = data.get("subdomain") if isinstance(data, dict) else None
        return zone if isinstance(zone, dict) else {}

    def list_records(self, subdomain_id: str | int) -> list[dict]:
        data = self._request("dns_records", "list",
                             params={"subdomain_id": subdomain_id})
        rows = data.get("records") if isinstance(data, dict) else None
        return [row for row in (rows or []) if isinstance(row, dict)]

    def create_record(self, subdomain_id: str | int, rtype: str, content: str,
                      name: str = "@", ttl: int = DNSHE_RECORD_TTL,
                      priority: int | None = None) -> dict:
        payload: dict[str, Any] = {
            "subdomain_id": subdomain_id,
            "type": str(rtype).upper(),
            "name": name,
            "content": content,
            "ttl": int(ttl),
        }
        if priority is not None:
            payload["priority"] = int(priority)
        data = self._request("dns_records", "create", payload=payload)
        return data if isinstance(data, dict) else {}

    def delete_record(self, subdomain_id: str | int, record_id: object) -> None:
        self._request("dns_records", "delete",
                      payload={"subdomain_id": subdomain_id, "id": record_id})

    def delete_zone(self, subdomain_id: str | int) -> bool:
        """Delete a DNSHE subdomain when the service allows it.

        DNSHE's free plan currently rejects subdomain deletion (HTTP 403)
        even though its API reference lists the action; treat that as
        "not deleted remotely" instead of failing local cleanup.
        """
        try:
            self._request("subdomains", "delete",
                          payload={"subdomain_id": subdomain_id})
            return True
        except ApiError as error:
            if error.status in (403, 404, 405):
                return False
            raise

    def configure_zone(self, subdomain_id: str | int, forward_to: str,
                       mailboxes: dict | None = None, *,
                       catch_all: bool = True) -> None:
        """Publish Forward Email's MX/TXT (and a reserved A) on a DNSHE domain."""
        wanted_txts = _forward_txt_wants(forward_to, mailboxes,
                                         catch_all=catch_all)
        if len(wanted_txts) > DNSHE_TXT_PER_HOST:
            raise MailFarmError(
                "DNSHE domains allow at most "
                f"{DNSHE_TXT_PER_HOST} forward-email TXT records "
                f"(needed {len(wanted_txts)}); use the catch-all address only")
        wanted_txt_norm = {want.strip().lower() for want in wanted_txts}
        wanted_mx: dict[str, int] = {}
        for index, host in enumerate(MX_RECORDS):
            wanted_mx[host.rstrip(".").lower()] = 10 + 10 * index
        records = self.list_records(subdomain_id)
        have_txt: set[str] = set()
        have_mx: set[str] = set()
        have_apex_a = False
        for record in records:
            rtype = str(record.get("type") or "").upper()
            content = str(record.get("content") or "").strip()
            rid = record.get("id")
            if rtype == "A" and content == "192.0.2.1":
                have_apex_a = True
            elif rtype == "TXT" and content.startswith(FE_TXT_PREFIX):
                normalized = content.strip('"').replace('" "', "").strip().lower()
                if normalized in wanted_txt_norm:
                    have_txt.add(normalized)
                elif rid is not None:
                    self.delete_record(subdomain_id, rid)
            elif rtype == "MX":
                host = content.rstrip(".").lower()
                if host in wanted_mx:
                    have_mx.add(host)
                elif FE_MX_MATCH in host and rid is not None:
                    self.delete_record(subdomain_id, rid)
        if not have_apex_a:
            self.create_record(subdomain_id, "A", "192.0.2.1")
        for host, priority in wanted_mx.items():
            if host not in have_mx:
                self.create_record(subdomain_id, "MX", host, priority=priority)
        for wanted in wanted_txts:
            if wanted.strip().lower() not in have_txt:
                self.create_record(subdomain_id, "TXT", wanted)


# -- DNSHE account state + automatic signup -------------------------------- #


class _DnsheSession:
    """Cookie-keeping HTTP session for the DNSHE client area (stdlib only)."""

    def __init__(self, timeout: float = REQUEST_TIMEOUT_S) -> None:
        self.timeout = timeout
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self.jar))

    def call(self, url: str, method: str = "GET", form: dict | None = None,
             json_body: dict | None = None,
             headers: dict | None = None) -> tuple[int, str, str]:
        merged = {"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9"}
        if headers:
            merged.update(headers)
        data: bytes | None = None
        if form is not None:
            data = urllib.parse.urlencode(form).encode("utf-8")
            merged.setdefault("Content-Type",
                              "application/x-www-form-urlencoded")
        elif json_body is not None:
            data = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
            merged["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=merged,
                                     method=method)
        try:
            with self.opener.open(req, timeout=self.timeout) as resp:
                raw = resp.read(MAX_BODY_BYTES + 1)
                if len(raw) > MAX_BODY_BYTES:
                    raise ApiError(f"dnshe response exceeded "
                                   f"{MAX_BODY_BYTES} bytes", 0)
                return (resp.status, resp.geturl(),
                        raw.decode("utf-8", "replace"))
        except urllib.error.HTTPError as error:
            try:
                raw = error.read(MAX_BODY_BYTES + 1)
                text = raw[:MAX_BODY_BYTES].decode("utf-8", "replace")
            except Exception:  # noqa: BLE001 - error body is best-effort
                text = ""
            finally:
                error.close()
            return error.code, str(getattr(error, "url", url) or url), text
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            reason = getattr(error, "reason", error)
            raise ApiError(f"network error reaching {DNSHE_WEB}: {reason}") from error


def _dnshe_form_fields(page: str, form_id: str) -> dict[str, str]:
    """Extract the named inputs/select defaults from one HTML form."""
    match = re.search(
        rf'<form\b[^>]*\bid=["\']{re.escape(form_id)}["\'][^>]*>(.*?)</form>',
        page, re.S | re.I)
    if not match:
        return {}
    body = match.group(1)
    fields: dict[str, str] = {}
    for tag in re.findall(r"<input\b[^>]*>", body, re.I):
        name = re.search(r"""\bname=["']([^"']+)["']""", tag, re.I)
        if not name:
            continue
        kind = (re.search(r"""\btype=["']([^"']+)["']""", tag, re.I)
                or [None, "text"])[1].lower()
        if kind in ("submit", "button", "reset", "image", "file", "checkbox",
                    "radio"):
            continue
        value = re.search(r"""\bvalue=["']([^"']*)["']""", tag, re.I)
        fields[name.group(1)] = htmllib.unescape(value.group(1)) if value else ""
    for sel in re.findall(r"<select\b[^>]*>.*?</select>", body, re.S | re.I):
        name = re.search(r"""\bname=["']([^"']+)["']""", sel, re.I)
        if not name:
            continue
        options = re.findall(r"<option\b([^>]*)>(.*?)</option>", sel, re.S | re.I)
        chosen = ""
        first = ""
        for attrs, label in options:
            value_m = re.search(r"""\bvalue=["']([^"']*)["']""", attrs, re.I)
            value = htmllib.unescape(value_m.group(1)) if value_m else ""
            text = htmllib.unescape(re.sub(r"<[^>]+>", "", label)).strip()
            if not first:
                first = value or text
            if re.search(r"\bselected\b", attrs, re.I):
                chosen = value or text
                break
        fields[name.group(1)] = chosen or first
    return fields


def _dnshe_page_error(page: str) -> str:
    text = re.sub(r"<script\b.*?</script>|<style\b.*?</style>", " ", page,
                  flags=re.S | re.I)
    for pattern in (
            r'<div[^>]*class=["\'][^"\']*(?:alert-danger|alert-warning|error)[^"\']*["\'][^>]*>(.*?)</div>',
            r'<p[^>]*class=["\'][^"\']*text-danger[^"\']*["\'][^>]*>(.*?)</p>'):
        for match in re.finditer(pattern, text, re.S | re.I):
            message = htmllib.unescape(re.sub(r"<[^>]+>", " ", match.group(1)))
            message = re.sub(r"\s+", " ", message).strip()
            if message:
                return message[:240]
    plain = re.sub(r"\s+", " ", htmllib.unescape(re.sub(r"<[^>]+>", " ", text)))
    for phrase in ("incorrect", "invalid", "already", "error", "denied",
                   "required", "captcha"):
        idx = plain.lower().find(phrase)
        if idx != -1:
            return plain[max(0, idx - 60):idx + 180].strip()[:240]
    return ""


def _dnshe_create_console_key(session: _DnsheSession,
                              key_name: str = "MailFarm") -> dict:
    status, _url, page = session.call(
        DNSHE_WEB + "/index.php?m=domain_hub&view=api")
    if status != 200:
        raise MailFarmError(f"DNSHE API console returned HTTP {status}")
    match = re.search(r'window\.CF_MOD_CSRF\s*=\s*"([^"]+)"', page)
    if not match:
        raise MailFarmError("DNSHE sign-in did not reach the API console "
                            "(check the account credentials)")
    csrf = match.group(1)
    status, _url, body = session.call(
        DNSHE_WEB + "/index.php?m=domain_hub&action=ajax_create_api_key",
        "POST", json_body={"key_name": key_name, "ip_whitelist": ""},
        headers={"X-CSRF-Token": csrf, "X-Requested-With": "XMLHttpRequest",
                 "Referer": DNSHE_WEB + "/index.php?m=domain_hub&view=api",
                 "Accept": "application/json"})
    try:
        data = json.loads(body)
    except ValueError as error:
        raise MailFarmError(
            f"DNSHE API key creation returned HTTP {status} with a non-JSON "
            f"body: {body[:160]!r}") from error
    api_key = str(data.get("api_key") or "").strip()
    api_secret = str(data.get("api_secret") or "").strip()
    if status != 200 or not data.get("success") or not api_key or not api_secret:
        message = str(data.get("message") or data.get("error") or "").strip()
        raise MailFarmError("DNSHE API key creation failed: "
                            f"{message or body[:200]}")
    return {"api_key": api_key, "api_secret": api_secret}


def dnshe_console_login(email: str, password: str, *,
                        key_name: str = "MailFarm",
                        timeout: float = REQUEST_TIMEOUT_S) -> dict:
    """Sign in to the DNSHE client area and mint a fresh API key pair."""
    session = _DnsheSession(timeout)
    status, url, page = session.call(DNSHE_WEB + "/clientarea.php")
    if status != 200:
        raise MailFarmError(f"DNSHE login page returned HTTP {status}")
    fields = _dnshe_form_fields(page, "frmLogin")
    if not fields.get("token"):
        # An already-authenticated session can land straight in the client area.
        if ("clientarea.php" in url
                and not _dnshe_form_fields(page, "frmLogin")):
            return _dnshe_create_console_key(session, key_name)
        raise MailFarmError("DNSHE login form did not include a CSRF token")
    form = dict(fields)
    form.update({"username": email, "password": password,
                 "language": "english"})
    status, url, page = session.call(
        DNSHE_WEB + "/dologin.php?language=english", "POST", form=form,
        headers={"Referer": DNSHE_WEB + "/clientarea.php"})
    if ("clientarea.php" not in url
            or _dnshe_form_fields(page, "frmLogin")):
        message = _dnshe_page_error(page) or f"HTTP {status}"
        raise MailFarmError(f"DNSHE sign-in failed: {message}")
    return _dnshe_create_console_key(session, key_name)


def _dnshe_register_account(progress: Callable[[str], None] | None,
                            stop: threading.Event | None,
                            settings: Settings) -> dict:
    last = ""
    for attempt in range(2):
        _check(stop)
        _prompt(progress, "dnshe: creating a free account automatically")
        try:
            inbox = new_inbox(timeout=25.0)
            password = "Mf!" + secrets.token_urlsafe(12)
            username = "mf" + secrets.token_hex(4)
            first, last_name = "Owen", "Grant"
            session = _DnsheSession(settings.request_timeout_s)
            status, _url, page = session.call(
                DNSHE_WEB + "/register.php?language=english")
            if status != 200:
                raise MailFarmError(f"DNSHE signup page returned HTTP {status}")
            fields = _dnshe_form_fields(page, "frmCheckout")
            if not fields.get("token"):
                raise MailFarmError("DNSHE signup form did not include a CSRF token")
            form = dict(fields)
            for optional in ("companyname", "address1", "address2", "city",
                             "state", "postcode", "phonenumber"):
                form[optional] = ""
            form.update({
                "token": fields["token"], "email": inbox,
                "firstname": first, "lastname": last_name,
                "password": password, "password2": password,
                "accepttos": "on", "register": "true",
                "language": "english",
                "country": fields.get("country") or "US",
                "currency": fields.get("currency") or "1",
            })
            status, url, page = session.call(
                DNSHE_WEB + "/register.php?language=english", "POST", form=form,
                headers={"Referer": DNSHE_WEB + "/register.php?language=english"})
            if ("clientarea.php" not in url
                    or _dnshe_form_fields(page, "frmCheckout")):
                message = _dnshe_page_error(page) or f"HTTP {status}"
                raise MailFarmError(f"DNSHE signup failed: {message}")
            _check(stop)
            _prompt(progress, "dnshe: account created, enabling the API key")
            keys = _dnshe_create_console_key(session)
            account = {
                "provider": "dnshe", "email": inbox, "password": password,
                "username": username, "api_key": keys["api_key"],
                "api_secret": keys["api_secret"],
                "created_at": _now_iso(), "last_checked": _now_iso(),
            }
            API = DnsheAPI(account["api_key"], account["api_secret"],
                           settings.request_timeout_s)
            API.list_zones()  # prove the key works before saving it
            return account
        except Stopped:
            raise
        except Exception as error:  # noqa: BLE001 - retry a fresh signup
            last = str(error)[:240]
            _prompt(progress, f"dnshe signup attempt {attempt + 1} failed: {last}")
            if attempt == 0:
                if stop is not None:
                    if stop.wait(3.0):
                        raise Stopped("stopped")
                else:
                    time.sleep(3.0)
    raise MailFarmError(f"DNSHE automatic signup failed ({last or 'unknown error'})")


def dnshe_account_path(state_dir: Path) -> Path:
    return Path(state_dir) / "dnshe_account.json"


def read_dnshe_account(state_dir: Path) -> dict:
    return _read_json(dnshe_account_path(state_dir))


def save_dnshe_account(state_dir: Path, account: dict) -> None:
    _write_json(dnshe_account_path(state_dir), account)


def ensure_dnshe_account(state_dir: Path,
                         settings: Settings | None = None,
                         progress: Callable[[str], None] | None = None,
                         stop: threading.Event | None = None,
                         force: bool = False) -> dict:
    """Return a working DNSHE account, signing in or signing up as needed."""
    settings = settings or Settings.load(state_dir)
    account = read_dnshe_account(state_dir)
    api_key = str(account.get("api_key") or "").strip()
    api_secret = str(account.get("api_secret") or "").strip()
    if not force and api_key and api_secret:
        try:
            DnsheAPI(api_key, api_secret, settings.request_timeout_s).quota()
            return account
        except ApiError:
            pass  # fall through: re-login with the saved password
    email = str(account.get("email") or "").strip().lower()
    password = str(account.get("password") or "")
    if email and password:
        _prompt(progress, f"dnshe: signing in as {email}")
        try:
            keys = dnshe_console_login(email, password,
                                       timeout=settings.request_timeout_s)
            account.update(keys)
            account["provider"] = "dnshe"
            account["email"] = email
            account["password"] = password
            account["last_checked"] = _now_iso()
            save_dnshe_account(state_dir, account)
            _prompt(progress, f"dnshe account ready ({email})")
            return account
        except Exception as error:  # noqa: BLE001 - try a fresh signup
            _prompt(progress, f"dnshe: saved sign-in failed ({str(error)[:160]})")
    _prompt(progress, "dnshe: no usable account - creating one automatically")
    created = _dnshe_register_account(progress, stop, settings)
    save_dnshe_account(state_dir, created)
    _prompt(progress, f"dnshe account ready ({created['email']})")
    return created


def _dnshe_zone_id(api: DnsheAPI, zone: str) -> str:
    """Find the DNSHE subdomain id for a fully-qualified zone."""
    wanted = str(zone or "").strip().lower().rstrip(".")
    for row in api.list_zones():
        if str(row.get("full_domain") or "").strip().lower() == wanted:
            return str(row.get("id") or "")
    return ""


def dnshe_status(state_dir: Path, settings: Settings | None = None,
                 check: bool = False) -> dict:
    """Status blob for the MailFarm UI/API (no secrets)."""
    settings = settings or Settings.load(state_dir)
    account = read_dnshe_account(state_dir)
    api_key = str(account.get("api_key") or "").strip()
    api_secret = str(account.get("api_secret") or "").strip()
    linked = bool(api_key and api_secret)
    out: dict[str, Any] = {
        "ok": True, "provider": "dnshe", "defaultSuffix": DNSHE_ZONE_SUFFIX,
        "roots": list(DNSHE_ROOT_SUFFIXES), "hasKey": linked,
        "hasAccount": bool(linked or account.get("email")),
        "email": str(account.get("email") or "").strip(),
        "tokenValid": None, "domainsUsed": None,
        "domainsTotal": None, "domainsAvailable": None, "zones": [],
        "error": "",
    }
    if not linked or not check:
        return out
    try:
        api = DnsheAPI(api_key, api_secret, settings.request_timeout_s)
        quota = api.quota()
        zones = api.list_zones()
        out.update({
            "tokenValid": True,
            "domainsUsed": quota.get("used"),
            "domainsTotal": quota.get("total"),
            "domainsAvailable": quota.get("available"),
            "zones": [str(row.get("full_domain") or "") for row in zones],
        })
    except ApiError as error:
        out["tokenValid"] = False
        out["error"] = str(error)[:240]
    return out


# -- ddnss account state + automatic signup --------------------------------- #


def ddnss_account_path(state_dir: Path) -> Path:
    return Path(state_dir) / "ddnss_account.json"


def read_ddnss_account(state_dir: Path) -> dict:
    data = _read_json(ddnss_account_path(state_dir))
    if not isinstance(data, dict):
        return {}
    return data


def save_ddnss_account(state_dir: Path, account: dict) -> None:
    clean = {
        "provider": "ddnss",
        "email": str(account.get("email") or "").strip().lower(),
        "password": str(account.get("password") or ""),
        "token": str(account.get("token") or "").strip(),
        "account_id": str(account.get("account_id") or "").strip(),
        "account_name": str(account.get("account_name") or "").strip(),
        "pending": bool(account.get("pending")),
        "created_at": str(account.get("created_at")
                          or _read_json(ddnss_account_path(state_dir)).get("created_at")
                          or _now_iso()),
        "last_checked": str(account.get("last_checked") or ""),
    }
    _write_json(ddnss_account_path(state_dir), clean)


def _ddnss_cookie_from_headers(headers: dict[str, str]) -> str:
    raw = str((headers or {}).get("set-cookie") or "")
    if not raw:
        return ""
    prefix = DDNSS_SESSION_COOKIE + "="
    for chunk in raw.split(","):
        part = chunk.strip()
        pos = part.find(prefix)
        if pos < 0:
            continue
        value = part[pos + len(prefix):].split(";", 1)[0].strip()
        if value:
            return value
    return ""


def ddnss_login(email: str, password: str,
                timeout: float = REQUEST_TIMEOUT_S) -> tuple[int, str, str]:
    """Sign in with the saved ddnss email/password; return (status, cookie, body)."""
    body = json.dumps({"email": email, "password": password,
                       "rememberMe": True}).encode("utf-8")
    headers = {"Accept": "application/json", "Content-Type": "application/json",
               "Origin": DDNSS_WEB, "Referer": DDNSS_WEB + "/login",
               "User-Agent": UA}
    status, raw, hdrs = _call_ex(DDNSS_AUTH_API + "/sign-in/email", "POST",
                                 body, headers, timeout)
    return status, _ddnss_cookie_from_headers(hdrs), raw


# -- temp-mail.io helper: inbox for the ddnss signup confirmation link ------- #


def _ddnss_temp_mail_new(timeout: float = 25.0) -> dict:
    body = json.dumps({"min_name_length": 10, "max_name_length": 10}).encode("utf-8")
    status, raw = _call(DDNSS_TEMP_MAIL_API + "/email/new", "POST", body, {
        "Accept": "application/json", "Content-Type": "application/json",
        "Origin": "https://temp-mail.io", "Referer": "https://temp-mail.io/",
        "User-Agent": UA,
    }, timeout)
    if status not in (200, 201):
        raise ApiError(f"temp-mail.io inbox creation failed: HTTP {status} "
                       f"{raw[:160]}", status, raw[:400])
    data = _json_or_fail(status, raw, "temp-mail.io inbox creation")
    email = str((data or {}).get("email") or "").strip().lower()
    if "@" not in email:
        raise ApiError("temp-mail.io returned no inbox address", status, raw[:400])
    return data


def _ddnss_temp_mail_messages(email: str, timeout: float = 25.0) -> list[dict]:
    url = f"{DDNSS_TEMP_MAIL_API}/email/{urllib.parse.quote(email, safe='@')}/messages"
    try:
        status, raw = _call(url, headers={
            "Accept": "application/json", "Origin": "https://temp-mail.io",
            "Referer": "https://temp-mail.io/", "User-Agent": UA}, timeout=timeout)
    except ApiError:
        return []
    if status != 200:
        return []
    try:
        data = json.loads(raw)
    except ValueError:
        return []
    if isinstance(data, dict):
        data = data.get("messages") or []
    return [row for row in data if isinstance(row, dict)] if isinstance(data, list) else []


def _ddnss_confirm_link(messages: list[dict]) -> str:
    for row in messages:
        blob = " ".join(str(row.get(key) or "") for key in (
            "subject", "body_text", "body_html", "text", "html"))
        for raw in (blob, htmllib.unescape(blob)):
            match = DDNSS_SIGNUP_CONFIRM_RE.search(raw)
            if match:
                link = htmllib.unescape(match.group(0)).rstrip(").,;\"'")
                if link:
                    return link
    return ""


def _launch_ddnss_browser(pw) -> tuple[Any, str]:
    """Launch the first available headless Chromium browser.

    Installed Chrome/Edge are tried first so a frozen MailFarm build does not
    need to ship a ~150 MB browser; Playwright's own Chromium is the fallback
    when it has been installed (``playwright install chromium``).
    """
    errors: list[str] = []
    for channel in ("chrome", "msedge", None):
        kwargs: dict[str, Any] = {"headless": True}
        if channel:
            kwargs["channel"] = channel
        try:
            return pw.chromium.launch(**kwargs), (channel or "chromium")
        except Exception as error:  # noqa: BLE001 - try the next browser
            errors.append(f"{channel or 'chromium'}: {str(error)[:120]}")
    raise RuntimeError("no Chromium browser available (" + "; ".join(errors) + ")")


def _ddnss_signup_browser(email: str, password: str, name: str,
                          email_timeout: float = 150.0,
                          progress: Callable[[str], None] | None = None,
                          stop: threading.Event | None = None) -> dict:
    """Register a ddnss account in headless Chromium and confirm its e-mail.

    Returns {"ok": True, "session": cookie, "cookies": [...]} or
    {"ok": False, "error": "...", "code": "..."} - never raises for a form
    refusal, so the caller can retry or report the site's own reason.
    """
    _check(stop)
    _prompt(progress, f"ddnss: signing up {email} in headless Chromium")
    try:
        from playwright.sync_api import sync_playwright
    except Exception as error:  # noqa: BLE001 - optional dependency
        return {"ok": False, "code": "NO_BROWSER",
                "error": f"Playwright is unavailable: {error}"}
    outcome: dict = {"ok": False, "error": "signup did not start", "code": ""}
    browser = None
    try:
        with sync_playwright() as pw:
            browser, browser_label = _launch_ddnss_browser(pw)
            _prompt(progress, f"ddnss: signup form opened in {browser_label}")
            context = browser.new_context(locale="en-US",
                                          viewport={"width": 1366, "height": 900})
            page = context.new_page()
            signup_resp: dict = {}

            def on_response(resp) -> None:
                if "/api/auth/sign-up" in resp.url:
                    try:
                        signup_resp["status"] = resp.status
                        signup_resp["body"] = resp.text()[:600]
                    except Exception:  # noqa: BLE001
                        pass

            page.on("response", on_response)
            page.goto(DDNSS_WEB + "/register", wait_until="domcontentloaded",
                      timeout=60000)
            page.wait_for_selector("input[type=email]", timeout=30000)
            # Let the SPA hydrate before touching the controlled inputs;
            # filling earlier lets hydration reset the fields and the submit
            # silently posts nothing.
            page.wait_for_timeout(2500)
            page.locator("input[type=text]").first.fill(name)
            page.locator("input[type=email]").fill(email)
            page.locator("input[type=password]").fill(password)
            try:
                checkbox = page.locator("input[type=checkbox]").first
                if not checkbox.is_checked():
                    checkbox.check(timeout=5000)
            except Exception:  # noqa: BLE001 - checkbox might be pre-ticked
                try:
                    page.get_by_text("I accept the terms of use").first.click(timeout=5000)
                except Exception:  # noqa: BLE001
                    pass
            _check(stop)
            page.locator("button[type=submit]").first.click()
            deadline = time.time() + 45.0
            while time.time() < deadline and "status" not in signup_resp:
                if stop is not None and stop.is_set():
                    raise Stopped("stopped")
                page.wait_for_timeout(400)
            status = int(signup_resp.get("status") or 0)
            body = str(signup_resp.get("body") or "")
            if not status:
                try:
                    hint = page.inner_text("body")[:240].replace("\n", " | ")
                except Exception:  # noqa: BLE001
                    hint = ""
                outcome = {"ok": False, "code": "NO_RESPONSE",
                           "error": "ddnss signup form produced no response"
                                    + (f": {hint}" if hint else "")}
                return outcome
            if status != 200:
                code = ""
                message = body[:200]
                try:
                    data = json.loads(body)
                    if isinstance(data, dict):
                        code = str(data.get("code") or "")
                        message = str(data.get("message") or data.get("code") or message)
                except ValueError:
                    pass
                outcome = {"ok": False, "code": code or f"HTTP_{status or 'ERR'}",
                           "error": message or f"ddnss signup failed (HTTP {status})"}
                return outcome
            _prompt(progress, "ddnss: confirmation e-mail requested")

            link = ""
            mail_deadline = time.time() + max(30.0, float(email_timeout))
            while time.time() < mail_deadline and not link:
                _check(stop)
                link = _ddnss_confirm_link(_ddnss_temp_mail_messages(email))
                if link:
                    break
                if stop is not None:
                    if stop.wait(3.0):
                        raise Stopped("stopped")
                else:
                    time.sleep(3.0)
            if not link:
                outcome = {"ok": False, "code": "NO_CONFIRM_MAIL",
                           "error": "ddnss confirmation e-mail did not arrive"}
                return outcome
            _check(stop)
            page.goto(link, wait_until="domcontentloaded", timeout=60000)
            page.wait_for_timeout(4000)
            cookies = context.cookies()
            session = ""
            for cookie in cookies:
                if cookie.get("name") == DDNSS_SESSION_COOKIE and cookie.get("value"):
                    session = str(cookie.get("value"))
                    break
            final_url = str(page.url or "")
            if not session or "verify-email" in final_url:
                outcome = {"ok": False, "code": "UNVERIFIED",
                           "error": "ddnss e-mail confirmation did not finish"}
                return outcome
            outcome = {"ok": True, "session": session, "cookies": cookies,
                       "url": final_url}
            return outcome
    except Stopped:
        raise
    except Exception as error:  # noqa: BLE001 - browser/network failure
        return {"ok": False, "code": "BROWSER_ERROR",
                "error": f"ddnss signup browser failed: {str(error)[:200]}"}
    finally:
        try:
            if browser is not None:
                browser.close()
        except Exception:  # noqa: BLE001
            pass


def _register_ddnss_account(state_dir: Path,
                            progress: Callable[[str], None] | None = None,
                            stop: threading.Event | None = None,
                            settings: Settings | None = None) -> dict:
    """Create a fresh ddnss account on a temp-mail.io inbox and link it."""
    settings = settings or Settings.load(state_dir)
    last = ""
    for attempt in range(1, 4):
        _check(stop)
        try:
            mailbox = _ddnss_temp_mail_new()
        except Exception as error:  # noqa: BLE001
            last = str(error)[:200]
            _prompt(progress, f"ddnss: temp-mail.io inbox failed ({last}); retrying")
            time.sleep(2.0)
            continue
        email = str(mailbox.get("email") or "").strip().lower()
        password = _random_signup_password()
        result = _ddnss_signup_browser(
            email, password, "MailFarm",
            email_timeout=min(150.0, max(45.0, settings.signup_timeout_s)),
            progress=progress, stop=stop)
        if not result.get("ok"):
            last = str(result.get("error") or "signup failed")
            _prompt(progress, f"ddnss signup attempt {attempt} failed: {last}")
            if result.get("code") in ("NO_BROWSER", "NO_CONFIRM_MAIL"):
                break
            continue
        api = DdnssAPI(str(result.get("session") or ""),
                       settings.request_timeout_s)
        try:
            me = api.me()
            accounts = [row for row in (me.get("accounts") or [])
                        if isinstance(row, dict) and row.get("id")]
            if accounts:
                account_id = str(accounts[0].get("id"))
                account_name = str(accounts[0].get("name") or "")
            else:
                created = api.create_account(
                    "MailFarm " + secrets.token_hex(2))
                account_id = str(created.get("id") or "")
                account_name = str(created.get("name") or "MailFarm")
            if not account_id:
                raise MailFarmError("ddnss returned no account id")
            account = {"email": email, "password": password,
                       "token": api._session, "account_id": account_id,
                       "account_name": account_name, "pending": False,
                       "last_checked": _now_iso()}
            save_ddnss_account(state_dir, account)
            _prompt(progress, f"ddnss account ready ({email})")
            return account
        except Exception as error:  # noqa: BLE001 - retry a fresh signup
            last = str(error)[:200]
            _prompt(progress, f"ddnss account setup failed: {last}")
    raise MailFarmError(f"ddnss automatic signup failed ({last or 'unknown error'})")


def ensure_ddnss_account(state_dir: Path,
                         settings: Settings | None = None,
                         progress: Callable[[str], None] | None = None,
                         stop: threading.Event | None = None,
                         force: bool = False) -> dict:
    """Return a working ddnss account, re-login or signing up as needed."""
    settings = settings or Settings.load(state_dir)
    account = read_ddnss_account(state_dir)
    email = str(account.get("email") or "").strip().lower()
    password = str(account.get("password") or "")
    token = str(account.get("token") or "").strip()
    account_id = str(account.get("account_id") or "").strip()

    if not force and token and account_id:
        try:
            if DdnssAPI(token, settings.request_timeout_s).check():
                return {**account, "email": email, "password": password,
                        "token": token, "account_id": account_id}
        except ApiError:
            pass  # fall through: re-login with the saved password

    if email and password:
        _prompt(progress, f"ddnss: signing in as {email}")
        try:
            status, cookie, _ = ddnss_login(email, password,
                                            settings.request_timeout_s)
        except ApiError:
            status, cookie = 0, ""
        if status == 200 and cookie:
            api = DdnssAPI(cookie, settings.request_timeout_s)
            try:
                me = api.me()
                accounts = [row for row in (me.get("accounts") or [])
                            if isinstance(row, dict) and row.get("id")]
                if accounts:
                    account_id = str(accounts[0].get("id"))
                elif not account_id:
                    created = api.create_account(
                        "MailFarm " + secrets.token_hex(2))
                    account_id = str(created.get("id") or "")
                if account_id:
                    account = {"email": email, "password": password,
                               "token": api._session,
                               "account_id": account_id,
                               "account_name": str((accounts[0].get("name")
                                                    if accounts else "") or ""),
                               "pending": False, "last_checked": _now_iso()}
                    save_ddnss_account(state_dir, account)
                    return account
            except ApiError as error:
                _prompt(progress, f"ddnss: login worked but account lookup failed "
                                  f"({str(error)[:120]}); creating a new account")
    _prompt(progress, "ddnss: no usable account - creating one automatically")
    return _register_ddnss_account(state_dir, progress, stop, settings)


def ddnss_status(state_dir: Path, settings: Settings,
                 check: bool = False) -> dict:
    """Status blob for the MailFarm API (same fields the UI already reads)."""
    account = read_ddnss_account(state_dir)
    email = str(account.get("email") or "").strip()
    account_id = str(account.get("account_id") or "").strip()
    token = str(account.get("token") or "").strip()
    linked = bool(token and account_id)
    out: dict[str, Any] = {
        "ok": True,
        "provider": "ddnss",
        "defaultSuffix": DDNSS_ZONE_SUFFIX,
        "hasToken": linked,
        "hasAccount": bool(email or linked),
        "email": email,
        "pending": bool(account.get("pending")),
        "hasVoidcaptcha": bool(settings.voidcaptcha_key),
        "tokenValid": None,
        "accountId": account_id,
        "error": "",
    }
    if check and linked:
        try:
            api = DdnssAPI(token, settings.request_timeout_s)
            if not api.check():
                out["tokenValid"] = False
                out["hasToken"] = False
            else:
                acct = api.account(account_id)
                limits = acct.get("limits") if isinstance(acct, dict) else None
                if isinstance(limits, dict):
                    out["hostsUsed"] = limits.get("hostsUsed")
                    out["hostsLimit"] = limits.get("hosts")
                out["tokenValid"] = True
                out["accountName"] = str(acct.get("name") or "")
        except ApiError as error:
            out["error"] = str(error)[:220]
    return out


_DNS_STATUS_NAMES = {
    0: "NOERROR",
    1: "resolver error",
    2: "SERVFAIL",
    3: "NXDOMAIN",
    4: "NOTIMP",
    5: "REFUSED",
}


def _dns_status_name(status: int) -> str:
    try:
        code = int(status or 0)
    except (TypeError, ValueError):
        code = 1
    return _DNS_STATUS_NAMES.get(code, f"DNS error {code}")


def _doh(name: str, rtype: str, timeout: float = 20.0) -> tuple[int, list[dict]]:
    """Resolve via Google DNS-over-HTTPS, falling back to Cloudflare.

    Returns (rcode, answers). 0 is NOERROR, 2 SERVFAIL, 3 NXDOMAIN. Both
    resolvers are tried because fresh dynv6 zones often return SERVFAIL at one
    public resolver while the other already serves the records.
    """
    query = urllib.parse.urlencode({"name": name, "type": rtype})
    last_status = 1
    for base in (DOH_GOOGLE, DOH_CLOUDFLARE):
        try:
            status, raw = _call(f"{base}?{query}",
                                headers={"Accept": "application/json", "User-Agent": UA},
                                timeout=timeout)
        except ApiError:
            continue
        if status != 200:
            last_status = 1
            continue
        try:
            data = json.loads(raw)
        except ValueError:
            continue
        if not isinstance(data, dict):
            continue
        dns_status = int(data.get("Status", 1) or 0)
        answers = [a for a in (data.get("Answer") or []) if isinstance(a, dict)]
        if dns_status == 0 and answers:
            return 0, answers
        last_status = dns_status
    return last_status, []


def _forward_txt_wants(forward_to: str, mailboxes: dict | None = None, *,
                       catch_all: bool = True) -> list[str]:
    target = normalize_email(forward_to)
    wants: list[str] = []
    if catch_all:
        wants.append(f"{FE_TXT_PREFIX}{target}")
    for address, box in sorted((mailboxes or {}).items()):
        try:
            address = normalize_email(address)
            box = normalize_email(box)
        except ValueError:
            continue
        if box == target:
            continue
        local = address.split("@", 1)[0]
        wanted = f"{FE_TXT_PREFIX}{local}:{box}"
        if wanted not in wants:
            wants.append(wanted)
    return wants


def dns_probe(name: str, forward_to: str, mailboxes: dict | None = None, *,
              catch_all: bool = True) -> dict:
    """One DoH check for the records Forward Email needs, with diagnostics."""
    wanted = _forward_txt_wants(forward_to, mailboxes, catch_all=catch_all)
    mx_status, mx_answers = _doh(name, "MX")
    tx_status, tx_answers = _doh(name, "TXT")
    mx_ok = any(FE_MX_MATCH in str(a.get("data", "")).lower() for a in mx_answers)
    txts = [str(a.get("data", "")).strip('"').replace('" "', "").lower()
            for a in tx_answers]
    tx_ok = all(any(w in text for text in txts) for w in wanted)
    if mx_status == tx_status:
        resolver = _dns_status_name(mx_status)
    else:
        resolver = (f"MX {_dns_status_name(mx_status)}, "
                    f"TXT {_dns_status_name(tx_status)}")
    if resolver == "NOERROR" and not (mx_ok and tx_ok):
        resolver = "NOERROR (records not visible yet)"
    return {
        "mx_ok": bool(mx_ok),
        "txt_ok": bool(tx_ok),
        "noerror": bool(mx_status == 0 and tx_status == 0),
        "mx_status": mx_status,
        "txt_status": tx_status,
        "resolver": resolver,
    }


def dns_ready(name: str, forward_to: str, mailboxes: dict | None = None, *,
              catch_all: bool = True) -> tuple[bool, bool, bool]:
    probe = dns_probe(name, forward_to, mailboxes, catch_all=catch_all)
    return probe["mx_ok"], probe["txt_ok"], probe["noerror"]


def wait_for_dns(name: str, forward_to: str, timeout: float = DNS_TIMEOUT_S,
                 poll_s: float = DNS_POLL_S,
                 stop: threading.Event | None = None,
                 progress: Callable[[str], None] | None = None,
                 mailboxes: dict | None = None, *,
                 catch_all: bool = True) -> bool:
    """Wait until MX and every forward-email TXT answer publicly."""
    started = time.monotonic()
    deadline = started + max(0.0, float(timeout))
    last_note = 0.0
    while True:
        _check(stop)
        probe = dns_probe(name, forward_to, mailboxes, catch_all=catch_all)
        if probe["mx_ok"] and probe["txt_ok"]:
            return True
        now = time.monotonic()
        if now >= deadline:
            return False
        if progress and now - last_note >= 15.0:
            last_note = now
            progress(f"{name}: waiting for DNS (MX="
                     f"{'ok' if probe['mx_ok'] else 'pending'} TXT="
                     f"{'ok' if probe['txt_ok'] else 'pending'}, "
                     f"resolver {probe['resolver']}; "
                     f"{now - started:.0f}s/{float(timeout):.0f}s)")
        if stop is not None:
            if stop.wait(poll_s):
                raise Stopped("stopped")
        else:
            time.sleep(poll_s)


class ForwardEmailSession:
    """Web session cookies from fe_session.json (v1 API POST is paywalled)."""

    def __init__(self, cookies: list[dict], timeout: float = REQUEST_TIMEOUT_S) -> None:
        self.cookie = "; ".join(f"{c['name']}={c['value']}" for c in cookies)
        self.timeout = timeout

    def _req(self, path: str, method: str = "GET", data: bytes | None = None,
             accept: str = "text/html,application/json") -> tuple[int, str, str]:
        headers = {"User-Agent": UA, "Cookie": self.cookie, "Accept": accept}
        if data is not None:
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        if path.endswith("/new"):
            headers["Referer"] = FORWARDEMAIL + "/en/my-account/domains/new"
        req = urllib.request.Request(FORWARDEMAIL + path, data=data,
                                     headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read(MAX_BODY_BYTES + 1)
                if len(raw) > MAX_BODY_BYTES:
                    raise ApiError("Forward Email response exceeded body ceiling")
                return resp.status, raw.decode("utf-8", "replace"), resp.geturl()
        except urllib.error.HTTPError as error:
            try:
                text = error.read(MAX_BODY_BYTES).decode("utf-8", "replace")
            except Exception:  # noqa: BLE001
                text = ""
            finally:
                error.close()
            return error.code, text, FORWARDEMAIL + path
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            reason = getattr(error, "reason", error)
            raise ApiError(f"network error reaching Forward Email: {reason}") from error

    def check(self) -> None:
        status, raw, url = self._req("/en/my-account/domains")
        if status in (401, 403) or "login" in url.lower():
            raise MailFarmError("Forward Email session expired: import a fresh fe_session.json")
        if status >= 400:
            raise MailFarmError(f"Forward Email account check failed: HTTP {status}")

    def add_domain(self, name: str) -> None:
        body = urllib.parse.urlencode({"domain": name, "plan": FE_PLAN}).encode()
        status, raw, url = self._req("/en/my-account/domains/new", "POST", body)
        if status in (401, 403) or "login" in url.lower():
            raise MailFarmError("Forward Email session expired: import a fresh fe_session.json")
        if status >= 400:
            raise MailFarmError(f"Forward Email add {name} failed: HTTP {status} {raw[:240]}")
        if name.lower() not in url.lower() and name.lower() not in raw.lower():
            raise MailFarmError(f"Forward Email add {name} unconfirmed: {raw[:240]}")

    def verify_records(self, name: str, stop: threading.Event | None = None,
                       attempts: int = FE_VERIFY_ATTEMPTS,
                       wait_s: float = FE_VERIFY_WAIT_S,
                       progress: Callable[[str], None] | None = None) -> bool:
        path = f"/en/my-account/domains/{urllib.parse.quote(name, safe='')}/verify-records"
        for attempt in range(max(1, attempts)):
            _check(stop)
            status, raw, _ = self._req(path, "POST", data=b"", accept="application/json")
            if status == 200 and '"redirectTo"' in raw:
                return True
            if status in (401, 403):
                raise MailFarmError("Forward Email session expired: import a fresh fe_session.json")
            if attempt + 1 < attempts:
                if progress:
                    progress(f"{name}: Forward Email verification pending "
                             f"(attempt {attempt + 1}/{attempts})")
                if stop is not None:
                    if stop.wait(wait_s):
                        raise Stopped("stopped")
                else:
                    time.sleep(wait_s)
        return False


def dynv6_token(state_dir: Path) -> str:
    env = os.environ.get("MAILFARM_DYNV6_TOKEN", "").strip()
    if env:
        return env
    acct = _read_json(state_dir / "dynv6_account.json")
    return str(acct.get("token", "")).strip()


def save_dynv6_token(state_dir: Path, token: str, email: str = "") -> None:
    token = str(token or "").strip()
    if not token or any(ch.isspace() for ch in token) or len(token) > 512:
        raise ValueError("Token must be a non-empty single value")
    acct = _read_json(state_dir / "dynv6_account.json")
    acct["token"] = token
    if email:
        acct["email"] = email
    _write_json(state_dir / "dynv6_account.json", acct)


def forward_email_session(state_dir: Path) -> tuple[ForwardEmailSession | None, dict]:
    sess = _read_json(state_dir / "fe_session.json")
    cookies = sess.get("cookies")
    if not isinstance(cookies, list) or not cookies:
        return None, sess
    if not all(isinstance(c, dict) and c.get("name") and c.get("value") for c in cookies):
        return None, sess
    return ForwardEmailSession(cookies), sess


# --------------------------------------------------------------------------- #
# Registry (state_dir/domains.json)
# --------------------------------------------------------------------------- #

_REGISTRY_LOCK = threading.RLock()


def load_registry(state_dir: Path) -> dict[str, dict]:
    with _REGISTRY_LOCK:
        data = _read_json(state_dir / "domains.json")
    out: dict[str, dict] = {}
    for zone, row in data.items():
        if isinstance(zone, str) and isinstance(row, dict):
            out[zone] = row
    return out


def save_registry(state_dir: Path, data: dict[str, dict]) -> None:
    with _REGISTRY_LOCK:
        _write_json(state_dir / "domains.json", data)


def set_blocked(state_dir: Path, zone: str, blocked: bool) -> dict:
    """Toggle the rotator's blocked verdict; blocked domains never mint."""
    zone = str(zone or "").strip().lower()
    with _REGISTRY_LOCK:
        registry = load_registry(state_dir)
        entry = registry.get(zone)
        if entry is None:
            raise MailFarmError(f"{zone} is not in the MailFarm registry")
        entry["verdict"] = "blocked" if blocked else "live"
        entry["last_checked"] = _now_iso()
        if not blocked:
            entry["last_error"] = ""
        registry[zone] = entry
        save_registry(state_dir, registry)
        return entry


def _now_iso() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%d %H:%M:%S UTC")


def _upsert(state_dir: Path, zone: str, entry: dict) -> None:
    with _REGISTRY_LOCK:
        registry = load_registry(state_dir)
        registry[zone] = entry
        save_registry(state_dir, registry)


def _update_error(state_dir: Path, zone: str, error: str) -> dict | None:
    with _REGISTRY_LOCK:
        registry = load_registry(state_dir)
        entry = registry.get(zone)
        if entry is None:
            return None
        entry["verdict"] = "error"
        entry["last_error"] = str(error)[:600]
        entry["last_checked"] = _now_iso()
        registry[zone] = entry
        save_registry(state_dir, registry)
        return entry


def _is_resumable_entry(entry: dict | None) -> bool:
    if not isinstance(entry, dict):
        return False
    if entry.get("verdict") not in ("pending", "error"):
        return False
    if entry.get("kind") not in (None, "", "inboxes", "external"):
        return False
    return bool(str(entry.get("inbox") or "").strip())


def resumable_domains(state_dir: Path) -> list[str]:
    """Pending/errored domains that can be retried without minting a new one.

    Newest first so a retry usually picks the zone the operator just watched
    fail, instead of leaving it orphaned next to an older abandoned attempt.
    """
    registry = load_registry(state_dir)
    rows = [(zone, entry) for zone, entry in registry.items()
            if _is_resumable_entry(entry)]
    rows.sort(key=lambda item: (str(item[1].get("created_at") or ""),
                                str(item[0])), reverse=True)
    return [zone for zone, _ in rows]


def address_mailboxes(entry: dict | None) -> dict[str, str]:
    """Per-address inboxes.com inbox map (full address -> inbox)."""
    raw = (entry or {}).get("mailboxes")
    out: dict[str, str] = {}
    if not isinstance(raw, dict):
        return out
    for address, inbox in raw.items():
        try:
            addr = normalize_email(str(address))
            box = normalize_email(str(inbox))
        except ValueError:
            continue
        out[addr] = box
    return out


def address_inbox(entry: dict | None, address: str) -> str:
    """The inbox that receives one address; falls back to the domain inbox."""
    entry = entry or {}
    try:
        addr = normalize_email(str(address or ""))
    except ValueError:
        addr = ""
    box = address_mailboxes(entry).get(addr)
    if box:
        return box
    return str(entry.get("inbox") or "").strip().lower()


def add_address(state_dir: Path, zone: str, local: str | None = None,
                settings: Settings | None = None,
                stop: threading.Event | None = None) -> str:
    """Mint an address and give it a dedicated inboxes.com inbox + DNS alias."""
    settings = settings or Settings.load(state_dir)
    zone = str(zone or "").strip().lower()
    with _REGISTRY_LOCK:
        registry = load_registry(state_dir)
        entry = registry.get(zone)
        if entry is None:
            raise MailFarmError(f"{zone} is not in the MailFarm registry")
        if entry.get("verdict") == "blocked":
            raise MailFarmError(f"{zone} is marked blocked — unblock it on the Domains tab first")
        used = [str(a).lower() for a in (entry.get("addresses") or [])]
        address = ""
        for _ in range(5):
            address = mint_address(zone, local)
            if address not in used:
                break
        else:
            raise MailFarmError("Could not mint a unique address; try again")
        dedicated = (_readable_inboxes(entry)
                     and not address_mailboxes(entry).get(address))
    try:
        box = new_inbox(settings.request_timeout_s) if dedicated else ""
    except MailFarmError:
        raise
    _check(stop)
    with _REGISTRY_LOCK:
        registry = load_registry(state_dir)
        entry = registry.get(zone)
        if entry is None:
            raise MailFarmError(f"{zone} is not in the MailFarm registry")
        used = [str(a).lower() for a in (entry.get("addresses") or [])]
        if address in used:
            raise MailFarmError(f"{address} already exists; try again")
        used.append(address)
        entry["addresses"] = used
        entry["used"] = len(used)
        entry.setdefault("created_at", _now_iso())
        if box:
            mailboxes = address_mailboxes(entry)
            mailboxes[address] = box
            entry["mailboxes"] = mailboxes
        if box and entry.get("inbox"):
            provider = str(entry.get("provider") or zone_provider(zone))
            try:
                if provider == "dnshe":
                    account = ensure_dnshe_account(state_dir, settings,
                                                   progress=None, stop=stop)
                    api = DnsheAPI(str(account.get("api_key") or ""),
                                   str(account.get("api_secret") or ""),
                                   settings.request_timeout_s)
                    zone_id = str(entry.get("id") or "").strip()
                    if not zone_id:
                        zone_id = _dnshe_zone_id(api, zone)
                        if zone_id:
                            entry["id"] = zone_id
                    if not zone_id:
                        raise MailFarmError(f"{zone} is not on DNSHE; "
                                            "cannot publish the alias record")
                    api.configure_zone(zone_id, str(entry["inbox"]),
                                       address_mailboxes(entry))
                elif provider == "ddnss":
                    account = ensure_ddnss_account(state_dir, settings,
                                                   progress=None, stop=stop)
                    host_id = entry.get("id")
                    if not host_id:
                        raise MailFarmError(f"{zone} is not on ddnss; "
                                            "cannot publish the alias record")
                    api = DdnssAPI(str(account.get("token") or ""),
                                   settings.request_timeout_s)
                    api.configure_host(str(account.get("account_id") or ""),
                                       str(host_id), str(entry["inbox"]),
                                       address_mailboxes(entry))
                else:
                    token = dynv6_token(state_dir)
                    if token:
                        client = Dynv6API(token, settings.request_timeout_s)
                        zone_id = entry.get("id")
                        if not zone_id:
                            found = client.get_zone(zone)
                            if found and found.get("id"):
                                zone_id = int(found["id"])
                                entry["id"] = zone_id
                        if not zone_id:
                            raise MailFarmError(f"{zone} is not on dynv6; "
                                                "cannot publish the alias record")
                        client.configure_zone(int(zone_id), str(entry["inbox"]),
                                              address_mailboxes(entry))
            except MailFarmError as error:
                raise MailFarmError(
                    f"{zone}: alias DNS update failed for {address}: {error}") from error
        registry[zone] = entry
        save_registry(state_dir, registry)
        return address


def _readable_inboxes(entry: dict) -> bool:
    return entry.get("kind") == "inboxes" and bool(entry.get("inbox"))


# --------------------------------------------------------------------------- #
# Provisioning + verification + deletion
# --------------------------------------------------------------------------- #


def primary_address(zone: str, entry: dict | None = None) -> str:
    """Default address shown/copied for a domain: first minted one, else
    <label>@<zone> (the catch-all TXT accepts any local part)."""
    zone = str(zone or "").strip().lower()
    addresses = (entry or {}).get("addresses") or []
    if addresses:
        return str(addresses[0])
    local = zone.split(".", 1)[0]
    try:
        local = normalize_local(local)
    except ValueError:
        local = "".join(secrets.choice(string.ascii_lowercase + string.digits)
                        for _ in range(LOCAL_LEN))
    return f"{local}@{zone}"


def _require_creds(state_dir: Path, settings: Settings,
                   progress: Callable[[str], None] | None = None,
                   stop: threading.Event | None = None
                   ) -> tuple[str, ForwardEmailSession | None]:
    """dynv6 token (created automatically when absent) plus the optional
    Forward Email dashboard session. Forwarding itself is configured purely
    through DNS (MX + forward-email= TXT), so no Forward Email account is
    required for a brand-new user."""
    token = ensure_dynv6_token(state_dir, settings, progress=progress, stop=stop)
    fe, _ = forward_email_session(state_dir)
    if fe is not None:
        fe.timeout = settings.request_timeout_s
    return token, fe


def _forward_email_sync(zone: str, fe: ForwardEmailSession | None, settings: Settings,
                        progress: Callable[[str], None] | None = None,
                        stop: threading.Event | None = None,
                        add: bool | str = "auto") -> str:
    """Best-effort listing of *zone* in the Forward Email dashboard.

    Delivery does not depend on this: Forward Email's free plan is configured
    entirely by the MX records plus the ``forward-email=`` TXT record already
    published in the zone. Only the dashboard bookkeeping (which needs a
    logged-in web session) is optional, so failures are notes, not errors.

    *add* is ``True`` when the zone is newly created here (list it first),
    ``False`` to only re-verify an existing listing, or ``"auto"`` to verify
    and add the listing only when it is not known yet."""
    if fe is None:
        return "skipped: no Forward Email session (DNS-only forwarding)"
    try:
        _check(stop)
        fe.check()
        verified = False if add is True else fe.verify_records(
            zone, stop=stop, attempts=settings.fe_verify_attempts,
            wait_s=settings.fe_verify_wait_s, progress=progress)
        if not verified:
            if add is True or add == "auto":
                fe.add_domain(zone)
                verified = fe.verify_records(
                    zone, stop=stop, attempts=settings.fe_verify_attempts,
                    wait_s=settings.fe_verify_wait_s, progress=progress)
        if not verified:
            raise MailFarmError("record verification did not complete")
    except Stopped:
        raise
    except Exception as error:  # noqa: BLE001 - optional dashboard convenience
        note = str(error).replace("Forward Email ", "")[:200]
        _prompt(progress, f"{zone}: Forward Email dashboard sync skipped ({note}) — "
                          "DNS forwarding is active")
        return f"skipped: {note}"
    _prompt(progress, f"{zone}: Forward Email dashboard synced")
    return "verified"


def _refresh_zone_records(state_dir: Path, zone: str, entry: dict,
                          settings: Settings,
                          progress: Callable[[str], None] | None = None,
                          stop: threading.Event | None = None) -> str:
    """Idempotently re-publish MX/TXT for an existing registry entry.

    Best effort: a missing provider session or a transient API error is
    reported as a note instead of aborting DNS verification, because the
    records are usually already published and only slow to appear at public
    resolvers.
    """
    provider = str(entry.get("provider") or zone_provider(zone))
    inbox = str(entry.get("inbox") or "").strip()
    try:
        normalize_email(inbox)
    except ValueError as error:
        return f"skipped: invalid inbox ({error})"

    if provider == "dnshe":
        account = read_dnshe_account(state_dir)
        if not (account.get("api_key") and account.get("api_secret")):
            return "skipped: no DNSHE account (DNS-only check)"
        zone_id = str(entry.get("id") or "").strip()
        try:
            _check(stop)
            api = DnsheAPI(str(account.get("api_key") or ""),
                           str(account.get("api_secret") or ""),
                           settings.request_timeout_s)
            if not zone_id:
                zone_id = _dnshe_zone_id(api, zone)
                if zone_id:
                    entry["id"] = zone_id
                    _upsert(state_dir, zone, entry)
            if not zone_id:
                return "skipped: DNSHE domain id unknown"
            api.configure_zone(zone_id, inbox, address_mailboxes(entry))
            _prompt(progress, f"{zone}: MX + forward-email TXT ensured")
            return "refreshed"
        except Stopped:
            raise
        except Exception as error:  # noqa: BLE001 - DNS check still useful
            note = str(error).replace("\n", " ")[:200]
            _prompt(progress, f"{zone}: could not refresh DNSHE records ({note}); "
                              "checking public DNS anyway")
            return f"failed: {note}"

    if provider == "ddnss":
        account = read_ddnss_account(state_dir)
        if not (account.get("email") and account.get("password")):
            return "skipped: no ddnss account (DNS-only check)"
        host_id = str(entry.get("id") or "").strip()
        if not host_id:
            return "skipped: ddnss host id unknown"
        try:
            _check(stop)
            account = ensure_ddnss_account(
                state_dir, settings, progress=None, stop=stop)
            api = DdnssAPI(account.get("token", ""),
                           settings.request_timeout_s)
            api.configure_host(str(account.get("account_id") or ""), host_id,
                               inbox, address_mailboxes(entry))
            _prompt(progress, f"{zone}: MX + forward-email TXT ensured")
            return "refreshed"
        except Stopped:
            raise
        except Exception as error:  # noqa: BLE001 - DNS check still useful
            note = str(error).replace("\n", " ")[:200]
            _prompt(progress, f"{zone}: could not refresh ddnss records ({note}); "
                              "checking public DNS anyway")
            return f"failed: {note}"

    token = dynv6_token(state_dir)
    if not token:
        return "skipped: no dynv6 API key (DNS-only check)"
    zone_id = entry.get("id")
    try:
        _check(stop)
        client = Dynv6API(token, settings.request_timeout_s)
        if not zone_id:
            found = client.get_zone(zone)
            if found and found.get("id"):
                zone_id = int(found["id"])
                entry["id"] = zone_id
                _upsert(state_dir, zone, entry)
        if not zone_id:
            return "skipped: zone id unknown"
        client.configure_zone(int(zone_id), inbox, address_mailboxes(entry))
        _prompt(progress, f"{zone}: MX + forward-email TXT ensured")
        return "refreshed"
    except Stopped:
        raise
    except Exception as error:  # noqa: BLE001 - DNS check still useful without it
        note = str(error).replace("\n", " ")[:200]
        _prompt(progress, f"{zone}: could not refresh dynv6 records ({note}); "
                          "checking public DNS anyway")
        return f"failed: {note}"


def provision_domain(state_dir: Path, zone_input: str, target: str | None = None,
                     progress: Callable[[str], None] | None = None,
                     stop: threading.Event | None = None,
                     settings: Settings | None = None) -> dict:
    """Create zone + inbox (unless target given) + DNS and mark it live.

    target=None creates a fresh inboxes.com throwaway inbox; target=address
    forwards to an address the operator already owns. Forwarding is configured
    in DNS (MX + ``forward-email=`` TXT); a valid Forward Email dashboard
    session is used only to mirror the domain there and is never required.
    """
    settings = settings or Settings.load(state_dir)
    seed_state_dir(state_dir)
    zone = ""
    stage = "validate"
    zone = normalize_zone_name(zone_input, settings.base_suffix)
    existing = load_registry(state_dir).get(zone)
    if existing is not None:
        verdict = str(existing.get("verdict") or "unknown")
        if _is_resumable_entry(existing):
            _prompt(progress, f"{zone}: reusing existing domain (verdict: {verdict})")
            return verify_domain(state_dir, zone, progress=progress, stop=stop,
                                 settings=settings)
        raise MailFarmError(f"{zone} is already in the registry (verdict: {verdict})")
    provider = zone_provider(zone)
    suffix = ""
    if provider == "dnshe":
        suffix = dnshe_root_for(zone)
        label = zone[:-(len(suffix) + 1)] if suffix and zone.endswith("." + suffix) else ""
        if not suffix or suffix not in DNSHE_ROOT_SUFFIXES:
            raise MailFarmError(
                f"{zone}: DNSHE hosts must end in one of "
                f"{', '.join(DNSHE_ROOT_SUFFIXES)}")
        if not label or "." in label or not LABEL_RE.match(label):
            raise MailFarmError(
                f"{zone}: DNSHE names use a single label under {suffix} "
                f"(for example {random_zone_name(suffix)})")
    elif provider == "ddnss":
        suffix = ddnss_suffix_for(zone)
        if suffix not in DDNSS_ZONE_SUFFIXES:
            raise MailFarmError(
                f"{zone}: ddnss cannot host .{suffix}; use a label under "
                f"{DDNSS_ZONE_SUFFIX} (for example shop.{DDNSS_ZONE_SUFFIX})")
        label = zone[:-(len(suffix) + 1)] if zone.endswith("." + suffix) else ""
        if not label or "." in label or not LABEL_RE.match(label):
            raise MailFarmError(
                f"{zone}: ddnss hosts use a single label under {suffix} "
                f"(for example shop.{suffix})")
    else:
        suffix = DYNV6_ZONE_SUFFIX
    try:
        _check(stop)
        fe, _ = forward_email_session(state_dir)
        if fe is not None:
            fe.timeout = settings.request_timeout_s
        if provider == "dnshe":
            account = ensure_dnshe_account(state_dir, settings, progress, stop)
            api = DnsheAPI(str(account.get("api_key") or ""),
                           str(account.get("api_secret") or ""),
                           settings.request_timeout_s)
        elif provider == "ddnss":
            account = ensure_ddnss_account(state_dir, settings, progress, stop)
            api = DdnssAPI(str(account.get("token") or ""),
                           settings.request_timeout_s)
            account_id = str(account.get("account_id") or "")
        else:
            token, fe = _require_creds(state_dir, settings, progress, stop)
        _check(stop)

        stage = "target"
        if target:
            inbox = normalize_email(target)
            readable = False
        else:
            _check(stop)
            inbox = new_inbox(settings.request_timeout_s)
            readable = True
        _prompt(progress, f"hidden relay inbox: {inbox} (Forward Email delivers into it)")

        if provider == "dnshe":
            stage = "DNSHE domain"
            _check(stop)
            try:
                created = api.create_zone(label, suffix)
            except ApiError as error:
                detail = str(error).lower()
                if "quota" in detail or "limit" in detail:
                    raise MailFarmError(
                        f"DNSHE free-domain quota is full for this account: {error}. "
                        "Delete one at my.dnshe.com or switch the base suffix to "
                        f"{DDNSS_ZONE_SUFFIX} in Settings") from error
                if "exist" in detail or "taken" in detail or error.status == 409:
                    raise MailFarmError(
                        f"{zone} is not available on DNSHE; pick another label") from error
                raise MailFarmError(f"DNSHE rejected {zone}: {error}") from error
            host_id = str(created.get("id") or "").strip()
            if not host_id:
                raise MailFarmError("DNSHE created the subdomain but returned no id")
            _prompt(progress, f"{zone}: DNSHE domain created (id {host_id})")
            entry_host = host_id
        elif provider == "ddnss":
            stage = "ddnss host"
            _check(stop)
            try:
                zone_id = api.zone_id(suffix)
            except ApiError as error:
                if error.status in (401, 403):
                    raise MailFarmError(
                        "ddnss session was rejected while creating the host; "
                        "refresh the MailFarm account and retry") from error
                raise
            try:
                created = api.create_host(account_id, label, zone_id)
            except ApiError as error:
                detail = str(error).lower()
                if ("host_limit" in detail or "host limit" in detail
                        or ("limit" in detail and error.status == 422)):
                    _prompt(progress,
                            "ddnss account is full (5 hosts) — creating a fresh ddnss account")
                    try:
                        account = _register_ddnss_account(
                            state_dir, progress, stop, settings)
                    except Exception as rotate_error:  # noqa: BLE001
                        raise MailFarmError(
                            f"ddnss rejected {zone} because the account is at its "
                            f"5-host limit, and creating a fresh ddnss account failed: "
                            f"{rotate_error}") from error
                    api = DdnssAPI(str(account.get("token") or ""),
                                   settings.request_timeout_s)
                    account_id = str(account.get("account_id") or "")
                    zone_id = api.zone_id(suffix)
                    try:
                        created = api.create_host(account_id, label, zone_id)
                    except ApiError as retry_error:
                        detail = str(retry_error).lower()
                        if retry_error.status == 409 or "exist" in detail or "taken" in detail:
                            raise MailFarmError(
                                f"{zone} already exists on ddnss; pick another label "
                                "or delete it in ddnss first") from retry_error
                        raise MailFarmError(
                            f"ddnss rejected {zone} even after rotating to a fresh "
                            f"account: {retry_error}") from retry_error
                elif error.status == 409 or "exist" in detail or "taken" in detail:
                    raise MailFarmError(
                        f"{zone} already exists on ddnss; pick another label "
                        "or delete it in ddnss first") from error
                else:
                    raise MailFarmError(f"ddnss rejected {zone}: {error}") from error
            host_id = str(created.get("id") or "").strip()
            if not host_id:
                raise MailFarmError("ddnss created the host but returned no id")
            _prompt(progress, f"{zone}: ddnss host created in zone {suffix}")
            entry_host: Any = host_id
        else:
            stage = "dynv6 zone"
            client = Dynv6API(token, settings.request_timeout_s)
            _check(stop)
            try:
                created = client.create_zone(zone)
            except ApiError as error:
                if error.status == 409:
                    raise MailFarmError(f"{zone} already exists on dynv6; pick another label "
                                        "or delete it in dynv6 first") from error
                if error.status == 422:
                    raise MailFarmError(f"dynv6 rejected {zone} as a zone name "
                                        f"(use a label under {settings.base_suffix})") from error
                raise
            zone_id = int(created.get("id") or 0)
            if not zone_id:
                raise MailFarmError("dynv6 created the zone but returned no id")
            _prompt(progress, f"{zone}: zone {zone_id} created")
            entry_host = zone_id

        # Persist a pending row immediately: from here on a crash leaves a
        # visible, retryable record instead of an orphaned zone.
        primary = mint_address(zone, zone.split(".", 1)[0]) if readable else ""
        mailboxes = {primary: inbox} if primary else {}
        entry = {
            "kind": "inboxes" if readable else "external",
            "inbox": inbox,
            "verdict": "pending",
            "used": 1 if primary else 0,
            "addresses": [primary] if primary else [],
            "mailboxes": mailboxes,
            "id": entry_host,
            "provider": provider,
            "zone_suffix": suffix,
            "created_at": _now_iso(),
            "last_error": "",
            "base_suffix": suffix,
        }
        _upsert(state_dir, zone, entry)

        if provider == "dnshe":
            stage = "DNSHE records"
            _check(stop)
            api.configure_zone(str(entry_host), inbox, mailboxes)
            _prompt(progress, f"{zone}: MX + forward-email TXT set")
        elif provider == "ddnss":
            stage = "ddnss records"
            _check(stop)
            api.configure_host(account_id, host_id, inbox, mailboxes)
            _prompt(progress, f"{zone}: MX + forward-email TXT set")
        else:
            stage = "dynv6 records"
            _check(stop)
            client.configure_zone(int(entry_host), inbox, mailboxes)
            _prompt(progress, f"{zone}: MX + forward-email TXT set")

        stage = "DNS"
        if not wait_for_dns(zone, inbox, timeout=settings.dns_timeout_s,
                            poll_s=settings.dns_poll_s, stop=stop, progress=progress,
                            mailboxes=mailboxes):
            raise MailFarmError(
                f"{zone}: DNS did not expose MX/TXT in "
                f"{settings.dns_timeout_s:.0f}s (new {provider} zones can take "
                f"several minutes to propagate; retry reuses this domain and address)")
        _prompt(progress, f"{zone}: DNS live (MX + forward-email TXT visible)")

        entry["forward_email_sync"] = _forward_email_sync(
            zone, fe, settings, progress=progress, stop=stop, add=True)
        _check(stop)

        entry["verdict"] = "live"
        entry["last_checked"] = _now_iso()
        _upsert(state_dir, zone, entry)
        _prompt(progress, f"{zone}: registered and live · address {primary}"
                          if primary else f"{zone}: registered and live")
        return entry
    except Stopped as error:
        if zone and zone in load_registry(state_dir):
            _update_error(state_dir, zone, "stopped before completion")
        raise Stopped(str(error)) from error
    except Exception as error:
        if zone:
            entry = _update_error(state_dir, zone, f"{stage}: {error}")
            if entry is not None:
                raise ProvisionError(f"{stage}: {error}", zone, stage) from error
        raise


def verify_domain(state_dir: Path, zone: str,
                  progress: Callable[[str], None] | None = None,
                  stop: threading.Event | None = None,
                  settings: Settings | None = None,
                  dns_timeout: float | None = None) -> dict:
    """Re-check DNS for a managed zone and update its verdict.

    Existing MX/TXT are re-published idempotently when a dynv6 API key is
    available, then public DNS is polled. Nothing here creates a new zone or
    inbox, so retrying a slow dynv6 domain keeps the same records and address.
    A valid Forward Email dashboard session is re-synced along the way when
    present; it is optional because forwarding is configured in DNS."""
    settings = settings or Settings.load(state_dir)
    seed_state_dir(state_dir)
    zone = str(zone or "").strip().lower()
    registry = load_registry(state_dir)
    entry = registry.get(zone)
    if entry is None:
        raise MailFarmError(f"{zone} is not in the MailFarm registry")
    if entry.get("verdict") == "blocked":
        raise MailFarmError(f"{zone} is marked blocked — unblock it before verifying")
    inbox = str(entry.get("inbox") or "").strip()
    try:
        normalize_email(inbox)
    except ValueError as error:
        raise MailFarmError(f"{zone}: registry entry has no valid inbox") from error

    # Mark pending while the retry runs. Keep the previous last_error until
    # the outcome is known so the UI can explain what is being retried.
    entry["verdict"] = "pending"
    entry["last_checked"] = _now_iso()
    _upsert(state_dir, zone, entry)
    try:
        _check(stop)
        _refresh_zone_records(state_dir, zone, entry, settings,
                              progress=progress, stop=stop)
        timeout = (settings.dns_timeout_s if dns_timeout is None
                   else max(0.0, float(dns_timeout)))
        mailboxes = address_mailboxes(entry)
        if timeout > 0:
            ok = wait_for_dns(zone, inbox, timeout=timeout, poll_s=settings.dns_poll_s,
                              stop=stop, progress=progress, mailboxes=mailboxes)
            probe = None if ok else dns_probe(zone, inbox, mailboxes)
        else:
            probe = dns_probe(zone, inbox, mailboxes)
            ok = probe["mx_ok"] and probe["txt_ok"]
        if not ok:
            if probe is None:
                probe = dns_probe(zone, inbox, mailboxes)
            waited = f"after {timeout:.0f}s" if timeout > 0 else "on immediate check"
            raise MailFarmError(
                f"{zone}: DNS not visible yet (MX="
                f"{'ok' if probe['mx_ok'] else 'pending'}, TXT="
                f"{'ok' if probe['txt_ok'] else 'pending'}, "
                f"resolver {probe['resolver']}; {waited})")
        if progress:
            progress(f"{zone}: DNS live")
        _check(stop)
        fe, _ = forward_email_session(state_dir)
        if fe is not None:
            fe.timeout = settings.request_timeout_s
        entry["forward_email_sync"] = _forward_email_sync(
            zone, fe, settings, progress=progress, stop=stop)
        entry["verdict"] = "live"
        entry["last_error"] = ""
        entry["last_checked"] = _now_iso()
        _upsert(state_dir, zone, entry)
        if progress:
            progress(f"{zone}: verified live")
        return entry
    except Stopped:
        current = load_registry(state_dir).get(zone)
        if current is not None:
            current["last_error"] = "stopped before completion"
            current["last_checked"] = _now_iso()
            _upsert(state_dir, zone, current)
        raise
    except Exception as error:
        _update_error(state_dir, zone, str(error))
        raise


def resume_domain(state_dir: Path, zone: str,
                  progress: Callable[[str], None] | None = None,
                  stop: threading.Event | None = None,
                  settings: Settings | None = None,
                  dns_timeout: float | None = None) -> dict:
    """Retry an existing pending/errored domain without creating anything new.

    Alias of verify_domain with an explicit registry check so callers can
    distinguish a missing zone (which must be provisioned) from a retry.
    """
    zone = str(zone or "").strip().lower()
    entry = load_registry(state_dir).get(zone)
    if entry is None:
        raise MailFarmError(f"{zone} is not in the MailFarm registry")
    if entry.get("verdict") == "live":
        return entry
    if not _is_resumable_entry(entry):
        verdict = entry.get("verdict") or "unknown"
        raise MailFarmError(f"{zone} cannot be resumed (verdict: {verdict})")
    return verify_domain(state_dir, zone, progress=progress, stop=stop,
                         settings=settings, dns_timeout=dns_timeout)


def delete_domain(state_dir: Path, zone: str, remove_remote: bool = False,
                  settings: Settings | None = None) -> None:
    """Remove a domain from the registry; optionally delete its remote zone."""
    settings = settings or Settings.load(state_dir)
    zone = str(zone or "").strip().lower()
    registry = load_registry(state_dir)
    entry = registry.get(zone)
    if entry is None:
        raise MailFarmError(f"{zone} is not in the MailFarm registry")
    if remove_remote and entry.get("id"):
        provider = str(entry.get("provider") or zone_provider(zone))
        if provider == "dnshe":
            account = read_dnshe_account(state_dir)
            if account.get("api_key") and account.get("api_secret"):
                DnsheAPI(str(account["api_key"]), str(account["api_secret"]),
                         settings.request_timeout_s).delete_zone(str(entry["id"]))
        elif provider == "ddnss":
            account = read_ddnss_account(state_dir)
            if account.get("token") and account.get("account_id"):
                DdnssAPI(account["token"], settings.request_timeout_s).delete_host(
                    str(account["account_id"]), str(entry["id"]))
        else:
            token = dynv6_token(state_dir)
            if token:
                Dynv6API(token, settings.request_timeout_s).delete_zone(int(entry["id"]))
    with _REGISTRY_LOCK:
        registry = load_registry(state_dir)
        registry.pop(zone, None)
        save_registry(state_dir, registry)


def import_existing_zone(state_dir: Path, zone: str, zone_id: int,
                         target: str | None = None,
                         progress: Callable[[str], None] | None = None,
                         stop: threading.Event | None = None,
                         settings: Settings | None = None) -> dict:
    """Attach email routing to a zone that already exists on dynv6."""
    settings = settings or Settings.load(state_dir)
    seed_state_dir(state_dir)
    zone = normalize_zone_name(zone, settings.base_suffix)
    if zone in load_registry(state_dir):
        raise MailFarmError(f"{zone} is already in the registry")
    token, fe = _require_creds(state_dir, settings, progress, stop)
    _check(stop)
    if target:
        inbox = normalize_email(target)
        readable = False
    else:
        inbox = new_inbox(settings.request_timeout_s)
        readable = True
    client = Dynv6API(token, settings.request_timeout_s)
    _check(stop)
    primary = mint_address(zone, zone.split(".", 1)[0]) if readable else ""
    mailboxes = {primary: inbox} if primary else {}
    client.configure_zone(int(zone_id), inbox, mailboxes)
    if progress:
        progress(f"{zone}: MX + forward-email TXT set")
    entry = {
        "kind": "inboxes" if readable else "external",
        "inbox": inbox,
        "verdict": "pending",
        "used": 1 if primary else 0,
        "addresses": [primary] if primary else [],
        "mailboxes": mailboxes,
        "id": int(zone_id),
        "created_at": _now_iso(),
        "last_error": "",
        "base_suffix": settings.base_suffix,
    }
    _upsert(state_dir, zone, entry)
    try:
        if not wait_for_dns(zone, inbox, timeout=settings.dns_timeout_s,
                            poll_s=settings.dns_poll_s, stop=stop, progress=progress,
                            mailboxes=mailboxes):
            raise MailFarmError(f"{zone}: DNS did not expose MX/TXT")
        entry["forward_email_sync"] = _forward_email_sync(
            zone, fe, settings, progress=progress, stop=stop, add=True)
        entry["verdict"] = "live"
        entry["last_checked"] = _now_iso()
        _upsert(state_dir, zone, entry)
        return entry
    except Stopped:
        _update_error(state_dir, zone, "stopped before completion")
        raise
    except Exception as error:
        _update_error(state_dir, zone, str(error))
        raise


def test_dynv6(state_dir: Path, settings: Settings | None = None) -> list[dict]:
    settings = settings or Settings.load(state_dir)
    token = dynv6_token(state_dir)
    if not token:
        raise MailFarmError("dynv6 token missing: save or import dynv6_account.json")
    return Dynv6API(token, settings.request_timeout_s).list_zones()


def test_forward_email(state_dir: Path, settings: Settings | None = None) -> None:
    settings = settings or Settings.load(state_dir)
    fe, _ = forward_email_session(state_dir)
    if fe is None:
        raise MailFarmError("Forward Email session missing: import fe_session.json")
    fe.timeout = settings.request_timeout_s
    fe.check()

# --------------------------------------------------------------------------- #
# Auto dynv6 account: detect missing/dead token, sign up + confirm + mint key
# --------------------------------------------------------------------------- #

DYNV6_WEB = "https://dynv6.com"
SIGNUP_CONFIRM_RE = re.compile(
    r"https://dynv6\.com/users/confirmation\?confirmation_token=[A-Za-z0-9_-]+")
SIGNUP_FALLBACK_DOMAINS = (
    "chapsmail.com", "clowmail.com", "blondmail.com", "dropjar.com",
    "replyloop.com", "temptami.com", "guysmail.com", "tupmail.com",
    "vomoto.com", "getmule.com", "tafmail.com", "fivermail.com",
    "inboxbear.com", "getnada.com", "robot-mail.com", "givmail.com",
    "getairmail.com",
)


class _Dynv6Web:
    """Cookie session against dynv6.com's Rails web forms (CSRF aware)."""

    def __init__(self, timeout: float = REQUEST_TIMEOUT_S) -> None:
        self.timeout = timeout
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self.jar))

    def call(self, path: str, method: str = "GET", data: dict[str, str] | None = None,
             referer: str | None = None) -> tuple[int, str, str]:
        url = DYNV6_WEB + path
        body = urllib.parse.urlencode(data).encode("utf-8") if data is not None else None
        headers = {"User-Agent": UA, "Accept": "text/html,application/xhtml+xml"}
        if body is not None:
            headers["Content-Type"] = "application/x-www-form-urlencoded"
            headers["Referer"] = DYNV6_WEB + (referer or path)
        request = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                raw = response.read(MAX_BODY_BYTES + 1)
                if len(raw) > MAX_BODY_BYTES:
                    raise ApiError("dynv6 web response exceeded the body ceiling")
                return response.status, raw.decode("utf-8", "replace"), response.geturl()
        except urllib.error.HTTPError as error:
            try:
                raw = error.read(MAX_BODY_BYTES + 1)
            except Exception:  # noqa: BLE001
                raw = b""
            finally:
                error.close()
            return error.code, raw[:MAX_BODY_BYTES].decode("utf-8", "replace"), url
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            reason = getattr(error, "reason", error)
            raise ApiError(f"network error reaching dynv6.com: {reason}") from error

    def form_token(self, path: str) -> tuple[str, str]:
        status, html, _url = self.call(path)
        if status != 200:
            raise MailFarmError(f"dynv6 {path} returned HTTP {status}")
        match = re.search(r'name="authenticity_token"[^>]*value="([^"]+)"', html)
        if not match:
            raise MailFarmError(f"dynv6 {path} had no form CSRF token")
        return html, htmllib.unescape(match.group(1))


def _web_visible(html: str) -> str:
    return html_to_text(re.sub(r"<(script|style)\b.*?</\1>", " ", html, flags=re.S | re.I))


def _random_signup_password() -> str:
    alphabet = string.ascii_letters + string.digits
    return ("Dyn" + "".join(secrets.choice(alphabet) for _ in range(16)) + "!7")


def _signup_dynv6(email: str, password: str) -> str:
    """POST the signup form. Returns 'ok', 'invalid_email', 'taken' or raises."""
    web = _Dynv6Web()
    _html, csrf = web.form_token("/users/sign_up")
    status, body, url = web.call("/users", "POST", {
        "authenticity_token": csrf, "user[email]": email,
        "user[password]": password, "user[password_confirmation]": password,
        "user[locale]": "en", "commit": "Sign up",
    }, referer="/users/sign_up")
    visible = _web_visible(body).lower()
    if "email is invalid" in visible or "email is not valid" in visible:
        return "invalid_email"
    if "has already been taken" in visible:
        return "taken"
    if status in (200, 302, 303) and ("signed up successfully" in visible
                                      or "confirm your email" in visible):
        return "ok"
    if status >= 400:
        raise MailFarmError(f"dynv6 signup failed: HTTP {status} {visible[:200]}")
    problems = re.search(r"please review the problems below:?(.*?)(?:sign in|didn't receive)",
                         visible)
    detail = (problems.group(1) if problems else visible)[:220]
    raise MailFarmError(f"dynv6 signup was not accepted: {detail.strip()}")


def _candidate_signup_domains() -> list[str]:
    """dynv6's signup validator rejects most inboxes.com domains; chapsmail.com
    is the observed accepted one, so try it first."""
    priority = ["chapsmail.com", "clowmail.com", "blondmail.com", "dropjar.com",
                "replyloop.com", "temptami.com", "guysmail.com", "tupmail.com",
                "vomoto.com", "getmule.com", "tafmail.com"]
    domains: list[str] = []
    status, raw = _call(f"{INBOX_API}/domain", headers={"Accept": "application/json",
                                                       **INBOX_HEADERS})
    if status == 200:
        try:
            data = json.loads(raw)
            for row in data.get("domains", []):
                qdn = str((row or {}).get("qdn") or "").strip().lower()
                if qdn and "." in qdn and not qdn.endswith(".online"):
                    domains.append(qdn)
        except (ValueError, AttributeError):
            pass
    for name in SIGNUP_FALLBACK_DOMAINS:
        if name not in domains:
            domains.append(name)
    ordered = [name for name in priority if name in domains]
    ordered.extend(name for name in domains if name not in ordered)
    return ordered


def _save_dynv6_account(state_dir: Path, account: dict) -> None:
    current = _read_json(state_dir / "dynv6_account.json")
    current.update(account)
    _write_json(state_dir / "dynv6_account.json", current)


def _register_dynv6_account(state_dir: Path, progress: Callable[[str], None] | None,
                            stop: threading.Event | None) -> dict:
    """Create a dynv6 account on a throwaway inboxes.com address."""
    last = ""
    domains = _candidate_signup_domains()
    _prompt(progress, "dynv6 key missing — creating a dynv6 account automatically")
    for domain in domains:
        _check(stop)
        local = "".join(secrets.choice(string.ascii_lowercase + string.digits)
                        for _ in range(12))
        email = f"{local}@{domain}"
        password = _random_signup_password()
        result = _signup_dynv6(email, password)
        if result == "ok":
            account = {"email": email, "password": password, "token": "",
                       "pending": True}
            _save_dynv6_account(state_dir, account)
            _prompt(progress, f"dynv6 signup account created (throwaway login {email}) "
                              "— confirming it to mint the API key")
            return account
        last = f"{email}: {result}"
        _prompt(progress, f"dynv6 signup skipped {domain} ({result})")
    raise MailFarmError(f"dynv6 signup found no accepted email domain ({last})")


def _resend_dynv6_confirmation(email: str) -> None:
    web = _Dynv6Web()
    _html, csrf = web.form_token("/users/confirmation/new")
    status, body, _url = web.call("/users/confirmation", "POST", {
        "authenticity_token": csrf, "user[email]": email,
    }, referer="/users/confirmation/new")
    if status >= 400:
        raise MailFarmError(f"dynv6 confirmation resend failed: HTTP {status}")


def _confirm_link_for(inbox: str, timeout: float, stop: threading.Event | None,
                      progress: Callable[[str], None] | None) -> str:
    """Poll the throwaway inbox for the dynv6 confirmation link.

    dynv6 often ignores the confirmation mail sent at signup and only delivers
    after a resend request some time later, so request a fresh mail on a
    spaced schedule until one arrives."""
    started = time.monotonic()
    deadline = started + max(5.0, timeout)
    last_note = 0.0
    resend_times = [30.0 + 45.0 * i for i in range(20)]
    next_resend = 0
    checked: set[str] = set()
    while time.monotonic() < deadline:
        _check(stop)
        try:
            rows = list_inbox(inbox, timeout=REQUEST_TIMEOUT_S)
        except ApiError:
            rows = []
        for row in rows:
            uid = str(row.get("uid") or "")
            if not uid or uid in checked:
                continue
            checked.add(uid)
            try:
                message = get_message(uid, inbox, timeout=REQUEST_TIMEOUT_S)
            except ApiError:
                checked.discard(uid)
                continue
            blob = htmllib.unescape((message.get("text") or "") + "\n"
                                    + (message.get("html") or "") + "\n"
                                    + message_text(message))
            found = SIGNUP_CONFIRM_RE.search(blob)
            if found:
                return found.group(0)
        elapsed = time.monotonic() - started
        if next_resend < len(resend_times) and elapsed >= resend_times[next_resend]:
            next_resend += 1
            _prompt(progress, f"requesting a fresh dynv6 confirmation mail to {inbox}")
            try:
                _resend_dynv6_confirmation(inbox)
            except (MailFarmError, ApiError):
                pass
        if progress and time.monotonic() - last_note >= 15.0:
            last_note = time.monotonic()
            progress(f"waiting for dynv6 confirmation mail to {inbox}…")
        if stop is not None:
            if stop.wait(2.0):
                raise Stopped("stopped")
        else:
            time.sleep(2.0)
    raise MailFarmError(f"dynv6 confirmation mail did not arrive for {inbox} in {timeout:.0f}s")


def _confirmation_verdict(visible: str, url: str) -> str:
    text = visible.lower()
    if "successfully confirmed" in text or "has been confirmed" in text:
        return "confirmed"
    if "already confirmed" in text:
        return "already_confirmed"
    if "confirmation link has expired" in text or (
            "confirmation token" in text and "invalid" in text):
        return "expired"
    if "/users/confirmation" not in url and (
            "/zones" in url or "signed in" in text or "sign out" in text):
        return "confirmed"
    return "pending"


def _voidcaptcha_key(settings: Settings) -> str:
    return (getattr(settings, "voidcaptcha_key", "") or
            os.environ.get("MAILFARM_VOIDCAPTCHA_KEY", "")).strip()


def _solve_voidcaptcha(link: str, settings: Settings, *,
                       progress: Callable[[str], None] | None = None,
                       stop: threading.Event | None = None) -> str:
    key = _voidcaptcha_key(settings)
    if not key:
        raise MailFarmError("VoidCaptcha API key is not set — paste one from "
                            f"{VOIDCAPTCHA_SIGNUP} in Settings")
    _prompt(progress, "solving dynv6 reCAPTCHA with VoidCaptcha")
    body = json.dumps({
        "clientKey": key,
        "task": {"type": "ReCaptchaV2", "url": link,
                 "site_key": DYNV6_SITE_KEY, "user_agent": UA},
    }).encode("utf-8")
    deadline = time.monotonic() + VOIDCAPTCHA_TIMEOUT_S
    while True:
        _check(stop)
        timeout = min(90.0, max(10.0, deadline - time.monotonic()))
        status, raw = _call(VOIDCAPTCHA_API, "POST", body, {
            "Content-Type": "application/json", "Accept": "application/json",
            "User-Agent": UA,
        }, timeout=timeout)
        if status in (401, 403):
            raise MailFarmError(f"VoidCaptcha rejected the API key (HTTP {status}) "
                                f"— paste a fresh key from {VOIDCAPTCHA_SIGNUP}")
        try:
            data = json.loads(raw)
        except ValueError as error:
            raise MailFarmError(f"VoidCaptcha returned HTTP {status} with a non-JSON body") from error
        if not isinstance(data, dict):
            raise MailFarmError("VoidCaptcha returned an unexpected reply")
        if status >= 400 or data.get("errorId"):
            detail = (data.get("errorDescription") or data.get("errorCode")
                      or f"HTTP {status}")
            raise MailFarmError(f"VoidCaptcha failed: {str(detail)[:200]}")
        state = str(data.get("status") or "").lower()
        token = str(((data.get("solution") or {}).get("token") or "")).strip()
        if token and state in ("", "ready", "solved"):
            return token
        if state == "processing" and time.monotonic() < deadline:
            time.sleep(1.0)
            continue
        raise MailFarmError("VoidCaptcha returned no token")


def _confirm_with_voidcaptcha(link: str, settings: Settings, *,
                              progress: Callable[[str], None] | None = None,
                              stop: threading.Event | None = None) -> str:
    """Solve dynv6's confirmation reCAPTCHA through VoidCaptcha and POST the form."""
    _check(stop)
    path = link[len(DYNV6_WEB):] if link.startswith(DYNV6_WEB) else link
    web = _Dynv6Web()
    status, body, url = web.call(path)
    if status != 200:
        raise MailFarmError(f"dynv6 confirmation page returned HTTP {status}")
    verdict = _confirmation_verdict(_web_visible(body), url)
    if verdict in ("confirmed", "already_confirmed", "expired"):
        return verdict
    csrf = re.search(r'name="authenticity_token"[^>]*value="([^"]+)"', body)
    action = re.search(r'<form[^>]+action="([^"]+)"', body)
    if not csrf or not action:
        raise MailFarmError("dynv6 confirmation page had no form to submit")
    token = _solve_voidcaptcha(link, settings, progress=progress, stop=stop)
    _check(stop)
    target = htmllib.unescape(action.group(1))
    post_path = target[len(DYNV6_WEB):] if target.startswith(DYNV6_WEB) else target
    status, body, url = web.call(post_path, "POST", {
        "authenticity_token": htmllib.unescape(csrf.group(1)),
        "g-recaptcha-response": token,
    }, referer=path)
    verdict = _confirmation_verdict(_web_visible(body), url)
    if verdict == "pending":
        visible = _web_visible(body)
        if "recaptcha" in visible.lower():
            raise MailFarmError("dynv6 rejected the reCAPTCHA token — try again")
        raise MailFarmError(f"dynv6 confirmation did not complete: {visible[:160]}")
    return verdict


def _confirm_dynv6_link(link: str, email: str, password: str, *,
                        settings: Settings,
                        progress: Callable[[str], None] | None = None,
                        stop: threading.Event | None = None) -> str:
    """Confirm the dynv6 signup link.

    dynv6 puts reCAPTCHA v2 in front of the confirmation POST. With a
    VoidCaptcha API key configured the token is fetched and posted over plain
    HTTP. Without one, a real browser driven by Playwright handles the page;
    if that is not installed the link opens in the user's default browser and
    we poll the login until the address is confirmed."""
    _check(stop)
    path = link[len(DYNV6_WEB):] if link.startswith(DYNV6_WEB) else link
    try:
        status, body, url = _Dynv6Web().call(path)
    except ApiError:
        status, body, url = 0, "", ""
    if status == 200:
        verdict = _confirmation_verdict(_web_visible(body), url)
        if verdict in ("confirmed", "already_confirmed"):
            return verdict
        if verdict == "expired":
            raise MailFarmError("dynv6 confirmation link has expired")

    browser_note = ""
    if _voidcaptcha_key(settings):
        try:
            verdict = _confirm_with_voidcaptcha(link, settings, progress=progress, stop=stop)
            if verdict in ("confirmed", "already_confirmed"):
                return verdict
            raise MailFarmError("dynv6 confirmation link has expired")
        except (MailFarmError, ApiError) as error:
            browser_note = f"VoidCaptcha: {error}"
            _prompt(progress, f"VoidCaptcha did not confirm dynv6 ({error}) — "
                              "falling back to the browser")

    from . import dynv6_browser  # lazy import: optional third-party dependency
    if dynv6_browser.browser_available():
        deadline = time.monotonic() + max(45.0, settings.signup_timeout_s)
        cooldown = 60.0
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 1.0:
                break
            try:
                verdict = dynv6_browser.confirm_link(
                    link, timeout=min(180.0, remaining), stop=stop, progress=progress)
                if verdict in ("confirmed", "already_confirmed"):
                    return verdict
                raise MailFarmError("dynv6 confirmation link has expired")
            except dynv6_browser.BrowserConfirmError as error:
                browser_note = str(error)
                _check(stop)
                if (not isinstance(error, dynv6_browser.BrowserRateLimitError)
                        or time.monotonic() + cooldown >= deadline):
                    break
            _prompt(progress, "Google is rate-limiting dynv6's reCAPTCHA — "
                              f"waiting {cooldown:.0f}s before retrying")
            if stop is not None:
                if stop.wait(cooldown):
                    raise Stopped("stopped")
            else:
                time.sleep(cooldown)
            cooldown = min(cooldown * 1.5, 120.0)
        _prompt(progress, "automatic reCAPTCHA solving failed — opening dynv6 "
                          "confirmation in your browser to tick the checkbox")
    else:
        _prompt(progress, "Playwright-reCAPTCHA is not installed — opening dynv6 "
                          "confirmation in your browser to tick the checkbox")

    if not webbrowser.open(link):
        raise MailFarmError("could not open a browser for dynv6 confirmation"
                            + (f": {browser_note}" if browser_note else ""))
    deadline = time.monotonic() + max(30.0, settings.signup_timeout_s)
    while time.monotonic() < deadline:
        _check(stop)
        _web, state = _login_dynv6_web(email, password)
        if state == "ok":
            return "confirmed"
        if stop is not None:
            if stop.wait(4.0):
                raise Stopped("stopped")
        else:
            time.sleep(4.0)
    detail = f" ({browser_note[:200]})" if browser_note else ""
    raise MailFarmError("dynv6 email was not confirmed in time" + detail)


def _login_dynv6_web(email: str, password: str) -> tuple[_Dynv6Web | None, str]:
    web = _Dynv6Web()
    _html, csrf = web.form_token("/users/sign_in")
    status, body, url = web.call("/users/sign_in", "POST", {
        "authenticity_token": csrf, "user[email]": email,
        "user[password]": password, "user[remember_me]": "0",
    }, referer="/users/sign_in")
    visible = _web_visible(body).lower()
    if "confirm your email" in visible or "confirm your email address" in visible:
        return None, "unconfirmed"
    if "invalid email or password" in visible or "invalid email or password" in url.lower():
        return None, "bad_password"
    if "/users/sign_in" in url and "sign out" not in visible:
        return None, "bad_password"
    if status >= 400:
        return None, "http_error"
    return web, "ok"


def _create_web_token(web: _Dynv6Web, settings: Settings | None = None) -> str:
    timeout = settings.request_timeout_s if settings else REQUEST_TIMEOUT_S
    # Reuse any key already shown on /keys that the API actually accepts.
    def scrape() -> list[str]:
        status, html, _url = web.call("/keys")
        if status != 200:
            raise MailFarmError(f"dynv6 /keys returned HTTP {status}")
        decoded = htmllib.unescape(html)
        return re.findall(r'"data"\s*:\s*"([A-Za-z0-9_-]{20,512})"', decoded)

    for token in scrape():
        try:
            Dynv6API(token, timeout).list_zones()
            return token
        except ApiError as error:
            if error.status not in (401, 403):
                raise
    _html, csrf = web.form_token("/keys/token/new")
    status, body, _url = web.call("/keys", "POST", {
        "authenticity_token": csrf, "type": "token", "key_token[name]": "mailfarm",
        "key_token[zone_id]": "",
    }, referer="/keys/token/new")
    if status >= 400:
        raise MailFarmError(f"dynv6 HTTP token creation failed: HTTP {status}")
    for token in scrape():
        try:
            Dynv6API(token, timeout).list_zones()
            return token
        except ApiError as error:
            if error.status not in (401, 403):
                raise
    raise MailFarmError("dynv6 did not show a working HTTP token after creation")


def ensure_dynv6_token(state_dir: Path, settings: Settings | None = None,
                       progress: Callable[[str], None] | None = None,
                       stop: threading.Event | None = None) -> str:
    """Return a working dynv6 token. Existing token is verified first; a
    stored email/password is reused; otherwise a new account is registered on
    an inboxes.com throwaway address, confirmed, logged in and a token minted."""
    settings = settings or Settings.load(state_dir)
    existing = dynv6_token(state_dir)
    if existing:
        try:
            Dynv6API(existing, settings.request_timeout_s).list_zones()
            return existing
        except ApiError as error:
            if error.status not in (401, 403):
                # dynv6 was unreachable or timed out, not a rejected key.
                # Keep the saved key so a slow check doesn't trigger a full
                # account login / token refresh.
                _prompt(progress, "dynv6 check unavailable — reusing the saved API key")
                return existing
            _prompt(progress, "stored dynv6 token was rejected — refreshing from account")
    account = _read_json(state_dir / "dynv6_account.json")
    email = str(account.get("email") or "").strip().lower()
    password = str(account.get("password") or "").strip()
    if not email or not password:
        account = _register_dynv6_account(state_dir, progress, stop)
        email = account["email"]
        password = account["password"]
    elif not account.get("token"):
        _prompt(progress, f"resuming dynv6 signup confirmation for {email}")
    if not email or not password:
        raise MailFarmError("dynv6 account has no email/password to log in with")

    web, state = _login_dynv6_web(email, password)
    if state == "unconfirmed":
        _prompt(progress, f"{email} is unconfirmed — confirming dynv6 signup")
        link = _confirm_link_for(email, settings.signup_timeout_s, stop, progress)
        _check(stop)
        _confirm_dynv6_link(link, email, password, settings=settings,
                            progress=progress, stop=stop)
        _prompt(progress, "dynv6 email confirmed — signing in")
        web, state = _login_dynv6_web(email, password)
    if web is None or state != "ok":
        if state == "bad_password":
            raise MailFarmError(f"dynv6 password for {email} was rejected; import a fresh "
                                "dynv6_account.json or fix the account password")
        raise MailFarmError(f"dynv6 login failed for {email} ({state})")
    _check(stop)
    token = _create_web_token(web, settings)
    _save_dynv6_account(state_dir, {"email": email, "password": password,
                                    "token": token, "pending": False})
    _prompt(progress, f"dynv6 account ready — API key saved (signup login {email})")
    return token
