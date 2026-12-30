"""free-claude desktop: the local chat surface and its bridge proxy.

The chat window is a browser app pointed at this server. This module owns no
process lifecycle: the control center starts and stops the lanes, and this
server only reads their health and forwards a turn to the right one.

Two ways it runs:

* inside the control center (``Studio.open_chat``), where it can ask the app to
  start a stopped lane or raise the window;
* standalone (``freeclaude.exe --chat`` when another copy already owns the
  mutex), where it is a read-only client and exits when the window closes.

Everything it writes lives under ``data/chat``.
"""

from __future__ import annotations

import json
import os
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
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import chat_attachments
import chat_tools
import netcheck

CHAT_PORT = 8795
PORT_TRIES = (8795, 8796, 8797, 8798)
IDLE_SECONDS = 300
PING_GRACE = 75

# Chat serves Viktor only: GPTree is retired and 1min.ai is Create-only.
LANE_ORDER = ("viktor",)
# Which lane Auto reaches for first.
AUTO_ORDER = ("viktor",)
LANE_LABELS = {
    "viktor": "Viktor",
}
DEFAULT_PORTS = {"viktor": 8801}

MAX_BODY = 24 * 1024 * 1024
STATE_TTL = 3.0

# The model may call tools several times in one turn (look, read, edit, run).
# Every step re-uploads the growing conversation through a paid proxy, so this
# is a bandwidth budget as much as a runaway guard.
MAX_TOOL_STEPS = 60
# Long builds are the point of a desktop agent. The step cap is a runaway
# guard, not a budget; the wall clock below is the real limit.
TOOL_RUN_SECONDS = 15 * 60
APPROVAL_TIMEOUT = 240.0

# A model name like "Fable 5.2 Thinking" is a mode variant of "Fable 5.2".
_MODE_TAIL = re.compile(r"\s*[\(\-\u2013\u2014]?\s*(thinking|reasoning)\s*\)?\s*$", re.IGNORECASE)
_MODE_WORD = re.compile(r"thinking|reasoning", re.IGNORECASE)
_UNAVAILABLE_TEXT = re.compile(
    r"temporarily unavailable|switch to another model|model (?:is )?(?:currently )?unavailable",
    re.IGNORECASE,
)
# The provider blocks some turns before any text arrives. When the blocked
# turn carried the local tool contract, the contract is the likely trigger, so
# the same request is retried once without tools instead of failing the chat.
_BLOCKED_TEXT = re.compile(
    r"blocked this response|provider blocked|the model (?:refused|declined)|model refused",
    re.IGNORECASE,
)

# Never let a system proxy intercept a loopback call.
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

HINTS = {
    "auth": "The lane rejected its saved account or API key. Open the control "
    "center and check that lane, or pick a model on another lane.",
    "rate": "Rate limited. Give it a few seconds, then send again.",
    "request": "The request itself was rejected, not the account. Shorten the "
    "thread, change the model, or start a new chat.",
    "model": "That model is not on this lane. Pick another one from the model menu.",
    "lane": "The lane did not answer. Start it from the control center, then retry.",
    "upstream": "The lane failed before it could answer. Retry, or switch model.",
    "proxy": "The lane is set to always chat through a proxy, and this account "
    "has none. Add one in Settings, or turn that option off.",
    "model_unavailable": "This model is temporarily unavailable on the lane. "
    "Pick another model; switching accounts will not help.",
    "quota": "The proxy has no requests or bandwidth left this month. Add a "
    "fresh credential in Settings, or switch to another route.",
    "insufficient_credits": "The account is out of credit. Add a fresh account "
    "in the control center, then Retry.",
    "proxy_blocked": "The lane is refusing this proxy's exits, so another IP "
    "from the same provider will not help. Switch to Proxy list or Direct, or "
    "try again later.",
    "premium": "This model needs an account plan this key does not have. It "
    "stays in the list but cannot run; pick another model.",
    "proxy_check": "The proxy or the site dropped the chat request. Run Test "
    "route on the Proxy page for the exact reason, or switch route.",
}

# A proxy that is out of requests answers with its own quota sentence. That is
# not a lane failure, so say so instead of "retry or switch model". An
# account tier limit is not a proxy quota.
_QUOTA_TEXT = re.compile(
    r"monthly request limit|monthly period|limit exceeded|out of credits",
    re.IGNORECASE,
)
_PREMIUM_TEXT = re.compile(
    r"requires a premium|premium account|premium plan|part of the pro plan|upgrade to use",
    re.IGNORECASE,
)


# --------------------------------------------------------------------------- #
# paths and small helpers
# --------------------------------------------------------------------------- #


def default_data_dir() -> Path:
    override = os.environ.get("FREECLAUDE_DATA")
    if override:
        return Path(override)
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent / "data"
    local = os.environ.get("LOCALAPPDATA") or str(Path.home())
    return Path(local) / "freeclaude"


def ui_dir() -> Path:
    base = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
    for candidate in (base / "chatui", Path(__file__).resolve().parent / "chatui"):
        if candidate.is_dir():
            return candidate
    return base / "chatui"


def _port_file(data_dir=None) -> Path:
    return Path(data_dir or default_data_dir()) / "chat" / "port"


def owner_port(data_dir=None) -> int | None:
    """The port of a chat server another copy already owns, if there is one."""
    try:
        port = _int(_port_file(data_dir).read_text(encoding="utf-8").strip())
    except Exception:
        return None
    return port if _is_chat_server(port) else None


