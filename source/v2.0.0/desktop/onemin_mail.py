"""Mail plumbing for the 1min.ai lane: dynv6 -> Forward Email -> inboxes.com.

One call to ``provision_mailbox`` mints a complete throwaway mail route and
returns its address so the signup flow can use it immediately:

  1. create a throwaway inboxes.com mailbox over HTTP
  2. create a random ``*.dynv6.net`` zone on the confirmed dynv6 account
  3. publish MX (Forward Email) + ``forward-email=<inbox>`` TXT in that zone
  4. wait for both records to answer over DoH
  5. add the domain to the signed-in Forward Email account and verify it
  6. keep a small registry of zones under the lane's state directory

Only the standard library is used here; the browser work lives in
``onemin_lane.py``.
"""

from __future__ import annotations

import html as htmllib
import json
import os
import random
import re
import secrets
import string
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

DYNV6_API = "https://dynv6.com/api/v2"
FORWARDEMAIL = "https://forwardemail.net"
DOH = "https://dns.google/resolve"
INBOX_API = "https://inboxes.com/api/v2"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

ZONE_SUFFIX = "dynv6.net"
MX_RECORDS = ("mx1.forwardemail.net.", "mx2.forwardemail.net.")
LABEL_ALPHABET = string.ascii_lowercase + string.digits
LOCAL_LEN = 12
DNS_TIMEOUT_S = 180.0
DNS_POLL_S = 4.0
FE_VERIFY_ATTEMPTS = 8
FE_VERIFY_WAIT_S = 8.0

INBOX_HEADERS = {
    "User-Agent": UA,
    "Accept": "application/json",
    "Origin": "https://inboxes.com",
    "Referer": "https://inboxes.com/",
}

CODE_RE = re.compile(r"(?<!\d)(\d{6})(?!\d)")
TAG_RE = re.compile(r"<(style|script)\b.*?</\1>|<[^>]+>", re.S | re.I)
WS_RE = re.compile(r"\s+")


class Stopped(Exception):
    """Raised when the user stops a run between steps."""


def _check(stop: threading.Event | None) -> None:
    if stop is not None and stop.is_set():
        raise Stopped()


