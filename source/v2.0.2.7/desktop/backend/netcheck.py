"""Is this PC actually on a network?

When the Wi-Fi is off, every lane looks broken: the bridge is listening, the
port is open, and the upstream request still fails. This module separates that
from a real problem with a port or a checkout, so the window can say "no
internet" instead of offering fixes that cannot help.

Everything here is read-only and cheap. ``current()`` never blocks: it returns
the last answer and refreshes it on a daemon thread.
"""

from __future__ import annotations

import socket
import subprocess
import sys
import threading
import time

CACHE_SECONDS = 5.0

_lock = threading.Lock()
_value: dict | None = None
_at = 0.0
_busy = False


def _local_address() -> str | None:
    """The address this machine would use to leave the PC, or None."""
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    except OSError:
        return None
    try:
        sock.settimeout(0.25)
        # A UDP connect sends nothing; it only asks the routing table.
        sock.connect(("1.1.1.1", 80))
        address = sock.getsockname()[0]
    except OSError:
        return None
    finally:
        sock.close()
    if not address or address.startswith("127.") or address == "0.0.0.0":
        return None
    return address


def _reachable(host: str, port: int, timeout: float) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _wifi() -> str:
    """'on', 'off', 'missing' or 'unknown'. Windows only, never raises."""
    if sys.platform != "win32":
        return "unknown"
    try:
        done = subprocess.run(
            ["netsh", "wlan", "show", "interfaces"],
            capture_output=True,
            text=True,
            timeout=2.5,
            creationflags=0x08000000,  # CREATE_NO_WINDOW
        )
    except Exception:
        return "unknown"

    state = ""
    for line in (done.stdout or "").splitlines():
        label, _, rest = line.partition(":")
        if label.strip().lower() == "state":
            state = rest.strip().lower()
            break
    if state == "connected":
        return "on"
    if state == "disconnected":
        return "off"
    if state:
        return "unknown"
    return "missing" if (done.stdout or "").strip() else "unknown"


def _store(value: dict) -> dict:
    global _value, _at
    with _lock:
        _value = value
        _at = time.time()
    return dict(value)


def probe() -> dict:
    """Ask now. Blocks for at most a couple of seconds."""
    local = _local_address()
    if not local:
        wifi = _wifi()
        if wifi == "off":
            detail = "Wi-Fi is turned off or disconnected"
        elif wifi == "missing":
            detail = "no Wi-Fi adapter has a link"
        else:
            detail = "no network adapter has a link"
        return _store(
            {
                "link": False,
                "online": False,
                "kind": "no-link",
                "detail": detail,
                "address": None,
            }
        )

    online = _reachable("1.1.1.1", 443, 1.0) or _reachable("8.8.8.8", 53, 1.0)
    return _store(
        {
            "link": True,
            "online": online,
            "kind": "online" if online else "no-internet",
            "detail": "online" if online else "connected, but no internet",
            "address": local,
        }
    )


def _refresh() -> None:
    global _busy
    try:
        probe()
    except Exception:
        _store(
            {
                "link": None,
                "online": None,
                "kind": "unknown",
                "detail": "could not check the network",
                "address": None,
            }
        )
    finally:
        with _lock:
            _busy = False


def current() -> dict:
    """The last answer, refreshed in the background when it is stale."""
    global _busy
    with _lock:
        fresh = _value is not None and time.time() - _at < CACHE_SECONDS
        if not fresh and not _busy:
            _busy = True
            threading.Thread(target=_refresh, daemon=True).start()
        if _value is not None:
            return dict(_value)
    return {
        "link": None,
        "online": None,
        "kind": "checking",
        "detail": "checking the network",
        "address": None,
    }


def offline() -> bool:
    """True only when we know there is no internet."""
    return current().get("online") is False


def headline(net: dict | None = None) -> str:
    """One short line for a window title or a banner."""
    net = net or current()
    kind = net.get("kind")
    if kind == "no-link":
        return f"No internet \u2014 {net.get('detail') or 'no network connection'}"
    if kind == "no-internet":
        return "No internet \u2014 connected, but nothing answers"
    if kind == "online":
        return "Online"
    return "Checking the network\u2026"
