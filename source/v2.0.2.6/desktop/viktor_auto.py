"""Automatic Viktor account replacement when the saved logins run out of funds.

The Node chat bridge marks an account ``lowFunds`` when Viktor answers 402 or
an out-of-credits / plan-limit error. It stops routing to that account. This
controller watches the bridge health and, when no usable account is left but
at least one was drained, runs the normal ``viktor_lane.Viktor`` signup once on
its own thread. The fresh account is appended to the same accounts file the
bridge hot-reloads.

One creation at a time. There is no daily cap. A failed signup cools down for
``RETRY_AFTER_S`` so a broken MailFarm or VoidCaptcha setting cannot spin the
browser in a loop. The setting lives at ``settings["viktor"]["autoCreate"]``
(default on) and is persisted by the host.
"""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path

RETRY_AFTER_S = 45.0
POLL_S = 4.0
ERROR_RETRY_S = 10.0


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


class ViktorAuto:
    def __init__(self, data_dir: Path, viktor, bridge, settings_get, log=None):
        self.viktor = viktor
        self.bridge = bridge
        self._settings_get = settings_get
        self._log = log or (lambda _msg: None)
        self.state_path = Path(data_dir) / "viktor" / "auto-state.json"
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._creating = False
        self._cooldown_until = 0.0
        self._status = "idle"
        self._note = "Watching for out-of-funds accounts."
        self._last_error = ""
        self._last_created_email = ""
        self._last_created_at = ""
        self._load_state()
        self._thread = threading.Thread(target=self._loop, name="viktor-auto", daemon=True)
        self._thread.start()

    # -- state ---------------------------------------------------------------- #

    def _load_state(self) -> None:
        try:
            raw = json.loads(self.state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(raw, dict):
            return
        self._last_created_email = str(raw.get("lastCreatedEmail") or "")
        self._last_created_at = str(raw.get("lastCreatedAt") or "")

    def _persist(self) -> None:
        try:
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.state_path.with_suffix(".json.tmp")
            tmp.write_text(
                json.dumps(
                    {
                        "lastCreatedEmail": self._last_created_email,
                        "lastCreatedAt": self._last_created_at,
                    },
                    indent=2,
                ),
                encoding="utf-8",
            )
            tmp.replace(self.state_path)
        except OSError as error:
            self._log(f"viktor-auto: could not save state: {error}")

    def enabled(self) -> bool:
        try:
            settings = self._settings_get() or {}
        except Exception:  # noqa: BLE001 - settings callback is external
            return True
        block = settings.get("viktor") if isinstance(settings, dict) else None
        if not isinstance(block, dict):
            return True
        return bool(block.get("autoCreate", True))

    def running(self) -> bool:
        return bool(self._creating or self.viktor.running())

    def view(self, health: dict | None = None) -> dict:
        # Callers that already probed the bridge pass the health payload so a
        # page load never waits on the same dead loopback port twice.
        health = (self.bridge.health() if health is None else health) or {}
        return {
            "enabled": self.enabled(),
            "running": self.running(),
            "status": self._status,
            "note": self._note,
            "lastError": self._last_error,
            "lastCreatedEmail": self._last_created_email,
            "lastCreatedAt": self._last_created_at,
            "lowFunds": int(health.get("lowFunds") or 0),
            "healthy": int(health.get("healthy") or 0),
            "cooldownSeconds": max(0, int(self._cooldown_until - time.time())),
        }

    # -- action --------------------------------------------------------------- #

    def _log_line(self, message: str) -> None:
        try:
            self._log(f"viktor-auto: {message}")
        except Exception:  # noqa: BLE001 - logger is best effort
            pass

    def _auto_disabled(self) -> None:
        self._status = "disabled"
        self._note = "Automatic Viktor account replacement is off."

    def _loop(self) -> None:
        while not self._stop.wait(POLL_S):
            try:
                self._tick()
            except Exception as error:  # noqa: BLE001 - never kill the watcher
                self._status = "error"
                self._last_error = str(error)[:240]
                self._note = "Auto-create check hit an error; will retry."
                self._log_line(self._last_error)
                time.sleep(ERROR_RETRY_S)

    def _tick(self) -> None:
        if not self.enabled():
            self._auto_disabled()
            return
        if self._creating or self.viktor.running():
            self._status = "creating"
            self._note = "Creating a Viktor account with MailFarm + Edge."
            return
        now = time.time()
        if now < self._cooldown_until:
            self._status = "cooldown"
            self._note = "Waiting before retrying a Viktor signup."
            return
        health = self.bridge.health()
        if not isinstance(health, dict):
            self._status = "bridge-down"
            self._note = "The Viktor bridge is not answering; waiting for it."
            return
        healthy = int(health.get("healthy") or 0)
        low = int(health.get("lowFunds") or 0)
        if healthy > 0:
            self._status = "ok"
            self._note = f"{healthy} funded Viktor account{'s' if healthy != 1 else ''} available."
            return
        if low <= 0:
            self._status = "idle"
            self._note = "No funded Viktor login is saved yet."
            return
        self.start_create("all saved Viktor accounts are out of funds")

    def start_create(self, reason: str = "manual") -> bool:
        with self._lock:
            if self._creating or self.viktor.running():
                return False
            self._creating = True
            self._cooldown_until = time.time() + RETRY_AFTER_S
            self._status = "creating"
            self._note = "Creating a fresh Viktor account with MailFarm + Edge."
            self._last_error = ""
        self._log_line(f"creating a new Viktor account ({reason})")
        before = {str(row.get("email") or "").lower() for row in self.viktor.accounts(200)}

        def work() -> None:
            error = ""
            try:
                self.viktor.start({"attempts": 2})
                while not self._stop.wait(2.0) and self.viktor.running():
                    pass
                if self._stop.is_set():
                    self.viktor.stop()
            except Exception as exc:  # noqa: BLE001 - surfaced in view
                error = str(exc)[:240]
            with self._lock:
                self._creating = False
                rows = self.viktor.accounts(200)
                fresh = [row for row in rows if str(row.get("email") or "").lower() not in before]
                if fresh:
                    self._last_created_email = str(fresh[-1].get("email") or "")
                    self._last_created_at = _now_iso()
                    self._persist()
                    self._status = "created"
                    self._note = f"New Viktor account saved: {self._last_created_email}"
                    self._cooldown_until = 0.0
                else:
                    detail = error or str(getattr(self.viktor, "_last_error", "") or "")
                    self._last_error = detail
                    self._status = "failed" if detail else "idle"
                    self._note = (
                        f"Viktor signup did not finish: {detail}"
                        if detail
                        else "Viktor signup ended without a new account; will retry."
                    )
                if self._status != "created":
                    self._cooldown_until = time.time() + RETRY_AFTER_S
            self._log_line(self._note)

        threading.Thread(target=work, name="viktor-auto-create", daemon=True).start()
        return True

    def close(self) -> None:
        self._stop.set()