def _call(url: str, method: str = "GET", body: bytes | None = None,
          headers: dict[str, str] | None = None,
          timeout: float = 30) -> tuple[int, str]:
    req = urllib.request.Request(url, data=body, headers=headers or {},
                                 method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")


def _read_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_json(path: Path, data: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    os.replace(tmp, path)


# --------------------------------------------------------------------------- #
# inboxes.com throwaway inbox + HTTP reader
# --------------------------------------------------------------------------- #


def new_inbox(timeout: float = 25.0, attempts: int = 12) -> str:
    """Create a throwaway inbox on inboxes.com; skip long OAST canary domains."""
    headers = {**INBOX_HEADERS, "Content-Type": "application/json"}
    last = ""
    for _ in range(attempts):
        req = urllib.request.Request(f"{INBOX_API}/inbox", data=b"{}",
                                     headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode("utf-8", "replace")
        address = str((json.loads(raw) or {}).get("inbox", "")).strip().lower()
        if "@" not in address:
            raise RuntimeError(f"inboxes.com returned no address: {raw[:160]}")
        last = address
        domain = address.rsplit("@", 1)[1]
        if domain.count(".") == 1 and "oast." not in domain:
            return address
    if last:
        return last
    raise RuntimeError("inboxes.com returned no address")


def _visible(body: dict) -> str:
    text = (body.get("text") or "").strip()
    if len(text) > 40:
        return text
    raw = body.get("html") or ""
    flat = htmllib.unescape(TAG_RE.sub(" ", raw))
    return WS_RE.sub(" ", flat).strip()


def _raw(body: dict) -> str:
    return ((body.get("text") or "") + "\n" + (body.get("html") or "")).lower()


def _is_1min_password(body: dict) -> bool:
    sender = str(body.get("f") or "").lower()
    subject = str(body.get("s") or "").lower()
    return "1min.ai" in sender and "password" in subject


def extract_code(body: dict, address: str) -> str | None:
    addr = address.strip().lower()
    local = addr.split("@", 1)[0]
    blob = _raw(body)
    addressed = addr in blob or (len(local) >= 8 and local in blob)
    if not addressed and not _is_1min_password(body):
        return None
    match = CODE_RE.search(_visible(body))
    return match.group(1) if match else None


class InboxesReader:
    """Poll one inboxes.com inbox by address. No auth, no IMAP."""

    def __init__(self, inbox: str, timeout: float = 25.0) -> None:
        self.inbox = inbox.strip().lower()
        self.timeout = timeout
        self._seen: set[str] = set()
        self._snapshot()

    def _get(self, path: str) -> dict:
        req = urllib.request.Request(f"{INBOX_API}{path}", headers=INBOX_HEADERS)
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            return json.loads(r.read().decode("utf-8", "replace"))

    def _snapshot(self) -> None:
        try:
            for m in self._get(f"/inbox/{self.inbox}").get("msgs") or []:
                self._seen.add(m["uid"])
        except (urllib.error.URLError, ValueError, KeyError, OSError):
            pass

    def poll(self, address: str) -> str | None:
        try:
            msgs = self._get(f"/inbox/{self.inbox}").get("msgs") or []
        except Exception:  # noqa: BLE001 - poll again on network/API blips
            return None
        for m in sorted(msgs, key=lambda x: x.get("r") or 0):
            uid = m.get("uid")
            if not uid or uid in self._seen:
                continue
            try:
                body = self._get(f"/message/{uid}")
            except Exception:  # noqa: BLE001 - retry this message next poll
                continue
            code = extract_code(body, address)
            if code:
                self._seen.add(uid)
                return code
            # A freshly delivered message can briefly appear in the list before
            # its body is filled in. Only skip it once there is real content.
            if (isinstance(body, dict)
                    and (body.get("html") or body.get("text")
                         or body.get("short_html"))):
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
                raise Stopped()
        else:
            time.sleep(interval)
    raise TimeoutError(f"no password mail for {address} in {timeout:.0f}s")


# --------------------------------------------------------------------------- #
# dynv6 + Forward Email
# --------------------------------------------------------------------------- #


def _random_zone() -> str:
    first = random.choice(string.ascii_lowercase)
    rest = "".join(secrets.choice(LABEL_ALPHABET) for _ in range(9))
    return f"{first}{rest}.{ZONE_SUFFIX}"


class Dynv6API:
    def __init__(self, token: str, timeout: float = 30) -> None:
        self.token = token
        self.timeout = timeout

    def _req(self, path: str, method: str = "GET",
             body: dict | None = None) -> tuple[int, str]:
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Authorization": f"Bearer {self.token}",
                   "Accept": "application/json", "User-Agent": UA}
        if data is not None:
            headers["Content-Type"] = "application/json"
        return _call(DYNV6_API + path, method, data, headers, self.timeout)

    def create_zone(self, name: str) -> dict:
        st, raw = self._req("/zones", "POST", {"name": name})
        if st not in (200, 201):
            raise RuntimeError(f"dynv6 create {name} failed: {st} {raw[:240]}")
        return json.loads(raw)

    def add_record(self, zone_id: int, record: dict) -> dict:
        st, raw = self._req(f"/zones/{zone_id}/records", "POST", record)
        if st not in (200, 201):
            raise RuntimeError(f"dynv6 record failed: {st} {raw[:240]}")
        return json.loads(raw)

    def configure_zone(self, zone: dict, inbox: str) -> None:
        zid = zone["id"]
        for host in MX_RECORDS:
            self.add_record(zid, {"name": "", "type": "MX",
                                  "data": host, "priority": 0})
        self.add_record(zid, {"name": "", "type": "TXT",
                              "data": f"forward-email={inbox}"})


def _doh(name: str, rtype: str, timeout: float = 20) -> tuple[int, list[dict]]:
    q = urllib.parse.urlencode({"name": name, "type": rtype})
    st, raw = _call(f"{DOH}?{q}", headers={"Accept": "application/json",
                                           "User-Agent": UA},
                    timeout=timeout)
    if st != 200:
        return st, []
    try:
        data = json.loads(raw)
    except ValueError:
        return st, []
    return int(data.get("Status", 1)), list(data.get("Answer") or [])


def wait_for_dns(name: str, inbox: str, timeout: float = DNS_TIMEOUT_S,
                 stop: threading.Event | None = None,
                 progress=None) -> bool:
    """Wait until both MX and the forward-email TXT answer publicly."""
    deadline = time.monotonic() + timeout
    wanted_txt = f"forward-email={inbox}".lower()
    last_note = 0.0
    while time.monotonic() < deadline:
        _check(stop)
        mx_st, mx = _doh(name, "MX")
        tx_st, tx = _doh(name, "TXT")
        mx_ok = any("forwardemail.net" in str(a.get("data", "")).lower()
                    for a in mx)
        tx_ok = any(wanted_txt in str(a.get("data", "")).lower() for a in tx)
        if mx_st == 0 and tx_st == 0 and mx_ok and tx_ok:
            return True
        if progress and time.monotonic() - last_note >= 15:
            last_note = time.monotonic()
            progress(f"{name}: waiting for DNS (MX={bool(mx)} TXT={bool(tx)})")
        if stop is not None:
            if stop.wait(DNS_POLL_S):
                raise Stopped()
        else:
            time.sleep(DNS_POLL_S)
    return False


class ForwardEmailSession:
    """Web session cookies from fe_session.json (v1 API POST is paywalled)."""

    def __init__(self, cookies: list[dict], timeout: float = 30) -> None:
        self.cookie = "; ".join(f"{c['name']}={c['value']}" for c in cookies)
        self.timeout = timeout

    def _req(self, path: str, method: str = "GET",
             data: bytes | None = None,
             accept: str = "text/html,application/json"
             ) -> tuple[int, str, str]:
        headers = {"User-Agent": UA, "Cookie": self.cookie, "Accept": accept}
        if data is not None:
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        if path.endswith("/new"):
            headers["Referer"] = FORWARDEMAIL + "/en/my-account/domains/new"
        req = urllib.request.Request(FORWARDEMAIL + path, data=data,
                                     headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                return r.status, r.read().decode("utf-8", "replace"), r.geturl()
        except urllib.error.HTTPError as e:
            return (e.code, e.read().decode("utf-8", "replace"),
                    FORWARDEMAIL + path)

    def add_domain(self, name: str) -> None:
        body = urllib.parse.urlencode(
            {"domain": name, "plan": "enhanced_protection"}).encode()
        st, raw, url = self._req("/en/my-account/domains/new", "POST", body)
        if st in (401, 403) or "login" in url.lower():
            raise RuntimeError(
                "Forward Email session expired; refresh fe_session.json")
        if st >= 400:
            raise RuntimeError(
                f"Forward Email add {name} failed: {st} {raw[:240]}")
        if name.lower() not in url.lower() and name.lower() not in raw.lower():
            raise RuntimeError(
                f"Forward Email add {name} unconfirmed: {raw[:240]}")

    def verify_records(self, name: str, stop: threading.Event | None = None,
                       progress=None) -> bool:
        path = f"/en/my-account/domains/{name}/verify-records"
        for attempt in range(FE_VERIFY_ATTEMPTS):
            _check(stop)
            st, raw, _ = self._req(
                path, "POST", data=b"",
                accept="application/json")
            if st == 200 and '"redirectTo"' in raw:
                return True
            if st in (401, 403):
                raise RuntimeError(
                    "Forward Email session expired; refresh fe_session.json")
            if attempt + 1 < FE_VERIFY_ATTEMPTS:
                if progress:
                    progress(f"{name}: Forward Email verification pending "
                             f"(attempt {attempt + 1}/{FE_VERIFY_ATTEMPTS})")
                if stop is not None:
                    if stop.wait(FE_VERIFY_WAIT_S):
                        raise Stopped()
                else:
                    time.sleep(FE_VERIFY_WAIT_S)
        return False


# --------------------------------------------------------------------------- #
# lane state: seed configs + registry
# --------------------------------------------------------------------------- #


def seed_state_dir(state_dir: Path) -> None:
    """Copy the bundled dynv6/FE credentials into the writable state dir."""
    state_dir.mkdir(parents=True, exist_ok=True)
    here = Path(__file__).resolve().parent
    candidates = [here / "onemin" / "seed", here / "seed",
                  Path(getattr(__import__("sys"), "_MEIPASS", here))
                  / "onemin" / "seed"]
    for name in ("dynv6_account.json", "fe_session.json"):
        target = state_dir / name
        if target.is_file():
            continue
        for folder in candidates:
            source = folder / name
            try:
                if source.is_file():
                    target.write_text(source.read_text(encoding="utf-8"),
                                      encoding="utf-8")
                    break
            except OSError:
                continue


def load_registry(state_dir: Path) -> dict:
    data = _read_json(state_dir / "domains.json")
    return data if isinstance(data, dict) else {}


def save_registry(state_dir: Path, data: dict) -> None:
    _write_json(state_dir / "domains.json", data)


def dynv6_token(state_dir: Path) -> str:
    env = os.environ.get("MAILFARM_DYNV6_TOKEN", "").strip()
    if env:
        return env
    acct = _read_json(state_dir / "dynv6_account.json")
    return str(acct.get("token", "")).strip()


def forward_email_session(state_dir: Path) -> tuple[ForwardEmailSession | None, dict]:
    sess = _read_json(state_dir / "fe_session.json")
    cookies = sess.get("cookies")
    if not isinstance(cookies, list) or not cookies:
        return None, sess
    return ForwardEmailSession(cookies), sess


def _prompt(progress, message: str) -> None:
    if progress:
        try:
            progress(message)
        except Exception:  # noqa: BLE001 - logging must never break the run
            pass


def provision_mailbox(state_dir: Path, progress=None,
                      stop: threading.Event | None = None,
                      dns_timeout: float = DNS_TIMEOUT_S
                      ) -> tuple[str, str]:
    """Create inbox + dynv6 zone + Forward Email routing; return (inbox, zone)."""
    seed_state_dir(state_dir)
    token = dynv6_token(state_dir)
    if not token:
        raise RuntimeError(
            "dynv6 token missing: put dynv6_account.json in the 1min state folder")
    fe, sess = forward_email_session(state_dir)
    if fe is None:
        raise RuntimeError(
            "Forward Email session missing: put fe_session.json in the 1min state folder")

    _check(stop)
    inbox = new_inbox()
    _prompt(progress, f"tempmail {inbox}")

    client = Dynv6API(token)
    zone = ""
    created: dict | None = None
    for attempt in range(3):
        _check(stop)
        name = _random_zone()
        try:
            created = client.create_zone(name)
            zone = name
            break
        except RuntimeError as e:
            if "409" in str(e) and attempt < 2:
                continue
            raise
    if created is None or not zone:
        raise RuntimeError("dynv6 zone creation failed")

    client.configure_zone(created, inbox)
    _prompt(progress, f"{zone}: zone {created.get('id', '')} + MX/TXT set")
    if not wait_for_dns(zone, inbox, timeout=dns_timeout, stop=stop,
                        progress=progress):
        raise RuntimeError(
            f"{zone}: DNS did not expose MX/TXT in {dns_timeout:.0f}s")
    _prompt(progress, f"{zone}: DNS live")

    fe.add_domain(zone)
    if not fe.verify_records(zone, stop=stop, progress=progress):
        raise RuntimeError(f"{zone}: Forward Email record verification failed")
    _prompt(progress, f"{zone}: Forward Email verified")

    registry = load_registry(state_dir)
    registry[zone] = {"kind": "inboxes", "inbox": inbox,
                      "verdict": "live", "used": 0}
    save_registry(state_dir, registry)
    _prompt(progress, f"{zone}: registered")
    return inbox, zone


def mint_address(zone: str) -> str:
    local = "".join(secrets.choice(string.ascii_lowercase + string.digits)
                    for _ in range(LOCAL_LEN))
    return f"{local}@{zone.lower()}"
