"""Download and probe public free HTTP proxy lists.

The desktop host hands the result to the bridge as a list.  Nothing here is a
credential: these are shared, best-effort proxies from public lists.  A proxy
that answers a TCP connect is kept; the bridge rotates through the kept list
and reports a dead exit like any other failure, so nothing is simulated.
"""

from __future__ import annotations

import random
import re
import socket
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

# Plain-text lists.  More than one so a single dead source does not leave the
# lane with nothing.
DEFAULT_SOURCES = (
    "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
    "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
    "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt",
    "https://raw.githubusercontent.com/clarketm/proxy-list/master/proxy-list-raw.txt",
    "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text",
)

MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024
MAX_CANDIDATES = 800
MAX_TESTED = 240
MAX_POOL = 80
FETCH_TIMEOUT = 4.0
PROBE_TIMEOUT = 0.8
PROBE_WORKERS = 48

_UA = "freeclaude-desktop/1.0 (local app; free proxy list fetch)"
_ENTRY = re.compile(
    r"^(?:https?://)?(\[[0-9a-fA-F:]+\]|[A-Za-z0-9][A-Za-z0-9._-]*):(\d{1,5})$"
)


def parse_proxy_list(text: str) -> list[str]:
    """Pull ``host:port`` entries out of a list, ignoring anything else."""
    found: list[str] = []
    for line in str(text or "").splitlines():
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        # Some lists are CSV with a country or anonymity column after the exit.
        line = line.split(",", 1)[0].strip()
        match = _ENTRY.match(line)
        if not match:
            continue
        host, raw_port = match.group(1), match.group(2)
        try:
            port = int(raw_port)
        except ValueError:
            continue
        if not (1 <= port <= 65535):
            continue
        host = host.strip("[]").lower()
        if not host:
            continue
        entry = f"{host}:{port}"
        if entry not in found:
            found.append(entry)
        if len(found) >= MAX_CANDIDATES:
            break
    return found


def _fetch(url: str, timeout: float = FETCH_TIMEOUT) -> str:
    request = urllib.request.Request(
        url,
        headers={"User-Agent": _UA, "Accept": "text/plain,text/*,*/*"},
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        raw = response.read(MAX_DOWNLOAD_BYTES)
    return raw.decode("utf-8", "replace")


def _sources(settings: dict) -> list[str]:
    free = settings.get("proxy", {}).get("free", {}) if isinstance(settings, dict) else {}
    raw = free.get("sources") if isinstance(free, dict) else None
    chosen: list[str] = []
    if isinstance(raw, list):
        for item in raw:
            url = str(item or "").strip()
            if url.startswith(("http://", "https://")) and url not in chosen:
                chosen.append(url)
    return chosen or list(DEFAULT_SOURCES)


def download(settings: dict) -> tuple[list[str], int, int]:
    """Fetch every source in parallel.  Returns (entries, lists that answered, lists tried)."""
    sources = _sources(settings)
    entries: list[str] = []
    answered = 0
    if not sources:
        return entries, 0, 0
    with ThreadPoolExecutor(max_workers=min(6, len(sources))) as pool:
        jobs = {pool.submit(_fetch, url): url for url in sources}
        try:
            results = list(as_completed(jobs, timeout=FETCH_TIMEOUT + 2))
        except TimeoutError:
            results = [job for job in jobs if job.done()]
        for job in results:
            try:
                text = job.result()
            except Exception:  # noqa: BLE001 - a dead source is not fatal
                continue
            answered += 1
            for entry in parse_proxy_list(text):
                if entry not in entries:
                    entries.append(entry)
                if len(entries) >= MAX_CANDIDATES:
                    break
    return entries, answered, len(sources)


def _reachable(entry: str, timeout: float = PROBE_TIMEOUT) -> str:
    host, _, raw_port = entry.rpartition(":")
    try:
        with socket.create_connection((host.strip("[]"), int(raw_port)), timeout=timeout):
            return entry
    except OSError:
        return ""


def probe(entries: list[str], timeout: float = PROBE_TIMEOUT) -> list[str]:
    """Keep the entries that accept a TCP connection, up to MAX_POOL."""
    if not entries:
        return []
    candidates = list(entries)
    if len(candidates) > MAX_TESTED:
        # Do not always test the same first source; sample across the list so a
        # single dead region is not the whole pool.
        random.shuffle(candidates)
        candidates = candidates[:MAX_TESTED]
    working: set[str] = set()
    with ThreadPoolExecutor(max_workers=min(PROBE_WORKERS, len(candidates))) as pool:
        jobs = [pool.submit(_reachable, entry, timeout) for entry in candidates]
        for job in as_completed(jobs):
            try:
                entry = job.result()
            except Exception:  # noqa: BLE001
                continue
            if entry:
                working.add(entry)
                if len(working) >= MAX_POOL:
                    for pending in jobs:
                        pending.cancel()
                    break
    return [entry for entry in candidates if entry in working]


def load(settings: dict) -> tuple[list[str], str]:
    """Return (pool, honest note) for the lane's free-proxy mode."""
    entries, answered, tried = download(settings)
    if not entries:
        if tried and answered == 0:
            return [], "Could not download any free proxy list. The lane is using this PC's IP."
        return [], "The free proxy lists were empty. The lane is using this PC's IP."
    pool = probe(entries)
    if not pool:
        return [], (
            f"Downloaded {len(entries)} free proxies but none accepted a connection. "
            "The lane is using this PC's IP."
        )
    source_note = f"{answered} of {tried} lists"
    return pool, (
        f"Using {len(pool)} of {len(entries)} free proxies downloaded from {source_note}. "
        "Each new session picks the next one."
    )
