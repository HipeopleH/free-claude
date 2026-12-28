"""Guided setup: the one-button path from a fresh install to working accounts.

The Setup page calls this flow instead of asking a new user to understand
routes, lanes and controllers. One run, in this exact order:

1. check the optional Proxy-tab route; a missing or failing Crawlbase/custom
   route falls back to Direct (Viktor never uses a proxy, and Direct + the
   user's own VPN is the recommended route when an exit change is needed),
2. MailFarm: require a saved VoidCaptcha API key (the flow pauses and asks
   for one before this step when it is missing), then create or refresh
   MailFarm's own dynv6 API key/account and a live `*.dynv6.net` inbox domain
   (no shipped credentials, no separate MailFarm install needed),
3. create a 1min.ai account if one with an API key is not already saved, using
   a fresh MailFarm address and the route checked in step 1,
4. create a Viktor account through MailFarm + native Edge (always direct) if
   no usable one exists,
5. check saved 1min.ai keys and refresh them if necessary, then make sure the
   1min.ai (Create) and Viktor (chat) services are up.

Every step is idempotent: existing working pieces are reused, so pressing the
button again after a failure only finishes what is missing. When MailFarm's
VoidCaptcha key is missing the run pauses with status ``blocked`` so the Setup
page can ask for it and the user resumes. The flow runs on its own thread and
exposes a small view the Setup page polls.
"""

from __future__ import annotations

import threading
import time
from pathlib import Path

STEP_LABELS = {
    "route": "Check the proxy route",
    "mailfarm": "Set up MailFarm (VoidCaptcha)",
    "onemin": "Create a 1min.ai account",
    "viktor": "Create a Viktor account",
    "check": "Check saved accounts + start services",
}

STEP_ORDER = ("route", "mailfarm", "onemin", "viktor", "check")

STEP_HINTS = {
    "route": "The Proxy tab is optional and never touches Viktor. Setup only verifies the active route for chat and 1min.ai; a missing or failing proxy falls back to Direct (use your own VPN on Direct if needed).",
    "mailfarm": "Needs a saved VoidCaptcha API key: creates or refreshes MailFarm's own dynv6 account/API key and a live *.dynv6.net inbox domain (no extra MailFarm install or credentials).",
    "onemin": "Mints a fresh MailFarm address, creates and verifies a 1min.ai account and saves its API key (Create tab only).",
    "viktor": "Creates a Viktor account through MailFarm + native Edge when no usable login is saved. Viktor always connects directly, never through a proxy.",
    "check": "Checks the saved 1min.ai keys, refreshes them when broken, then starts or restarts the 1min.ai and Viktor services.",
}


class _Stopped(Exception):
    """Raised inside the setup thread when the user presses Stop."""


class _StepFailed(Exception):
    """Raised inside a step when the flow cannot continue."""


class _Blocked(Exception):
    """Raised inside a step when the user must supply something first."""


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