def _port_open(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", int(port)), timeout=0.6):
            return True
    except OSError:
        return False


def _get_json(url: str, timeout: float = 3.0):
    request = urllib.request.Request(url, headers={"Accept": "application/json"})
    with _OPENER.open(request, timeout=timeout) as response:
        raw = response.read().decode("utf-8", "replace")
    return json.loads(raw) if raw.strip() else {}


def _short_error(error: Exception) -> str:
    text = str(error) or type(error).__name__
    return text.splitlines()[0][:160]


def _int(value, fallback: int = 0) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return fallback
    return number if number > 0 else fallback


def _family_key(name: str) -> str:
    # Capriole says "Opus 5.5" where other lanes say "Claude Opus 5.5".
    # Drop the redundant vendor prefix so the picker offers one family.
    stem = re.sub(r"^\s*claude[\s_-]+", "", str(name), flags=re.IGNORECASE)
    return re.sub(r"[^a-z0-9]+", "", stem.lower()) or stem.lower()


_PROVIDER_NAMES = {
    "anthropic": "Anthropic",
    "claude_code": "Anthropic",
    "claude-code": "Anthropic",
    "openai": "OpenAI",
    "google": "Google",
    "deepseek": "DeepSeek",
    "xai": "xAI",
    "alibaba": "Alibaba",
    "qwen": "Alibaba",
    "zai": "Z.ai",
    "moonshot": "Moonshot",
    "meta": "Meta",
    "meta-llama": "Meta",
    "mistralai": "Mistral",
    "mimo": "Mimo",
}


def _provider_name(value: str) -> str:
    raw = str(value or "").strip()
    if not raw:
        return raw
    return _PROVIDER_NAMES.get(raw.lower(), raw)


_MODE_ORDER = ("fast", "thinking", "none", "minimal", "low", "medium", "high", "extra high", "max")


def _mode_for(entry: dict, name: str) -> str:
    # Reasoning-depth bridges (Viktor) publish one model per depth and name the
    # mode themselves; the older bridges only publish fast/thinking.
    mode = re.sub(r"\s+", " ", str(entry.get("mode") or "").strip().lower())
    if mode:
        return mode
    return "thinking" if _MODE_WORD.search(name) else "fast"


def _mode_rank(mode: str) -> tuple:
    return (_MODE_ORDER.index(mode) if mode in _MODE_ORDER else len(_MODE_ORDER), mode)


def _hint(status: int) -> str:
    if status in (401, 403):
        return HINTS["auth"]
    if status == 402:
        return HINTS["insufficient_credits"]
    if status == 429:
        return HINTS["rate"]
    if status in (400, 413, 422):
        return HINTS["request"]
    if status == 404:
        return HINTS["model"]
    if status in (502, 503, 504):
        return HINTS["lane"]
    return HINTS["upstream"]


# Capriole's guest tier cannot open every family; the Premium-only ones answer
# "requires a Premium account". They stay in the list, marked unavailable (the
# bridge reads the site's own picker), so the picker can show what exists.
# The default has to be one a guest can use, so put a known guest family first.
GUEST_PREFERRED = ("gpt63astra", "gpt62astra", "gpt62sol", "grok47", "gemini38flash")


def _hint_for(message: str, status: int = 0) -> str:
    text = str(message or "")
    if status == 402 or re.search(
        r"ran out of credit|insufficient[_ ]?(?:credit|credits|funds|balance|quota)|not enough credit",
        text,
        re.IGNORECASE,
    ):
        return HINTS["insufficient_credits"]
    if _QUOTA_TEXT.search(text):
        return HINTS["quota"]
    if _PREMIUM_TEXT.search(text):
        return HINTS["premium"]
    if "failed in the browser" in text:
        return HINTS["proxy_check"]
    return _hint(status)


def _proxy_refusal(text: str) -> str:
    """Return the proxy's own sentence when it refused the target, else ""."""
    try:
        data = json.loads(str(text or "").strip())
    except (TypeError, ValueError):
        return ""
    if not isinstance(data, dict):
        return ""
    if str(data.get("ErrorType") or "").upper() != "ROTATION_FAILED":
        return ""
    message = data.get("Message")
    if isinstance(message, list):
        # Drop the provider's "try super=true" advice: the lane may already be
        # on residential exits, where that suggestion is wrong.
        message = " ".join(
            str(item) for item in message if item and "super=true" not in str(item)
        )
    return str(message or "").strip()


# --------------------------------------------------------------------------- #
# lane health and the model catalog
# --------------------------------------------------------------------------- #


def _lane_snapshot(lane: str, port: int, timeout: float = 2.6) -> dict:
    base = f"http://127.0.0.1:{port}"
    info = {
        "id": lane,
        "label": LANE_LABELS.get(lane, lane.title()),
        "port": port,
        "up": False,
        "accounts": None,
        "failing": 0,
        "models": [],
        "note": "",
        "recent": [],
    }
    if not _port_open(port):
        info["note"] = "not running"
        return info

    try:
        health = _get_json(base + "/health", timeout)
    except Exception as error:
        info["note"] = _short_error(error)
        return info

    info["up"] = bool(health.get("ok", True))
    accounts = health.get("accounts")
    if isinstance(accounts, list):
        info["accounts"] = len(accounts)
        info["failing"] = sum(1 for a in accounts if isinstance(a, dict) and a.get("error"))
    elif isinstance(accounts, int):
        info["accounts"] = accounts
    for key in ("healthy", "balance", "spendable", "currency", "balanceAt", "balanceStale", "lowFunds", "funded"):
        if health.get(key) is not None:
            info[key] = health.get(key)

    try:
        payload = _get_json(base + "/v1/models", 7.0)
        info["models"] = payload.get("data") or []
    except Exception as error:
        info["note"] = _short_error(error)

    # Both prefixes are used by the bridges; whichever answers also carries the
    # per-account view and the tail of the usage log.
    for path in ("/__bridge/state", "/_bridge/state"):
        try:
            state = _get_json(base + path, timeout)
        except Exception:
            continue
        rows = state.get("accounts")
        if isinstance(rows, list):
            info["accounts"] = len(rows)
            info["failing"] = sum(
                1
                for row in rows
                if isinstance(row, dict)
                and (
                    str(row.get("errorLevel") or "").lower() == "bad"
                    or str(row.get("status") or "") in ("bad", "expired", "dead")
                    or (row.get("error") and row.get("errorLevel") is None)
                )
            )
        recent = (state.get("usage") or {}).get("recent") or []
        info["recent"] = [row for row in recent if isinstance(row, dict)][:6]
        break
    return info


def _catalog(lanes: list[dict]) -> tuple[list[dict], list[dict]]:
    models: list[dict] = []
    for lane in lanes:
        for entry in lane.get("models") or []:
            if not isinstance(entry, dict):
                continue
            model_id = str(entry.get("id") or "").strip()
            if not model_id:
                continue
            name = str(entry.get("name") or model_id)
            provider = _provider_name(
                str(
                    entry.get("vendor")
                    or entry.get("provider")
                    or entry.get("owned_by")
                    or LANE_LABELS.get(lane["id"], lane["id"])
                )
            )
            family = _MODE_TAIL.sub("", name).strip() or name
            family_key = _family_key(family)
            reason = str(entry.get("unavailable_reason") or "")
            row = {
                "lane": lane["id"],
                "id": model_id,
                "name": name,
                "provider": provider,
                "mode": _mode_for(entry, name),
                "default": entry.get("default_mode") is True,
                "family": family,
                "familyKey": family_key,
                "context": _int(entry.get("context_window")),
                "description": str(entry.get("description") or ""),
                "featured": str(entry.get("group") or "") == "main",
                "available": entry.get("available") is not False,
                "unavailableUntil": str(entry.get("unavailable_until") or ""),
                "unavailableReason": reason,
                "reason": reason,
            }
            # Every model the lane lists stays visible. Premium-only rows come
            # back from the lane with available: false and a reason, so the
            # picker greys them out instead of hiding what Capriole offers.
            models.append(row)

    # If a lane's live catalogue is empty, the families list is still built from
    # whatever other lanes published. There is no filtered fallback any more.

    families: dict[str, dict] = {}
    for model in models:
        slot = families.get(model["familyKey"])
        if slot is None:
            slot = {
                "key": model["familyKey"],
                "name": model["family"],
                "provider": model["provider"],
                "description": model["description"],
                "featured": False,
                "defaultMode": "",
                "modes": {},
                "lanes": [],
                "reason": "",
            }
            families[model["familyKey"]] = slot
        elif re.match(r"^\s*claude\b", model["family"], re.IGNORECASE) and not re.match(
            r"^\s*claude\b", slot["name"], re.IGNORECASE
        ):
            # Prefer the fuller "Claude ..." label when both spellings exist.
            slot["name"] = model["family"]
        slot["featured"] = slot["featured"] or model["featured"]
        if not slot["description"]:
            slot["description"] = model["description"]
        if not slot["reason"] and model.get("reason"):
            slot["reason"] = model["reason"]
        if model["lane"] not in slot["lanes"]:
            slot["lanes"].append(model["lane"])
        mode_slot = slot["modes"].setdefault(
            model["mode"], {"context": 0, "candidates": [], "available": False}
        )
        if model["default"] and not slot["defaultMode"]:
            slot["defaultMode"] = model["mode"]
        # The same family can be offered by more than one lane. Keep every
        # candidate so Auto can choose between them, but never list one twice.
        if not any(
            row["lane"] == model["lane"] and row["id"] == model["id"]
            for row in mode_slot["candidates"]
        ):
            mode_slot["candidates"].append(
                {
                    "lane": model["lane"],
                    "id": model["id"],
                    "name": model["name"],
                    "context": model["context"],
                    "mode": model["mode"],
                    "default": model["default"],
                    "available": model["available"],
                    "reason": model.get("reason") or "",
                }
            )
        mode_slot["context"] = max(mode_slot["context"], model["context"])
        mode_slot["available"] = any(
            row["available"] for row in mode_slot["candidates"]
        )

    for slot in families.values():
        slot["modeList"] = sorted(slot["modes"], key=_mode_rank)
        if slot["defaultMode"] not in slot["modes"]:
            slot["defaultMode"] = slot["modeList"][0] if slot["modeList"] else "fast"
        slot["context"] = max((entry["context"] for entry in slot["modes"].values()), default=0)
        slot["lanes"].sort(key=lambda lane: LANE_ORDER.index(lane) if lane in LANE_ORDER else 9)
        slot["available"] = any(entry["available"] for entry in slot["modes"].values())
        slot["reason"] = "" if slot["available"] else str(slot.get("reason") or "")
        slot["downModes"] = [
            mode for mode, entry in slot["modes"].items() if not entry["available"]
        ]

    ordered = sorted(
        families.values(),
        key=lambda f: (0 if f["featured"] else 1, f["provider"].lower(), f["name"].lower()),
    )
    # Premium-only families are unavailable on the guest lane, so the default
    # has to be a known guest family. This only reorders the list.
    preferred = next(
        (
            slot
            for key in GUEST_PREFERRED
            for slot in ordered
            if slot["key"] == key and slot["available"]
        ),
        None,
    )
    if preferred:
        ordered.remove(preferred)
        ordered.insert(0, preferred)
        preferred["featured"] = True
    return models, ordered


def build_state(ports: dict, extra: dict | None = None) -> dict:
    results: dict[str, dict] = {}
    threads = []

    def work(lane: str) -> None:
        results[lane] = _lane_snapshot(lane, _int(ports.get(lane), DEFAULT_PORTS[lane]))

    for lane in LANE_ORDER:
        thread = threading.Thread(target=work, args=(lane,), daemon=True)
        thread.start()
        threads.append(thread)
    for thread in threads:
        thread.join(9)

    lanes = []
    for lane in LANE_ORDER:
        if lane not in results:
            continue
        info = results[lane]
        patch = (extra or {}).get(lane)
        if isinstance(patch, dict):
            state = str(patch.get("state") or "").strip()
            if state:
                info["state"] = state
                if state == "starting":
                    info["note"] = patch.get("note") or "starting…"
                elif state == "stopping":
                    info["note"] = patch.get("note") or "stopping…"
                elif state == "failed":
                    info["note"] = patch.get("note") or "not running"
            if patch.get("lastError"):
                info["lastError"] = str(patch["lastError"])
            if isinstance(patch.get("accounts"), int):
                info["accounts"] = patch["accounts"]
            if isinstance(patch.get("healthy"), int):
                info["healthy"] = patch["healthy"]
            for key in ("balance", "spendable", "currency"):
                if patch.get(key) is not None:
                    info[key] = patch.get(key)
        else:
            info.setdefault("state", "up" if info.get("up") else "down")
        lanes.append(info)
    models, families = _catalog(lanes)
    return {"lanes": lanes, "models": models, "families": families}


def _rank_candidate(candidate: dict, health: dict) -> tuple:
    info = health.get(candidate["lane"]) or {}
    up = bool(info.get("up"))
    accounts = info.get("accounts")
    failing = _int(info.get("failing"), 0)
    usable = up and (accounts is None or (accounts - failing) > 0)
    available = candidate.get("available", True) is not False
    order = AUTO_ORDER.index(candidate["lane"]) if candidate["lane"] in AUTO_ORDER else 9
    return (0 if usable else 1, 0 if available else 1, order)


def resolve_pick(state: dict, body: dict) -> dict | None:
    """Turn a picker choice into one concrete lane + model id."""
    lane = str(body.get("lane") or "auto").lower()
    if lane not in LANE_ORDER:
        lane = "auto"
    key = str(body.get("family") or "")
    mode = str(body.get("mode") or "")
    wanted = str(body.get("model") or "")

    families = state.get("families") or []
    health = {row["id"]: row for row in state.get("lanes") or []}

    if wanted:
        for family in families:
            for mode_slot in family["modes"].values():
                for candidate in mode_slot["candidates"]:
                    if candidate["id"] == wanted and (lane == "auto" or candidate["lane"] == lane):
                        return candidate

    family = next((row for row in families if row["key"] == key), None)
    if not family:
        return None
    modes = family["modes"]
    fallback_mode = family.get("defaultMode") or (family.get("modeList") or ["fast"])[0]
    chosen = mode if mode in modes else fallback_mode
    mode_slot = modes.get(chosen)
    if not mode_slot:
        return None

    candidates = list(mode_slot["candidates"])
    if lane != "auto":
        # An explicit lane pick never falls back to another lane; if this lane
        # does not serve the chosen mode the pick is not offered.
        candidates = [row for row in candidates if row["lane"] == lane]
    else:
        candidates.sort(key=lambda row: _rank_candidate(row, health))
    return candidates[0] if candidates else None


class ToolsRejected(Exception):
    """A lane refused a request that carried tools; retry without them."""


class TurnFailed(Exception):
    """A lane streamed an error envelope instead of an answer.

    Bridges cannot change the HTTP status once they have opened the SSE stream,
    so an upstream refusal arrives as a `data: {"error": ...}` chunk. Without
    this, the turn would look like an empty reply.
    """

    def __init__(
        self,
        message: str,
        code: str = "upstream_error",
        streamed: bool = False,
        retries: int = 0,
    ):
        super().__init__(message)
        self.code = code
        self.streamed = streamed
        self.retries = retries


# --------------------------------------------------------------------------- #
# server
# --------------------------------------------------------------------------- #


class ChatServer(ThreadingHTTPServer):
    daemon_threads = True
    # The bind is guarded by a probe for an existing chat server (see `start`).
    # SO_REUSEADDR is still needed on Windows so a restart can reclaim 8795
    # while old connections sit in TIME_WAIT; without it the browser origin
    # would change and the saved conversation would seem to vanish.
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        """A closed tab or a stopped stream is not an error worth printing."""
        error = sys.exc_info()[1]
        if isinstance(error, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
            return
        super().handle_error(request, client_address)

    def __init__(self, address, handler, ports=None, data_dir=None, callbacks=None, log=None):
        super().__init__(address, handler)
        self.ports = dict(ports or {})
        self.data_dir = Path(data_dir or default_data_dir())
        self.callbacks = dict(callbacks or {})
        self.log = log or (lambda _message: None)
        self.last_ping = time.time() + PING_GRACE
        self.active = 0
        self._cache_at = 0.0
        self._cache = None
        self._cache_lock = threading.Lock()
        self._closed = False
        # Tool approvals: a turn blocks until the page answers, so this is keyed
        # by a one-shot token and cleaned up by the waiter.
        self.approvals: dict[str, dict] = {}
        self.approvals_lock = threading.Lock()
        self.tools_path = self.data_dir / "chat" / "tools.json"
        self.always_tools = chat_tools.load_always(self.tools_path)

    def remember_tool(self, name: str) -> None:
        if name not in chat_tools.NAMES:
            return
        self.always_tools.add(name)
        chat_tools.save_always(self.tools_path, self.always_tools)

    def state(self, force: bool = False) -> dict:
        callback = self.callbacks.get("lane_state")
        extra = callback() if callback else None
        changing = (
            isinstance(extra, dict)
            and any(
                isinstance(row, dict) and str(row.get("state") or "") in ("starting", "stopping")
                for row in extra.values()
            )
        )
        with self._cache_lock:
            cached_states = {
                row.get("id"): row.get("state")
                for row in (self._cache or {}).get("lanes") or []
                if isinstance(row, dict)
            }
            current_states = {
                lane: str((row or {}).get("state") or "")
                for lane, row in (extra or {}).items()
                if isinstance(row, dict)
            }
            states_changed = any(
                cached_states.get(lane) != value for lane, value in current_states.items()
            )
            fresh = (
                self._cache
                and (time.time() - self._cache_at) < STATE_TTL
                and not force
                and not changing
                and not states_changed
            )
            if fresh:
                built = dict(self._cache)
                built["network"] = netcheck.current()
                return built
        built = build_state(self.ports, extra)
        built["network"] = netcheck.current()
        with self._cache_lock:
            self._cache = built
            self._cache_at = time.time()
        return built

    def touch(self) -> None:
        self.last_ping = time.time()

    def shutdown(self) -> None:  # noqa: D401 - called from the watchdog too
        self._closed = True
        try:
            super().shutdown()
        finally:
            try:
                self.server_close()
            except Exception:
                pass
            self._clear_port()
            # The window is gone by now, so its cache can go too. Edge fills
            # the profile with hundreds of megabytes the chat never reads.
            prune_profile(Path(self.data_dir) / "chat" / "profile")

    def _write_port(self) -> None:
        path = _port_file(self.data_dir)
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(str(self.server_address[1]), encoding="utf-8")
        except OSError:
            pass

    def _clear_port(self) -> None:
        path = _port_file(self.data_dir)
        try:
            if path.read_text(encoding="utf-8").strip() == str(self.server_address[1]):
                path.unlink()
        except OSError:
            pass


class ChatHandler(BaseHTTPRequestHandler):
    server_version = "free-claude"
    protocol_version = "HTTP/1.1"

    # -- plumbing ---------------------------------------------------------- #

    def log_message(self, fmt, *args):  # silence per-request noise
        pass

    def _send(self, status: int, body: bytes, ctype: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status: int, payload: dict) -> None:
        self._send(status, json.dumps(payload).encode("utf-8"), "application/json; charset=utf-8")

    def _notify_proxy_error(self, message: str, code: str = "", lane: str = "") -> None:
        """Tell the host about proxy failures so a dead Crawlbase key is deleted."""
        callback = self.server.callbacks.get("host_proxy_error")
        if not callable(callback):
            return
        try:
            callback(str(message or ""), str(code or ""), str(lane or ""))
        except Exception:  # noqa: BLE001 - never break a chat stream
            pass

    def _error(self, status: int, message: str, code: str = "", hint: str = "", **extra) -> None:
        payload = {"message": message, "code": code or "error", "hint": hint or _hint(status)}
        payload.update(extra)
        self._json(status, {"error": payload})

    def _read_json(self) -> dict:
        length = _int(self.headers.get("Content-Length"), 0)
        if length <= 0:
            return {}
        if length > MAX_BODY:
            raise ValueError("Request body too large.")
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8", "replace") or "{}")
        except json.JSONDecodeError as error:
            raise ValueError(f"Invalid JSON: {error.msg}") from error
        if not isinstance(payload, dict):
            raise ValueError("Body must be a JSON object.")
        return payload

    def _same_origin(self) -> bool:
        origin = self.headers.get("Origin")
        if not origin:
            return True
        host = self.headers.get("Host") or ""
        try:
            return origin.split("://", 1)[-1].rstrip("/") == host
        except Exception:
            return False

    # -- routes ------------------------------------------------------------ #

    def _route_path(self) -> str:
        """The path a proxy may have sent in absolute form."""
        raw = self.path or "/"
        if raw.startswith(("http://", "https://")):
            try:
                raw = urllib.parse.urlsplit(raw).path or "/"
            except Exception:
                raw = "/"
        return raw.split("?", 1)[0]

    def do_GET(self) -> None:  # noqa: N802
        path = self._route_path()
        if path in ("/", "/index.html"):
            self._serve_ui("index.html", "text/html; charset=utf-8")
            return
        if path == "/app.js":
            self._serve_ui("app.js", "text/javascript; charset=utf-8")
            return
        if path == "/style.css":
            self._serve_ui("style.css", "text/css; charset=utf-8")
            return
        if path == "/theme.css":
            self._serve_ui("theme.css", "text/css; charset=utf-8")
            return
        if path == "/app.css":
            self._serve_ui("app.css", "text/css; charset=utf-8")
            return
        if path == "/themes.css":
            self._serve_ui("themes.css", "text/css; charset=utf-8")
            return
        if path == "/launcher.css":
            self._serve_ui("launcher.css", "text/css; charset=utf-8")
            return
        if path == "/launcher.js":
            self._serve_ui("launcher.js", "text/javascript; charset=utf-8")
            return
        if path == "/claude-thinking.webp":
            self._serve_ui("claude-thinking.webp", "image/webp")
            return
        if path == "/claude-ai-icon.svg":
            self._serve_ui("claude-ai-icon.svg", "image/svg+xml")
            return
        if path == "/claude-ai-symbol.svg":
            self._serve_ui("claude-ai-symbol.svg", "image/svg+xml")
            return
        if path in ("/brand/kimi.svg", "/brand/antigravity.svg", "/brand/openai.svg"):
            self._serve_ui(path.lstrip("/"), "image/svg+xml")
            return
        if path == "/favicon.ico":
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if path == "/api/health":
            self._json(200, {"ok": True, "app": "free-claude", "port": self.server.server_address[1]})
            return
        if path == "/api/file":
            self._handle_file()
            return
        if path == "/api/state":
            self.server.touch()
            try:
                self._json(200, self.server.state())
            except Exception as error:
                self._error(500, f"Could not read the lanes: {error}", "state_failed")
            return
        if path == "/api/tools":
            self._json(
                200,
                {
                    "ok": True,
                    "names": chat_tools.NAMES,
                    "always": sorted(self.server.always_tools),
                    "workspace": str(chat_tools.workspace_root()),
                },
            )
            return
        self._error(404, f"Unknown route: {path}", "not_found")

    def do_HEAD(self) -> None:  # noqa: N802
        self.do_GET()

    def do_POST(self) -> None:  # noqa: N802
        path = self._route_path()
        if not self._same_origin():
            self._error(403, "This page may not drive the chat.", "forbidden")
            return
        self.server.touch()
        if path == "/api/ping":
            self._json(200, {"ok": True})
            return
        if path == "/api/upload":
            self._handle_upload()
            return
        if path == "/api/extract":
            self._handle_extract()
            return
        if path == "/api/file":
            self._handle_file()
            return
        if path == "/api/pick":
            self._handle_pick()
            return
        if path == "/api/chat":
            self._handle_chat()
            return
        if path == "/api/approve":
            self._handle_approve()
            return
        if path == "/api/start-lane":
            self._handle_start_lane()
            return
        if path == "/api/open-center":
            callback = self.server.callbacks.get("open_center")
            if callback:
                try:
                    callback()
                    self._json(200, {"ok": True})
                except Exception as error:
                    self._error(500, f"Could not raise the control center: {error}", "center_failed")
            else:
                self._error(501, "This window is not attached to the control center.", "no_center")
            return
        if path == "/api/quit":
            self._json(200, {"ok": True})
            callback = self.server.callbacks.get("quit")
            threading.Thread(target=callback or self.server.shutdown, daemon=True).start()
            return
        self._error(404, f"Unknown route: {path}", "not_found")

    def _serve_ui(self, name: str, ctype: str) -> None:
        path = ui_dir() / name
        try:
            body = path.read_bytes()
        except OSError:
            self._error(500, f"Missing UI file: {name}", "ui_missing")
            return
        self._send(200, body, ctype)

    def _handle_start_lane(self) -> None:
        try:
            body = self._read_json()
        except ValueError as error:
            self._error(400, str(error), "invalid_request")
            return
        lane = str(body.get("lane") or "")
        if lane not in LANE_ORDER:
            self._error(400, "Unknown lane.", "invalid_request")
            return
        callback = self.server.callbacks.get("start_lane")
        if not callback:
            self._error(
                501,
                f"{LANE_LABELS[lane]} is not running.",
                "no_owner",
                "Open the control center and press Start all.",
            )
            return
        try:
            started = bool(callback(lane))
        except Exception as error:
            self._error(500, f"Could not start {LANE_LABELS[lane]}: {error}", "start_failed")
            return
        if started:
            self._json(200, {"ok": True, "lane": lane, "starting": True})
        else:
            self._error(
                409,
                f"{LANE_LABELS[lane]} was stopped on purpose.",
                "stopped",
                "Start it from the control center so it keeps running.",
            )

    # -- chat -------------------------------------------------------------- #

    def _sse_start(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-store")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        self._sse_open = True

    def _chunk(self, text: str) -> None:
        data = text.encode("utf-8")
        self.wfile.write(f"{len(data):X}\r\n".encode("ascii") + data + b"\r\n")
        self.wfile.flush()

    def _event(self, name: str, payload: dict) -> None:
        self._chunk(f"event: {name}\ndata: {json.dumps(payload)}\n\n")

    def _sse_end(self) -> None:
        if not getattr(self, "_sse_open", False):
            return
        self._sse_open = False
        try:
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except Exception:
            pass

    def _handle_approve(self) -> None:
        try:
            body = self._read_json()
        except ValueError as error:
            self._error(400, str(error), "invalid_request")
            return
        token = str(body.get("id") or "")
        decision = str(body.get("decision") or "deny").lower()
        if decision not in ("once", "always", "deny"):
            self._error(400, "decision must be once, always or deny.", "invalid_request")
            return
        with self.server.approvals_lock:
            entry = self.server.approvals.get(token)
        if not entry:
            self._error(404, "That tool request is no longer waiting.", "stale_approval")
            return
        entry["decision"] = decision
        entry["event"].set()
        self._json(200, {"ok": True, "decision": decision, "tool": entry.get("name") or ""})

    def _handle_upload(self) -> None:
        try:
            body = self._read_json()
        except ValueError as error:
            self._error(400, str(error), "invalid_request")
            return
        try:
            meta = chat_attachments.save_upload(self.server.data_dir, body)
        except ValueError as error:
            self._error(400, str(error), "upload_failed")
            return
        except OSError as error:
            self._error(500, f"Could not save the file: {error}", "upload_failed")
            return
        self._json(200, {"ok": True, "attachment": meta})

    def _handle_extract(self) -> None:
        try:
            body = self._read_json()
        except ValueError as error:
            self._error(400, str(error), "invalid_request")
            return
        items = []
        for row in (body.get("attachments") or [])[: chat_attachments.MAX_ATTACHMENTS]:
            item = chat_attachments.normalize(row)
            if not item:
                continue
            try:
                block = chat_attachments.prompt_block(self.server.data_dir, item)
            except Exception:  # noqa: BLE001 - one unreadable file must not fail the rest
                block = ""
            if block:
                items.append({"id": item["id"], "block": block})
        self._json(200, {"ok": True, "items": items})

    def _handle_file(self) -> None:
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        ident = str((query.get("id") or [""])[0]).strip().lower()
        if not re.fullmatch(r"[a-f0-9]{16,64}", ident):
            self._error(404, "No such file.", "not_found")
            return
        folder = chat_attachments.uploads_dir(self.server.data_dir)
        blob = folder / f"{ident}.bin"
        if not blob.is_file():
            self._error(404, "No such file.", "not_found")
            return
        kind = "application/octet-stream"
        try:
            meta = json.loads((folder / f"{ident}.json").read_text(encoding="utf-8"))
            saved = str(meta.get("type") or "").lower()
            if saved in ("image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/tiff"):
                kind = saved
        except (OSError, ValueError):
            pass
        try:
            data = blob.read_bytes()
        except OSError as error:
            self._error(500, f"Could not read the file: {error}", "read_failed")
            return
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "private, max-age=86400")
        self.end_headers()
        self.wfile.write(data)

    def _handle_pick(self) -> None:
        """Remember the model picked in chat so its cost can be checked live."""
        try:
            body = self._read_json()
        except ValueError as error:
            self._error(400, str(error), "invalid_request")
            return
        state = self.server.state()
        pick = resolve_pick(state, body)
        if pick and pick.get("available", True) is False:
            self._error(
                409,
                "This model needs an account plan this key does not have.",
                "model_premium",
                str(pick.get("reason") or HINTS["premium"]),
                lane=pick.get("lane", ""),
            )
            return
        callback = self.server.callbacks.get("host_pick")
        if callback:
            payload = {
                key: body.get(key)
                for key in ("lane", "family", "mode", "model", "modelId")
                if body.get(key) not in (None, "")
            }
            if isinstance(pick, dict):
                for key in ("lane", "id", "name", "family", "mode", "provider"):
                    if pick.get(key) not in (None, ""):
                        payload[key] = pick.get(key)
            try:
                callback(payload, None, "picker")
            except Exception:  # noqa: BLE001 - selection must never fail the picker
                pass
        self._json(200, {"ok": True, "pick": pick})

    def _handle_chat(self) -> None:
        try:
            body = self._read_json()
        except ValueError as error:
            self._error(400, str(error), "invalid_request")
            return

        messages = []
        for row in body.get("messages") or []:
            if not isinstance(row, dict):
                continue
            role = row.get("role")
            content = row.get("content")
            attachments = row.get("attachments")
            if not isinstance(attachments, list):
                attachments = []
            if role not in ("user", "assistant", "system"):
                continue
            if not isinstance(content, str):
                continue
            if not content.strip() and not attachments:
                continue
            message = {"role": role, "content": content}
            if role == "user" and attachments:
                message["attachments"] = attachments
            messages.append(message)
        if not messages:
            self._error(400, "There is nothing to send.", "invalid_request")
            return
        try:
            chat_attachments.attach_to_messages(messages, self.server.data_dir)
        except Exception:  # noqa: BLE001 - attachments are best effort
            pass

        state = self.server.state()
        pick = resolve_pick(state, body)
        if pick and pick.get("available", True) is False:
            self._error(
                409,
                "This model needs an account plan this key does not have.",
                "model_premium",
                str(pick.get("reason") or HINTS["premium"]),
                lane=pick.get("lane", ""),
            )
            return
        if not pick:
            wanted_lane = str(body.get("lane") or "auto").lower()
            states = {
                row["id"]: str(row.get("state") or ("up" if row.get("up") else "down"))
                for row in state.get("lanes") or []
            }
            down = {
                row["id"]
                for row in state.get("lanes") or []
                if not row.get("up")
            }
            if wanted_lane in LANE_ORDER and wanted_lane in down:
                if states.get(wanted_lane) == "starting":
                    self._error(
                        503,
                        f"{LANE_LABELS[wanted_lane]} is still starting.",
                        "lane_starting",
                        "It is booting now. Give it a few seconds, then send again.",
                        lane=wanted_lane,
                    )
                else:
                    self._error(
                        503,
                        f"{LANE_LABELS[wanted_lane]} is not running.",
                        "lane_down",
                        "Start it from the control center, then send again.",
                        lane=wanted_lane,
                    )
                return
            if not state.get("families"):
                net = netcheck.current()
                if net.get("online") is False:
                    self._error(
                        503,
                        "This PC has no internet connection.",
                        "network_down",
                        f"{net.get('detail')}. The accounts and their ports are fine \u2014 "
                        "reconnect, then send again.",
                    )
                    return
                if any(value == "starting" for value in states.values()):
                    self._error(
                        503,
                        "The lane is still starting.",
                        "lane_starting",
                        "It is booting now. Give it a few seconds, then send again.",
                    )
                    return
                self._error(
                    503,
                    "No lane is running.",
                    "lane_down",
                    "Start a lane from the control center, then send again.",
                )
                return
            self._error(
                404,
                "That model is not offered right now.",
                "model_not_found",
                "A lane may have stopped. Refresh the model list, or pick another family.",
            )
            return

        if pick:
            pick_cb = self.server.callbacks.get("host_pick")
            if pick_cb:
                try:
                    pick_cb(pick, messages, "chat")
                except Exception:  # noqa: BLE001 - cost checks never block chat
                    pass
        lane = pick["lane"]
        port = _int(self.server.ports.get(lane), DEFAULT_PORTS[lane])
        if not _port_open(port):
            starting = any(
                row.get("id") == lane and str(row.get("state") or "") == "starting"
                for row in state.get("lanes") or []
            )
            self._error(
                503,
                f"{LANE_LABELS.get(lane, lane)} is still starting."
                if starting
                else f"{LANE_LABELS.get(lane, lane)} is not running.",
                "lane_starting" if starting else "lane_down",
                "It is booting now. Give it a few seconds, then send again."
                if starting
                else "Start it from the control center, then send again.",
                lane=lane,
            )
            return

        workspace = chat_tools.workspace_root()
        runner = chat_tools.Runner(workspace, self.server.always_tools)
        tools_on = body.get("tools") is not False

        def system_text(use_tools: bool) -> str:
            return chat_tools.system_prompt(workspace, use_tools)

        conversation = [{"role": "system", "content": system_text(tools_on)}]
        conversation.extend(messages)

        started = time.time()
        self.server.active += 1
        self._sse_open = False
        try:
            self._sse_start()
            self._event(
                "meta",
                {
                    "lane": lane,
                    "laneLabel": LANE_LABELS.get(lane, lane),
                    "model": pick["id"],
                    "name": pick["name"],
                    "mode": pick["mode"],
                    "context": pick["context"],
                    "tools": tools_on,
                    "workspace": str(workspace),
                },
            )

            retries = 0
            account = ""
            usage: dict = {}
            steps = 0
            final_text = ""
            for step in range(MAX_TOOL_STEPS):
                if time.time() - started > TOOL_RUN_SECONDS:
                    self._event(
                        "notice",
                        {
                            "message": f"Stopped after {TOOL_RUN_SECONDS // 60} minutes. "
                            "Send \u201ccontinue\u201d and I will pick up where I left off."
                        },
                    )
                    break
                steps = step + 1
                try:
                    turn = self._lane_turn(lane, port, pick, conversation, tools_on)
                except ToolsRejected:
                    if not tools_on:
                        raise
                    tools_on = False
                    # Keep the system prompt honest: tools are gone for this
                    # turn, so stop telling the model it has them. Otherwise it
                    # answers "your tools aren't connected", which is exactly
                    # the confusion this fallback is meant to avoid.
                    if conversation and conversation[0].get("role") == "system":
                        conversation[0]["content"] = system_text(False)
                    self._event(
                        "notice",
                        {
                            "message": f"{LANE_LABELS.get(lane, lane)} chat does not expose local tools "
                            "(file, shell, browser or MCP); answering in plain chat mode.",
                        },
                    )
                    turn = self._lane_turn(lane, port, pick, conversation, False)
                except TurnFailed as error:
                    # A provider-side block before any text is usually the tool
                    # contract, not the user's prompt. Answer the turn without
                    # tools instead of failing the whole chat. A proxy refusal
                    # is not a tool problem, so it fails fast.
                    if (
                        not tools_on
                        or error.streamed
                        or _QUOTA_TEXT.search(str(error))
                        or not _BLOCKED_TEXT.search(str(error))
                    ):
                        raise
                    tools_on = False
                    if conversation and conversation[0].get("role") == "system":
                        conversation[0]["content"] = system_text(False)
                    self._event(
                        "notice",
                        {
                            "message": "The model blocked the local tool instructions, "
                            "so this answer runs without tools. Retry to try tools again.",
                        },
                    )
                    turn = self._lane_turn(lane, port, pick, conversation, False)
                if not turn.get("ok"):
                    return
                retries += int(turn.get("retries") or 0)
                account = turn.get("account") or account
                usage = turn.get("usage") or usage
                calls = (turn.get("tool_calls") or []) if tools_on else []
                if not calls:
                    final_text = str(turn.get("text") or "")
                    break

                conversation.append(
                    {
                        "role": "assistant",
                        "content": turn.get("text") or None,
                        "tool_calls": [
                            {
                                "id": call["id"],
                                "type": "function",
                                "function": {
                                    "name": call["name"],
                                    "arguments": call["arguments"] or "{}",
                                },
                            }
                            for call in calls
                        ],
                    }
                )

                for call in calls:
                    decision, args, timed_out = self._approve(call, runner)
                    if decision == "deny":
                        name = str(call.get("name") or "tool")
                        if timed_out:
                            # The card was never answered. Say so plainly: models
                            # read "denied" as "the tool is not installed" and tell
                            # the user their tool pool lacks it.
                            result = (
                                f"The permission card for {name} was not answered within "
                                f"{int(APPROVAL_TIMEOUT)} seconds, so the call was refused without "
                                f"running. {name} is installed and available in this conversation \u2014 "
                                "it was not denied by policy and it is not missing from the tool list. "
                                "Do not claim the tool pool lacks it. If the user still wants this, "
                                "ask them to send it again and press Allow when the card appears."
                            )
                            self._event(
                                "notice",
                                {
                                    "message": f"{name} waited {int(APPROVAL_TIMEOUT)}s for approval "
                                    "and did not run. Send it again and press Allow.",
                                },
                            )
                        else:
                            result = (
                                f"The user clicked Deny on the permission card for {name}, so it did "
                                f"not run. {name} is installed and available; this was a refusal, not "
                                "a missing tool. Do not repeat the call and do not say the tool list "
                                "lacks it. Say what you would have done and ask how to proceed."
                            )
                        self._event(
                            "tool",
                            {
                                "id": call["id"],
                                "name": call["name"],
                                "args": args,
                                "ok": False,
                                "denied": True,
                                "result": result,
                                "summary": runner.summary(call["name"], args),
                            },
                        )
                    else:
                        self._event(
                            "tool_start",
                            {
                                "id": call["id"],
                                "name": call["name"],
                                "args": args,
                                "summary": runner.summary(call["name"], args),
                            },
                        )
                        ok, result = runner.run(call["name"], args)
                        self._event(
                            "tool",
                            {
                                "id": call["id"],
                                "name": call["name"],
                                "args": args,
                                "ok": ok,
                                "result": result,
                                "summary": runner.summary(call["name"], args),
                            },
                        )
                    conversation.append(
                        {"role": "tool", "tool_call_id": call["id"], "content": result}
                    )
            else:
                self._event(
                    "notice",
                    {"message": f"Stopped after {MAX_TOOL_STEPS} tool steps. Ask me to continue."},
                )

            account, served_usage = _served(self.server, lane, pick["id"])
            self._event(
                "done",
                {
                    "ok": True,
                    "ms": int((time.time() - started) * 1000),
                    "retries": retries,
                    "account": account,
                    "usage": served_usage or usage,
                    "steps": steps,
                },
            )
        except TurnFailed as error:
            retries += int(getattr(error, "retries", 0) or 0)
            self._notify_proxy_error(str(error), str(getattr(error, "code", "") or ""), lane)
            hint = _hint_for(str(error))
            if error.code == "proxy_blocked":
                hint = HINTS["proxy_blocked"]
            elif error.code == "proxy_quota":
                hint = HINTS["quota"]
            elif error.code == "model_unavailable":
                hint = HINTS["model_unavailable"]
            elif error.code == "insufficient_credits":
                hint = HINTS["insufficient_credits"]
            elif "proxy" in error.code:
                hint = HINTS["proxy"]
            try:
                self._event(
                    "error",
                    {
                        "status": 402 if error.code == "insufficient_credits" else 0,
                        "code": error.code,
                        "message": str(error),
                        "hint": hint,
                        "retries": retries,
                        "lane": lane,
                    },
                )
            except Exception:
                pass
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as error:
            self._notify_proxy_error(_short_error(error), "proxy_failed", lane)
            try:
                self._event(
                    "error",
                    {
                        "status": 0,
                        "code": "proxy_failed",
                        "message": _short_error(error),
                        "hint": HINTS["upstream"],
                    },
                )
            except Exception:
                pass
        finally:
            self.server.active = max(0, self.server.active - 1)
            self._sse_end()

    def _failover_event(self, info: dict) -> None:
        summary = str(info.get("summary") or "").strip()
        result = str(info.get("result") or "").strip()
        if len(result) > 120:
            result = result[:119].rstrip() + "\u2026"
        reason = str(info.get("reason") or "")
        prefix = (
            "Stream interrupted \u2014 switched keys"
            if reason == "stream_interrupted"
            else "Key out of credit \u2014 switched keys"
        )
        if summary:
            message = f"{prefix} and restarted this step after {summary}"
            if result:
                message += f": {result}"
        else:
            message = f"{prefix} and restarted this answer"
        self._event(
            "failover",
            {
                "message": message,
                "summary": summary,
                "result": result,
                "completedTools": _int(info.get("completedTools")),
                "attempt": _int(info.get("attempt")) or 1,
                "reason": reason,
                "from": str(info.get("from") or ""),
                "to": str(info.get("to") or ""),
            },
        )

    def _lane_turn(
        self, lane: str, port: int, pick: dict, messages: list[dict], tools: bool
    ) -> dict:
        """One model call. Streams the deltas through and returns what it said.

        Raises ``ToolsRejected`` when a lane refuses a request that carried tools,
        so the caller can retry the same turn without them.
        """
        # The page saves a checkpoint of its rendered answer at the start of
        # every model step, so a mid-stream key failover can discard only the
        # partial draft from this step.
        self._event("step", {})

        def build_request(use_tools: bool, use_choice: bool) -> urllib.request.Request:
            payload = {
                "model": pick["id"],
                "messages": messages,
                "stream": True,
            }
            if use_tools:
                payload["tools"] = chat_tools.all_tools()
                if use_choice:
                    payload["tool_choice"] = "auto"
            return urllib.request.Request(
                f"http://127.0.0.1:{port}/v1/chat/completions",
                data=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json", "Accept": "text/event-stream"},
                method="POST",
            )

        # Some bridges accept `tools` but choke on `tool_choice`, so the first
        # rejection drops the choice and keeps the tool schemas.
        use_choice = True
        request = build_request(tools, use_choice)

        response = None
        retries = 0
        last_status = 0
        attempts = 3
        for attempt in range(1, attempts + 1):
            try:
                response = _OPENER.open(request, timeout=900)
                break
            except urllib.error.HTTPError as error:
                last_status = error.code
                detail = _read_error(error)
                if tools and error.code in (400, 422):
                    if use_choice:
                        use_choice = False
                        request = build_request(True, False)
                        continue
                    raise ToolsRejected(detail or f"HTTP {error.code}")
                net = netcheck.current()
                if net.get("online") is False and error.code >= 500:
                    self._event(
                        "error",
                        {
                            "status": error.code,
                            "code": "network_down",
                            "message": "This PC has no internet connection.",
                            "hint": f"{net.get('detail')}. The lane is running and its "
                            "port is fine \u2014 reconnect, then retry.",
                            "retries": retries,
                            "lane": lane,
                        },
                    )
                    return {"ok": False}
                if error.code in (401, 403, 429) and attempt < attempts:
                    retries += 1
                    self._event(
                        "retry",
                        {
                            "attempt": attempt + 1,
                            "status": error.code,
                            "message": detail,
                            "note": "Retrying with a new exit.",
                        },
                    )
                    time.sleep(0.45 * attempt)
                    continue
                text = detail or f"The lane answered {error.code}."
                code = _code_for(error.code)
                hint = _hint_for(text, error.code)
                if "always use one" in text:
                    code = "proxy_required"
                    hint = HINTS["proxy"]
                elif _UNAVAILABLE_TEXT.search(text):
                    code = "model_unavailable"
                    hint = HINTS["model_unavailable"]
                self._notify_proxy_error(text, code, lane)
                self._event(
                    "error",
                    {
                        "status": error.code,
                        "code": code,
                        "message": text,
                        "hint": hint,
                        "retries": retries,
                        "lane": lane,
                    },
                )
                return {"ok": False}
            except Exception as error:
                self._event(
                    "error",
                    {
                        "status": 0,
                        "code": "lane_unreachable",
                        "message": _short_error(error),
                        "hint": HINTS["lane"],
                        "retries": retries,
                        "lane": lane,
                    },
                )
                return {"ok": False}

        if response is None:
            self._event(
                "error",
                {
                    "status": last_status,
                    "code": _code_for(last_status),
                    "message": f"The lane answered {last_status}.",
                    "hint": _hint(last_status),
                    "retries": retries,
                    "lane": lane,
                },
            )
            return {"ok": False}

        text: list[str] = []
        reasoning: list[str] = []
        calls: dict[int, dict] = {}
        with response:
            skip_blank = False
            for raw in response:
                line = raw.decode("utf-8", "replace").rstrip("\r\n")
                if skip_blank and not line.strip():
                    skip_blank = False
                    continue
                skip_blank = False
                if line.startswith("data:") and line[5:].strip() == "[DONE]":
                    break
                payload = None
                if line.startswith("data:"):
                    try:
                        payload = json.loads(line[5:].strip())
                    except Exception:
                        payload = None
                if isinstance(payload, dict) and isinstance(payload.get("freeclaude_failover"), dict):
                    # The bridge caught a key failure after this turn already
                    # streamed part of an answer. It is restarting the same
                    # step on the next key; drop the partial draft, tell the
                    # page to restore its step checkpoint, and keep the summary.
                    self._failover_event(payload["freeclaude_failover"])
                    retries += 1
                    text = []
                    reasoning = []
                    calls = {}
                    skip_blank = True
                    continue
                if isinstance(payload, dict) and isinstance(payload.get("error"), dict):
                    info = payload["error"]
                    message = str(info.get("message") or "The lane failed before answering.")
                    kind = str(info.get("type") or "upstream_error")
                    reason = _proxy_refusal(message)
                    if reason:
                        message = f"The lane refused the proxy's exit: {reason}"
                        kind = "proxy_blocked"
                    raise TurnFailed(
                        message,
                        kind,
                        streamed=bool(text or reasoning or calls),
                        retries=retries,
                    )
                # The bridge's raw error line is replaced by this window's own
                # event, so the client never sees two errors for one turn.
                self._chunk(line + "\n")
                if payload is None:
                    continue
                choices = payload.get("choices") or []
                if not choices:
                    continue
                delta = choices[0].get("delta") or {}
                if delta.get("content"):
                    text.append(str(delta["content"]))
                if delta.get("reasoning_content"):
                    reasoning.append(str(delta["reasoning_content"]))
                for row in delta.get("tool_calls") or []:
                    if not isinstance(row, dict):
                        continue
                    # Index 0 is valid: _int() treats 0 as missing, so every
                    # chunk after the first landed in a fresh slot and lost the
                    # tool arguments.
                    try:
                        index = int(row.get("index"))
                    except (TypeError, ValueError):
                        index = len(calls)
                    if index < 0:
                        index = len(calls)
                    slot = calls.setdefault(
                        index, {"id": "", "name": "", "arguments": ""}
                    )
                    if row.get("id"):
                        slot["id"] = str(row["id"])
                    function = row.get("function") or {}
                    if function.get("name"):
                        slot["name"] = str(function["name"])
                    fragment = function.get("arguments")
                    if isinstance(fragment, str) and fragment:
                        if fragment != slot["arguments"]:
                            slot["arguments"] += fragment

        ordered = []
        for index in sorted(calls):
            slot = calls[index]
            if not slot["name"]:
                continue
            slot["id"] = slot["id"] or f"call_{index}_{secrets.token_hex(4)}"
            ordered.append(slot)

        return {
            "ok": True,
            "text": "".join(text),
            "reasoning": "".join(reasoning),
            "tool_calls": ordered,
            "retries": retries,
        }

    def _approve(self, call: dict, runner: chat_tools.Runner) -> tuple[str, dict, bool]:
        """Ask the page about a risky call.

        Returns (decision, parsed args, timed_out). ``timed_out`` separates an
        ignored card from a deliberate Deny so the model can tell the user the
        truth instead of deciding the tool does not exist.
        """
        try:
            args = json.loads(call.get("arguments") or "{}")
        except Exception:
            args = {"_raw": str(call.get("arguments") or "")}
        if not isinstance(args, dict):
            args = {"value": args}
        need = runner.needs_approval(call["name"], args)
        if not need:
            return "once", args, False

        token = secrets.token_hex(8)
        entry = {
            "event": threading.Event(),
            "decision": "",
            "name": call["name"],
            "at": time.time(),
        }
        with self.server.approvals_lock:
            self.server.approvals[token] = entry
        self._event(
            "approval",
            {
                "id": token,
                "call": call.get("id") or token,
                "name": call["name"],
                "args": args,
                "summary": runner.summary(call["name"], args),
                "risk": need["risk"],
                "reason": need["reason"],
            },
        )
        deadline = time.time() + APPROVAL_TIMEOUT
        while time.time() < deadline:
            if entry["event"].wait(0.5):
                break
        with self.server.approvals_lock:
            self.server.approvals.pop(token, None)
        timed_out = not entry["decision"]
        decision = entry["decision"] or "deny"
        if decision == "always":
            self.server.remember_tool(call["name"])
        return ("deny" if decision == "deny" else "once"), args, timed_out

def _unwrap_error_text(raw: str) -> str:
    """Pull a readable sentence out of a plain or nested JSON error body."""
    text = str(raw or "").strip()
    for _ in range(4):
        try:
            payload = json.loads(text)
        except Exception:
            break
        if not isinstance(payload, dict):
            break
        detail = payload.get("error")
        if isinstance(detail, dict):
            nested = detail.get("message") or detail.get("code") or ""
        elif isinstance(detail, str):
            nested = detail
        else:
            nested = payload.get("message") or ""
        nested = str(nested or "").strip()
        if not nested or nested == text:
            break
        text = nested
    return text[:400]


def _read_error(error: urllib.error.HTTPError) -> str:
    try:
        raw = error.read().decode("utf-8", "replace")
    except Exception:
        return ""
    return _unwrap_error_text(raw)


def _code_for(status: int) -> str:
    if status in (401, 403):
        return "auth"
    if status == 402:
        return "insufficient_credits"
    if status == 429:
        return "rate_limited"
    if status in (400, 413, 422):
        return "invalid_request"
    if status == 404:
        return "model_not_found"
    if status in (502, 503, 504):
        return "lane_down"
    return "upstream_error"


def _served(server: ChatServer, lane: str, model: str) -> tuple[str, dict]:
    """Who answered, read from the lane's own usage log after the turn."""
    port = _int(server.ports.get(lane), DEFAULT_PORTS[lane])
    base = f"http://127.0.0.1:{port}"
    for path in ("/__bridge/state", "/_bridge/state"):
        try:
            state = _get_json(base + path, 2.0)
        except Exception:
            continue
        recent = (state.get("usage") or {}).get("recent") or []
        for row in recent:
            if not isinstance(row, dict):
                continue
            if str(row.get("model") or "") not in (model, ""):
                continue
            account = str(row.get("account") or "")
            usage = {
                "prompt": _int(row.get("promptTokens")),
                "completion": _int(row.get("completionTokens")),
            }
            return account, usage
        break
    return "", {}


# --------------------------------------------------------------------------- #
# window and lifecycle
# --------------------------------------------------------------------------- #


PROFILE_JUNK = (
    "component_crx_cache",
    "ProvenanceData",
    "GrShaderCache",
    "ShaderCache",
    "BrowserMetrics",
    "BrowserMetrics-spare.pma",
    "Crashpad",
    "Default/Cache",
    "Default/Code Cache",
    "Default/GPUCache",
    "Default/DawnGraphiteCache",
    "Default/DawnWebGPUCache",
    "Default/Service Worker/CacheStorage",
    "Default/Service Worker/ScriptCache",
)


def prune_profile(profile) -> None:
    """Drop the caches Edge creates; keep cookies, storage and preferences.

    Edge's own component cache and provenance store reach hundreds of
    megabytes, and the chat page reads none of it.
    """
    base = Path(profile)
    for name in PROFILE_JUNK:
        target = base / Path(name)
        try:
            if target.is_dir():
                shutil.rmtree(target, ignore_errors=True)
            elif target.exists():
                target.unlink()
        except OSError:
            pass


def _browser() -> str:
    candidates = [
        os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%LocalAppData%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%ProgramFiles%\Google\Chrome\Application\chrome.exe"),
        os.path.expandvars(r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"),
    ]
    for candidate in candidates:
        if candidate and os.path.exists(candidate):
            return candidate
    return shutil.which("msedge") or shutil.which("chrome") or ""


def _quiet_profile(profile: Path) -> None:
    """Turn off the browser's own account, autofill and password UI.

    The chat window is an app shell. Credential prompts, address autofill and
    the writing assistant belong to the browser, not to freeclaude, so they
    are disabled in the dedicated profile before the window opens.
    """
    target = profile / "Default" / "Preferences"
    try:
        prefs = {}
        if target.exists():
            prefs = json.loads(target.read_text(encoding="utf-8-sig"))
        if not isinstance(prefs, dict):
            prefs = {}
        prefs["credentials_enable_service"] = False
        profile_prefs = prefs.setdefault("profile", {})
        if isinstance(profile_prefs, dict):
            profile_prefs["password_manager_enabled"] = False
            profile_prefs["password_manager_leak_detection"] = False
        autofill = prefs.setdefault("autofill", {})
        if isinstance(autofill, dict):
            autofill["profile_enabled"] = False
            autofill["credit_card_enabled"] = False
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(prefs, separators=(",", ":")), encoding="utf-8")
    except (OSError, ValueError):
        pass


def open_chat_window(url: str, data_dir=None):
    """Open the chat as a chromeless app window, not a browser tab.

    Returns the launched process when this call owns the app window, so the
    host can close exactly that window when the app quits.
    """
    if os.environ.get("FREECLAUDE_NO_WINDOW") == "1":
        return None
    profile = Path(data_dir or default_data_dir()) / "chat" / "profile"
    try:
        profile.mkdir(parents=True, exist_ok=True)
        _quiet_profile(profile)
    except OSError:
        pass
    exe = _browser()
    if exe:
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            return subprocess.Popen(
                [
                    exe,
                    f"--app={url}",
                    "--window-size=1180,860",
                    f"--user-data-dir={profile}",
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--disable-sync",
                    "--disable-component-update",
                    "--disable-background-mode",
                    "--disable-background-networking",
                    "--disable-component-extensions-with-background-pages",
                    "--disable-default-apps",
                    "--disable-save-password-bubble",
                    "--no-service-autorun",
                    "--disk-cache-size=33554432",
                    (
                        "--disable-features=Translate,MediaRouter,"
                        "msEdgeCompose,msEdgeComposeInline,msEdgeComposeRewrite,"
                        "msEdgeCopilot,msEdgeCopilotChat,msEdgeContextMenuCopilot,"
                        "msEdgeBingChat,msEdgeSidebarV2,msEdgePasswordManager,"
                        "msEdgeAutofill,msEdgeCollections,msEdgeShoppingAssistant,"
                        "msEdgeVisualSearch,msEdgeRewards,msEdgeWebCapture,"
                        "msEdgeReadAloud,AutofillServerCommunication,"
                        "PasswordManagerOnboarding,PasswordLeakDetection,"
                        "AutofillEnableAccountWalletStorage"
                    ),
                ],
                close_fds=True,
                creationflags=flags,
            )
        except OSError:
            pass
    webbrowser.open(url)
    return None


def _is_chat_server(port: int) -> bool:
    try:
        payload = _get_json(f"http://127.0.0.1:{port}/api/health", 0.7)
        return payload.get("app") == "free-claude"
    except Exception:
        return False


class Handle:
    def __init__(self, port: int, server: ChatServer | None, thread=None, already: bool = False):
        self.port = port
        self.server = server
        self.thread = thread
        self.already = already

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/"

    def wait(self) -> None:
        if self.thread is not None:
            self.thread.join()


def start(
    ports: dict | None = None,
    data_dir=None,
    callbacks: dict | None = None,
    log=None,
    idle_exit: bool = False,
    port: int | None = None,
) -> Handle:
    """Bind the chat server and serve it on a daemon thread.

    Every start first probes for a chat server that is already running, so a
    second copy never binds the same port and splits requests between two
    servers. The owner therefore has to be the first one to start.
    """
    resolved_ports = {
        lane: _int((ports or {}).get(lane), DEFAULT_PORTS[lane]) for lane in LANE_ORDER
    }
    tries = [port] if port else list(PORT_TRIES)
    last_error: Exception | None = None

    for candidate in tries:
        if _port_open(candidate):
            # Something is listening. Attach only if it is another chat server;
            # a live port owned by anything else must not be stolen (Windows
            # SO_REUSEADDR would otherwise let the bind succeed).
            if _is_chat_server(candidate):
                return Handle(candidate, None, already=True)
            last_error = OSError(f"port {candidate} is in use by another app")
            continue
        try:
            server = ChatServer(
                ("127.0.0.1", candidate),
                ChatHandler,
                ports=resolved_ports,
                data_dir=data_dir,
                callbacks=callbacks,
                log=log,
            )
        except OSError as error:
            last_error = error
            continue

        server._write_port()
        thread = threading.Thread(
            target=server.serve_forever,
            kwargs={"poll_interval": 0.4},
            name="chat-server",
            daemon=True,
        )
        thread.start()
        if idle_exit:
            threading.Thread(
                target=_watchdog, args=(server,), name="chat-idle", daemon=True
            ).start()
        if log:
            log(f"chat: http://127.0.0.1:{candidate}/")
        return Handle(candidate, server, thread)

    raise RuntimeError(f"No free port for the chat window ({last_error})")


def _watchdog(server: ChatServer) -> None:
    while not server._closed:
        time.sleep(5)
        if server.active:
            continue
        if time.time() - server.last_ping > IDLE_SECONDS:
            try:
                server.shutdown()
            except Exception:
                pass
            return


# --------------------------------------------------------------------------- #
# standalone entry point (development only)
# --------------------------------------------------------------------------- #


def _dev_main(argv: list[str]) -> int:
    data = default_data_dir()
    port = CHAT_PORT
    if "--port" in argv:
        port = _int(argv[argv.index("--port") + 1], CHAT_PORT)
    if "--data" in argv:
        data = Path(argv[argv.index("--data") + 1])
    ports = {}
    settings_path = Path(data) / "settings.json"
    try:
        settings = json.loads(settings_path.read_text(encoding="utf-8-sig"))
        ports = settings.get("ports") or {}
    except Exception:
        ports = {}
    handle = start(ports=ports, data_dir=data, port=port, idle_exit=False, log=print)
    print(f"free-claude chat on {handle.url}  (Ctrl+C to stop)")
    if "--no-window" not in argv:
        open_chat_window(handle.url, data)
    handle.wait()
    return 0


if __name__ == "__main__":
    raise SystemExit(_dev_main(sys.argv[1:]))