class SetupFlow:
    """Runs the guided setup once at a time and exposes the live view."""

    POLL = 0.5

    def __init__(
        self,
        data_dir: Path,
        settings_get,
        settings_save,
        actions: dict | None = None,
        logger=None,
    ) -> None:
        self._settings = settings_get
        self._settings_save = settings_save
        self._actions = dict(actions or {})
        self._host_log = logger
        self._lock = threading.RLock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._shutdown = threading.Event()
        self._status = "idle"
        self._current = ""
        self._note = "Setup has not run yet."
        self._last_error = ""
        self._last_run = ""
        self._finished_at = ""
        self._log: list[str] = []
        self._last_progress = ""
        self._restart_lanes = False
        self._blockers: list[str] = []
        self._blocked_at = ""
        self._steps = {step: self._blank_step(step) for step in STEP_ORDER}
        self._log_file = Path(data_dir) / "setup.log"
        self._load_log()

    # -- persistence --------------------------------------------------------- #

    @staticmethod
    def _blank_step(step: str) -> dict:
        return {
            "id": step,
            "label": STEP_LABELS[step],
            "hint": STEP_HINTS.get(step, ""),
            "status": "pending",
            "detail": STEP_HINTS.get(step, "Waiting for the earlier steps."),
        }

    def _load_log(self) -> None:
        try:
            text = self._log_file.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return
        lines = text.strip().splitlines()[-300:]
        self._log = lines

    def _append_log(self, message: str) -> None:
        message = str(message or "").strip()
        if not message:
            return
        stamp = time.strftime("%H:%M:%S")
        lines = message.splitlines()
        with self._lock:
            for line in lines:
                self._log.append(f"[{stamp}] {line}")
            self._log = self._log[-400:]
            text = "\n".join(self._log) + "\n"
        try:
            self._log_file.parent.mkdir(parents=True, exist_ok=True)
            self._log_file.write_text(text, encoding="utf-8")
        except OSError:
            pass
        if callable(self._host_log):
            try:
                self._host_log(f"setup: {message}")
            except Exception:  # noqa: BLE001 - a logger must not break setup
                pass

    # -- public API ---------------------------------------------------------- #

    def start(self, payload: dict | None = None) -> dict:
        del payload
        with self._lock:
            if self.running():
                view = self.view()
                view["message"] = "Setup is already running."
                return view
            self._stop.clear()
            self._status = "running"
            self._current = ""
            self._last_error = ""
            self._note = "Starting setup\u2026"
            self._last_run = _now()
            self._finished_at = ""
            self._last_progress = ""
            self._restart_lanes = False
            self._blockers = []
            self._blocked_at = ""
            self._steps = {step: self._blank_step(step) for step in STEP_ORDER}
            self._thread = threading.Thread(
                target=self._run, name="setup-flow", daemon=True
            )
            self._thread.start()
        view = self.view()
        view["message"] = "Setup started."
        return view

    def stop(self, payload: dict | None = None) -> dict:
        del payload
        self._stop.set()
        if self.running():
            self._status = "stopping"
            self._note = "Stopping after the current check\u2026"
            self._append_log("stop requested")
        else:
            self._status = "stopped"
            self._note = "Stopped."
        view = self.view()
        view["message"] = "Stopping setup\u2026" if self.running() else "Setup stopped."
        return view

    def update(self, payload: dict | None = None) -> dict:
        del payload
        view = self.view()
        view["message"] = (
            "Setup always runs in the built-in order: check the proxy route, "
            "MailFarm (VoidCaptcha), 1min.ai account, Viktor account, account check."
        )
        return view

    def close(self) -> None:
        self._shutdown.set()
        self._stop.set()

    def running(self) -> bool:
        thread = self._thread
        return bool(thread and thread.is_alive())

    def view(self) -> dict:
        with self._lock:
            running = self.running()
            status = self._status
            if self._stop.is_set() and running:
                status = "stopping"
            steps = [dict(self._steps[step]) for step in STEP_ORDER]
            done_count = sum(1 for step in steps if step["status"] == "done")
            warn_count = sum(1 for step in steps if step["status"] == "warn")
            ready = (
                status == "done"
                and all(step["status"] in ("done", "warn") for step in steps)
            )
            note = self._note
            if not running and status == "stopping":
                status = "stopped"
            return {
                "ok": True,
                "setup": {
                    "status": status,
                    "running": running,
                    "ready": ready,
                    "current": self._current,
                    "note": note,
                    "lastError": self._last_error,
                    "lastRun": self._last_run,
                    "finishedAt": self._finished_at,
                    "steps": steps,
                    "doneCount": done_count,
                    "warnCount": warn_count,
                    "stepCount": len(STEP_ORDER),
                    "order": list(STEP_ORDER),
                    "blocked": bool(self._blockers),
                    "blockedAt": self._blocked_at,
                    "blockers": list(self._blockers),
                    "log": "\n".join(self._log[-200:]),
                },
            }

    # -- thread -------------------------------------------------------------- #

    def _run(self) -> None:
        try:
            self._step_route()
            self._step_mailfarm()
            self._step_onemin()
            self._step_viktor()
            self._step_check()
        except _Blocked as error:
            with self._lock:
                self._status = "blocked"
                self._note = str(error) or "Setup needs something from you before it can continue."
                self._blockers = [self._note]
            self._append_log(f"PAUSED: {self._note}")
        except _Stopped:
            with self._lock:
                self._status = "stopped"
                self._note = "Stopped."
                self._current = ""
            self._append_log("setup stopped")
        except _StepFailed as error:
            message = str(error) or "Setup failed."
            with self._lock:
                if self._current and self._steps[self._current]["status"] == "active":
                    self._steps[self._current]["status"] = "failed"
                    self._steps[self._current]["detail"] = message
                self._status = "failed"
                self._last_error = message
                self._note = message
            self._append_log(f"FAILED: {message}")
        except Exception as error:  # noqa: BLE001 - surface unexpected errors
            message = str(error) or error.__class__.__name__
            with self._lock:
                self._status = "failed"
                self._last_error = message
                self._note = message
            self._append_log(f"FAILED: {message}")
        finally:
            with self._lock:
                self._finished_at = _now()
                self._current = ""
                if self._status == "running":
                    self._status = "done"
                    self._note = "Setup finished."
                elif self._status == "stopping":
                    self._status = "stopped"
                    self._note = "Stopped."
            if self._status == "done":
                self._append_log("setup finished")

    # -- step helpers -------------------------------------------------------- #

    def _check_stop(self) -> None:
        if self._stop.is_set() or self._shutdown.is_set():
            raise _Stopped()

    def _call(self, name: str, *args):
        callback = self._actions.get(name)
        if not callable(callback):
            raise _StepFailed(f"Setup backend is missing the '{name}' action.")
        try:
            return callback(*args)
        except _StepFailed:
            raise
        except Exception as error:  # noqa: BLE001 - turn errors into step failures
            raise _StepFailed(str(error) or error.__class__.__name__) from error

    def _start_step(self, step: str, detail: str) -> None:
        with self._lock:
            self._current = step
            self._last_progress = detail
            self._blockers = []
            self._blocked_at = ""
            row = self._steps[step]
            row["status"] = "active"
            row["detail"] = detail
        self._append_log(f"{STEP_LABELS[step]}: {detail}")

    def _progress(self, step: str, detail: str) -> None:
        detail = str(detail or "").strip()
        if not detail:
            return
        changed = False
        with self._lock:
            row = self._steps[step]
            if row["status"] == "pending":
                row["status"] = "active"
            row["detail"] = detail
            if detail != self._last_progress:
                self._last_progress = detail
                changed = True
        if changed:
            self._append_log(detail)

    def _done(self, step: str, detail: str) -> None:
        with self._lock:
            row = self._steps[step]
            row["status"] = "done"
            row["detail"] = detail
            self._last_progress = detail
        self._append_log(f"{STEP_LABELS[step]} done: {detail}")

    def _warn(self, step: str, detail: str) -> None:
        with self._lock:
            row = self._steps[step]
            row["status"] = "warn"
            row["detail"] = detail
            self._last_progress = detail
        self._append_log(f"{STEP_LABELS[step]} warning: {detail}")

    def _fail_step(self, step: str, message: str) -> None:
        with self._lock:
            row = self._steps[step]
            row["status"] = "failed"
            row["detail"] = message
            self._note = message
            self._last_error = message
        raise _StepFailed(message)

    def _block(self, step: str, message: str) -> None:
        """Pause the run at ``step`` until the user supplies something."""
        with self._lock:
            row = self._steps[step]
            row["status"] = "blocked"
            row["detail"] = message
            self._note = message
            self._blocked_at = step
            self._last_progress = message
        raise _Blocked(message)

    def _wait(self, step: str, probe, timeout: float, label: str):
        deadline = time.time() + max(1.0, float(timeout))
        last_error = ""
        while True:
            self._check_stop()
            try:
                result = probe()
            except _StepFailed:
                raise
            except Exception as error:  # noqa: BLE001 - transient reads are retried
                last_error = str(error) or error.__class__.__name__
                result = None
            if result is not None:
                return result
            if time.time() >= deadline:
                message = f"Timed out waiting for {label}."
                if last_error:
                    message += f" Last error: {last_error}"
                self._fail_step(step, message)
            self._stop.wait(self.POLL)

    # -- steps --------------------------------------------------------------- #

    def _step_route(self) -> None:
        step = "route"
        self._start_step(step, "Checking the Proxy tab route (optional; Viktor never uses a proxy).")
        result = self._call("prepare_route") or {}
        mode = str(result.get("mode") or "direct")
        note = str(result.get("note") or "").strip()
        if result.get("changed"):
            self._restart_lanes = True
        if result.get("warning") or result.get("fallback"):
            self._warn(step, note or f"Using {mode}; use your own VPN on Direct if needed.")
            return
        if not note:
            note = (
                "Direct: the Proxy tab is untouched and Viktor always connects directly. "
                "For chat or 1min.ai, use your own VPN on Direct if this PC is refused or rate-limited."
            )
        self._done(step, note)

    def _step_onemin(self) -> None:
        step = "onemin"
        self._start_step(step, "Checking for a saved 1min.ai account.")
        view = self._call("onemin_view") or {}
        ready = [row for row in (view.get("accounts") or []) if row.get("hasApiKey")]
        if ready:
            row = ready[0]
            tail = str(row.get("apiKeyTail") or "")
            suffix = f" (key ending {tail})" if tail else ""
            self._done(
                step,
                f"Existing 1min.ai account ready: {row.get('email')}{suffix}.",
            )
            return
        if view.get("accounts"):
            self._progress(step, "Found a 1min.ai account without a key; refreshing its key.")
            try:
                self._call("onemin_refresh")
            except Exception as error:  # noqa: BLE001 - fall back to a fresh account
                self._progress(step, f"Key refresh did not work: {error}")
            view = self._call("onemin_view") or {}
            ready = [row for row in (view.get("accounts") or []) if row.get("hasApiKey")]
            if ready:
                row = ready[0]
                tail = str(row.get("apiKeyTail") or "")
                suffix = f" (key ending {tail})" if tail else ""
                self._done(
                    step,
                    f"1min.ai key refreshed for {row.get('email')}{suffix}.",
                )
                return

        if not view.get("running"):
            result = self._call("onemin_start") or {}
            if not result.get("running") and str(result.get("status") or "") == "failed":
                self._fail_step(
                    step,
                    str(
                        result.get("lastError")
                        or result.get("note")
                        or "1min.ai account creation could not start."
                    ),
                )

        def probe():
            current = self._call("onemin_view") or {}
            state = str(current.get("status") or "")
            rows = list(current.get("accounts") or [])
            with_key = [row for row in rows if row.get("hasApiKey")]
            if current.get("running"):
                self._progress(
                    step,
                    str(current.get("note") or "Creating a 1min.ai account\u2026"),
                )
                return None
            if with_key:
                return current
            if state == "failed":
                self._fail_step(
                    step,
                    str(
                        current.get("lastError")
                        or current.get("note")
                        or "1min.ai account creation failed."
                    ),
                )
            self._fail_step(
                step,
                str(
                    current.get("lastError")
                    or current.get("note")
                    or "1min.ai account creation stopped before saving a key."
                ),
            )

        result = self._wait(step, probe, 900.0, "1min.ai account creation")
        rows = [row for row in (result.get("accounts") or []) if row.get("hasApiKey")]
        row = rows[0] if rows else {}
        tail = str(row.get("apiKeyTail") or "")
        suffix = f" (key ending {tail})" if tail else ""
        self._done(step, f"Created 1min.ai account {row.get('email')}{suffix}.")

    def _step_mailfarm(self) -> None:
        step = "mailfarm"
        self._start_step(step, "Checking for a saved VoidCaptcha API key.")

        def wait_job(label: str, done_pred):
            def probe():
                current = self._call("mailfarm_view") or {}
                if not current.get("online"):
                    self._fail_step(
                        step,
                        str(current.get("error") or "MailFarm's local API is not answering."),
                    )
                job = current.get("job") if isinstance(current.get("job"), dict) else {}
                job_status = str(job.get("status") or "").lower()
                if job_status in ("queued", "running"):
                    self._progress(
                        step,
                        str(job.get("progress") or job.get("label") or f"{label}\u2026"),
                    )
                    return None
                if job_status == "failed":
                    message = str(job.get("error") or job.get("message") or f"{label} failed.")
                    if str(job.get("kind") or "").lower() == "domain":
                        message += (
                            " The zone stays in MailFarm; pressing Start Setup again "
                            "reuses it instead of creating a new domain."
                        )
                    self._fail_step(step, message)
                if job_status == "cancelled":
                    self._fail_step(step, f"{label} was stopped.")
                if done_pred(current):
                    return current
                if job_status == "done":
                    self._fail_step(
                        step,
                        str(
                            job.get("error")
                            or job.get("message")
                            or f"{label} finished but did not produce a usable result."
                        ),
                    )
                self._progress(step, str(job.get("message") or f"{label}\u2026"))
                return None

            return self._wait(step, probe, 600.0, label)

        view = self._call("mailfarm_view", True) or {}
        if not view.get("online"):
            self._fail_step(
                step,
                str(view.get("error") or "MailFarm's local API is not answering."),
            )
        if not view.get("hasVoidcaptcha"):
            self._block(
                step,
                "Enter a VoidCaptcha API key before MailFarm setup can continue. "
                "Paste the key below and save it; setup will continue from this step.",
            )
        dyn = view.get("dynv6") if isinstance(view.get("dynv6"), dict) else {}
        dyn_saved = bool(
            dyn.get("tokenValid") is None
            and dyn.get("hasToken")
            and dyn.get("hasAccount")
            and not dyn.get("pending")
        )
        if not ((dyn.get("tokenValid") is True or dyn_saved) and dyn.get("hasAccount")):
            self._progress(step, "Creating or refreshing the dynv6 API key with VoidCaptcha.")
            try:
                self._call("mailfarm_ensure_dynv6") or {}
            except _StepFailed as error:
                # A job left running from an earlier attempt is fine: wait for it.
                if "already" not in str(error).lower() and "running" not in str(error).lower():
                    raise
            def dyn_ready(cur: dict) -> bool:
                row = cur.get("dynv6") if isinstance(cur.get("dynv6"), dict) else {}
                saved = bool(
                    row.get("tokenValid") is None
                    and row.get("hasToken")
                    and row.get("hasAccount")
                    and not row.get("pending")
                )
                return bool((row.get("tokenValid") is True or saved) and row.get("hasAccount"))

            view = wait_job("MailFarm dynv6 API key", dyn_ready)
        if not view.get("liveDomains"):
            resumable_rows = [
                row for row in (view.get("domains") or [])
                if isinstance(row, dict)
                and str(row.get("verdict") or "") in ("pending", "error")
                and str(row.get("domain") or "")
                and str(row.get("inbox") or "")
            ]
            resumable_rows.sort(key=lambda row: str(row.get("createdAt") or ""), reverse=True)
            if resumable_rows:
                zone = str(resumable_rows[0].get("domain") or "")
                self._progress(
                    step,
                    f"Retrying existing MailFarm domain {zone} "
                    "(DNS may still be propagating; Setup reuses this domain)...",
                )
            else:
                self._progress(step, "Creating a live MailFarm domain for signup emails.")
            last_error = ""
            for _attempt in range(4):
                try:
                    self._call("mailfarm_create_domain") or {}
                    last_error = ""
                    break
                except _StepFailed as error:
                    last_error = str(error)
                    lower = last_error.lower()
                    if "already" in lower or "running" in lower:
                        # An earlier domain job is still active; wait for it.
                        last_error = ""
                        break
                    if "exists" not in lower and "pick another" not in lower:
                        break
            if last_error:
                self._fail_step(step, last_error)
            view = wait_job(
                "MailFarm domain creation",
                lambda cur: bool(cur.get("liveDomains")),
            )
        domains = [str(zone) for zone in (view.get("liveDomains") or []) if str(zone)]
        key_note = ("VoidCaptcha key saved" if view.get("hasVoidcaptcha") is not False
                    else "VoidCaptcha key not detected")
        self._done(
            step,
            f"MailFarm ready: {key_note}, dynv6 API key valid"
            + (f", live domain {domains[0]}" if domains else "")
            + ".",
        )

    def _step_viktor(self) -> None:
        step = "viktor"
        self._start_step(step, "Checking for a usable Viktor account.")
        view = self._call("viktor_view") or {}
        rows = list(view.get("accounts") or [])
        usable = [
            row
            for row in rows
            if row.get("hasToken")
            and not row.get("expired")
            and str(row.get("status") or "").lower() not in ("dead", "banned", "expired", "rejected")
        ]
        if usable:
            email = str(usable[0].get("email") or "")
            self._done(step, f"Existing Viktor account ready{': ' + email if email else ''}.")
            return
        self._progress(step, "No usable Viktor account yet; creating one with MailFarm + Edge.")
        try:
            started = self._call("viktor_start") or {}
        except _StepFailed as error:
            self._fail_step(step, f"Viktor account creation could not start: {error}")
        if not started.get("running") and str(started.get("status") or "") == "failed":
            self._fail_step(
                step,
                str(
                    started.get("lastError")
                    or started.get("note")
                    or "Viktor account creation could not start."
                ),
            )

        def probe():
            current = self._call("viktor_view") or {}
            state = str(current.get("status") or "")
            accounts = list(current.get("accounts") or [])
            good = [
                row
                for row in accounts
                if row.get("hasToken")
                and not row.get("expired")
                and str(row.get("status") or "").lower() not in ("dead", "banned", "expired", "rejected")
            ]
            if current.get("running"):
                self._progress(
                    step,
                    str(current.get("note") or "Creating a Viktor account\u2026"),
                )
                return None
            if good and state in ("done", "idle", "running"):
                return current
            if state == "failed":
                self._fail_step(
                    step,
                    str(
                        current.get("lastError")
                        or current.get("note")
                        or "Viktor account creation failed."
                    ),
                )
            if good:
                return current
            self._fail_step(
                step,
                str(
                    current.get("lastError")
                    or current.get("note")
                    or "Viktor account creation stopped."
                ),
            )

        view = self._wait(step, probe, 900.0, "Viktor account creation")
        accounts = [
            row
            for row in (view.get("accounts") or [])
            if row.get("hasToken") and not row.get("expired")
        ]
        email = str(accounts[0].get("email") or "") if accounts else ""
        self._done(
            step,
            f"Viktor account ready{': ' + email if email else ''}; it will serve chat after the startup check.",
        )

    def _step_check(self) -> None:
        step = "check"
        self._start_step(step, "Checking saved accounts and services.")

        # -- 1min.ai key startup check (only refreshes when every key failed) --
        self._progress(step, "Checking saved 1min.ai API keys.")
        before = (self._call("onemin_auto_view") or {}).get("startup") or {}
        before_at = str(before.get("at") or "")
        before_state = str(before.get("status") or "")
        self._call("onemin_auto_check") or {}

        def om_probe():
            auto = self._call("onemin_auto_view") or {}
            startup = auto.get("startup") or {}
            if auto.get("creating"):
                self._progress(step, "A 1min.ai refresh is adding an account; waiting for it.")
                return None
            state = str(startup.get("status") or "")
            at = str(startup.get("at") or "")
            fresh = at != before_at or state != before_state
            if startup.get("done") and fresh and state != "checking":
                return startup
            if state == "failed" and fresh:
                return startup
            self._progress(step, str(startup.get("note") or "Checking saved 1min.ai keys."))
            return None

        startup = self._wait(step, om_probe, 300.0, "1min.ai startup check")
        om_state = str(startup.get("status") or "")
        om_note = str(startup.get("note") or "")
        if om_state == "ok":
            self._progress(step, om_note or "1min.ai API keys answered.")
        elif om_state in ("needs-attention", "failed"):
            self._progress(step, om_note or "1min.ai keys need attention.")

        # -- lanes: start what is down; restart when the route changed --------
        self._progress(step, "Checking the 1min.ai and Viktor services.")
        lanes = self._call("lanes_view") or {}
        down = [name for name in ("onemin", "viktor") if not lanes.get(name, {}).get("up")]
        restarted = False
        if self._restart_lanes or down:
            if self._restart_lanes:
                self._progress(step, "Restarting services so they use the current setup.")
                targets = ["onemin", "viktor"]
                self._call("lanes_refresh", targets)
                restarted = True
            else:
                self._progress(step, "Starting the services that are down.")
                self._call("lanes_ensure")
        deadline = time.time() + 45.0
        while True:
            self._check_stop()
            lanes = self._call("lanes_view") or {}
            down = [name for name in ("onemin", "viktor") if not lanes.get(name, {}).get("up")]
            if not down:
                break
            if time.time() >= deadline:
                if not restarted:
                    self._progress(step, "Refreshing services that did not come up.")
                    self._call("lanes_refresh", down)
                    restarted = True
                    deadline = time.time() + 45.0
                    continue
                errors = []
                for name in down:
                    row = lanes.get(name) or {}
                    errors.append(
                        f"{name}: {row.get('lastError') or row.get('state') or 'not up'}"
                    )
                self._fail_step(
                    step,
                    "Services did not come up (" + "; ".join(errors) + ").",
                )
            self._progress(
                step,
                "Waiting for the services: "
                + ", ".join(down)
                + "\u2026",
            )
            self._stop.wait(1.0)
        up_notes = []
        for name in ("onemin", "viktor"):
            row = lanes.get(name) or {}
            accounts = int(row.get("accounts") or 0)
            up_notes.append(f"{name} up ({accounts} account{'s' if accounts != 1 else ''})")
        detail = "; ".join(up_notes) + "."
        if restarted:
            detail += " Services were refreshed."
        if om_state in ("needs-attention", "failed"):
            self._warn(
                step,
                detail
                + " 1min.ai keys still need attention: "
                + (om_note or "refresh them on the 1min.ai tab."),
            )
            return
        self._done(step, detail)
