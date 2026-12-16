"""APIModels tab: its own lane in the control center.

APIModels uses the shared Proxy page route (direct, the free list,
SimplyProxies or a custom exit) for account creation only. One run:

1. rents a temp.tf plus-address on the real outlook.com / hotmail.com pool,
2. requests the signup code and reads the six-digit mail from temp.tf,
3. finishes the NextAuth credentials signup (email + code + password),
4. confirms the automatic starter credit is on the account,
5. mints an API key and saves the account row.

If APIModels answers ``challenge_required`` the Node runner mints a Turnstile
token through the same exit (a real headed browser moved off-screen) and
retries. The chat lane itself is ``bridge.mjs``: an OpenAI-compatible loopback
proxy in front of https://api.apimodels.app/v1 that rotates saved API keys.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
import urllib.parse
from pathlib import Path

import account_store


def _redact_proxy(value: str | None) -> str:
    raw = str(value or "").strip()
    if not raw:
        return ""
    try:
        has_scheme = "://" in raw
        parsed = urllib.parse.urlsplit(raw if has_scheme else f"http://{raw}")
        scheme = parsed.scheme or "http"
        host = parsed.hostname or ""
        port = parsed.port
        return f"{scheme}://{host}{':' + str(port) if port else ''}"
    except Exception:  # noqa: BLE001 - display only
        return "proxy"


class Apimodels:
    def __init__(
        self,
        data_dir: Path,
        settings_get,
        settings_save,
        node_lookup,
        logger,
        route_exits=None,
        route_summary=None,
    ) -> None:
        self._data_dir = Path(data_dir)
        self._settings_get = settings_get
        self._settings_save = settings_save
        self._node_lookup = node_lookup
        self._log = logger
        self._route_exits = route_exits or (lambda: {"mode": "direct", "urls": [], "note": ""})
        self._route_summary = route_summary or (
            lambda: {"mode": "direct", "count": 0, "note": ""}
        )
        self.state_dir = self._data_dir / "apimodels"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.log_file = self.state_dir / "run.log"
        self._lock = threading.Lock()
        self._proc: subprocess.Popen | None = None
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._status = "idle"
        self._note = ""
        self._last_error = ""
        self._active_proxy = ""

    # -- folder / process --------------------------------------------------- #

    def folder(self) -> Path | None:
        custom = os.environ.get("FREECLAUDE_APIMODELS") or ""
        candidates = [Path(custom)] if custom else []
        here = Path(__file__).resolve().parent
        bundle = Path(getattr(sys, "_MEIPASS", here))
        candidates += [
            here / "apimodels",
            here.parent / "apimodels",
            bundle / "apimodels",
            bundle / "apimodels-node",
            bundle.parent / "apimodels",
        ]
        for candidate in candidates:
            try:
                if (candidate / "signup.js").is_file():
                    return candidate.resolve()
            except OSError:
                continue
        return None

    def node(self) -> str:
        try:
            return self._node_lookup() or ""
        except Exception:
            return ""

    def running(self) -> bool:
        thread = self._thread
        return bool(thread and thread.is_alive())

    def route(self) -> dict:
        try:
            summary = self._route_summary() or {}
        except Exception:  # noqa: BLE001 - a broken settings read must not blank the panel
            summary = {}
        mode = str(summary.get("mode") or "direct")
        return {
            "mode": mode,
            "count": int(summary.get("count") or 0),
            "note": str(summary.get("note") or ""),
        }

    # -- views -------------------------------------------------------------- #

    def auto_delete_dead(self) -> bool:
        try:
            settings = self._settings_get() or {}
        except Exception:  # noqa: BLE001 - a broken settings read must not blank the panel
            settings = {}
        info = settings.get("apimodels") if isinstance(settings, dict) else None
        return bool(isinstance(info, dict) and info.get("auto_delete_dead"))

    def accounts_path(self) -> Path:
        return self.state_dir / "state" / "accounts.jsonl"

    def _rows(self) -> list[dict]:
        return [
            row
            for row in account_store.latest_rows(self.accounts_path())
            if row.get("apiKey")
        ]

    def dead_count(self) -> int:
        return sum(1 for row in self._rows() if account_store.is_dead(row))

    def sweep_dead(self) -> list[str]:
        try:
            removed = account_store.delete_accounts(self.accounts_path(), dead_only=True)
        except Exception as error:  # noqa: BLE001 - surfaced in the log, never blanks the panel
            self._append_log(f"could not delete dead accounts: {error}")
            return []
        if removed:
            self._append_log(f"auto-deleted {len(removed)} dead account(s): {', '.join(removed)}")
        return removed

    def delete_dead(self) -> list[str]:
        try:
            removed = account_store.delete_accounts(self.accounts_path(), dead_only=True)
        except Exception as error:  # noqa: BLE001
            raise ValueError(f"Could not delete dead APIModels accounts: {error}") from error
        if removed:
            self._append_log(f"deleted {len(removed)} dead account(s): {', '.join(removed)}")
        return removed

    def delete_account(self, email: str) -> list[str]:
        normalized = account_store.normalize_email(email)
        if not normalized:
            raise ValueError("Choose an APIModels account to delete.")
        try:
            removed = account_store.delete_accounts(self.accounts_path(), emails=[normalized])
        except Exception as error:  # noqa: BLE001
            raise ValueError(f"Could not delete the APIModels account: {error}") from error
        if removed:
            self._append_log(f"deleted account: {', '.join(removed)}")
        return removed

    def view(self) -> dict:
        folder = self.folder()
        route = self.route()
        if self.auto_delete_dead():
            self.sweep_dead()
        return {
            "ok": True,
            "apimodels": {
                "mode": route["mode"],
                "routeCount": route["count"],
                "routeNote": route["note"],
                "running": self.running(),
                "status": self._status,
                "note": self._note,
                "lastError": self._last_error,
                "activeProxy": self._active_proxy,
                "autoDeleteDead": self.auto_delete_dead(),
                "deadCount": self.dead_count(),
                "accounts": self.accounts(50),
                "log": self.log_text(120),
                "folder": str(folder or ""),
                "node": bool(self.node()),
                "stateDir": str(self.state_dir),
            },
        }

    def accounts(self, limit: int = 10) -> list[dict]:
        rows = sorted(
            self._rows(),
            key=lambda row: str(row.get("savedAt") or ""),
            reverse=True,
        )
        out = []
        for row in rows[:limit]:
            key = str(row.get("apiKey") or "")
            hint = f"{key[:3]}\u2026{key[-4:]}" if len(key) > 8 else ("saved" if key else "")
            credits = row.get("credits")
            try:
                credits = float(credits) if credits is not None else None
            except (TypeError, ValueError):
                credits = None
            reason = account_store.dead_reason(row)
            out.append(
                {
                    "email": str(row.get("email") or ""),
                    "status": str(row.get("status") or ""),
                    "userId": str(row.get("userId") or ""),
                    "verified": bool(row.get("verified") or row.get("claimed")),
                    "claimed": bool(row.get("claimed")),
                    "credits": credits,
                    "bonus": row.get("bonus"),
                    "keyName": str(row.get("keyName") or ""),
                    "keyHint": hint,
                    "keyVerified": bool(row.get("keyVerified")),
                    "proxy": str(row.get("proxy") or ""),
                    "savedAt": str(row.get("savedAt") or ""),
                    "dead": bool(reason),
                    "deadReason": reason,
                }
            )
        return out

    def log_text(self, lines: int = 120) -> str:
        try:
            text = self.log_file.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""
        return "\n".join(text.strip().splitlines()[-lines:])

    def _append_log(self, message: str, stamp: bool = True) -> None:
        if not message:
            return
        prefix = f"[{time.strftime('%H:%M:%S')}] " if stamp else ""
        try:
            with self.log_file.open("a", encoding="utf-8") as handle:
                for line in str(message).splitlines():
                    handle.write(f"{prefix}{line}\n")
            if self.log_file.stat().st_size > 512 * 1024:
                keep = self.log_file.read_text(encoding="utf-8", errors="replace").splitlines()[-800:]
                self.log_file.write_text("\n".join(keep) + "\n", encoding="utf-8")
        except OSError:
            pass

    # -- actions ------------------------------------------------------------ #

    def start(self, payload: dict | None = None) -> dict:
        with self._lock:
            if self.running():
                return {**self.view(), "message": "A run is already in progress."}
            if not self.node():
                raise ValueError("Node.js was not found (install it or set node_path).")
            if not self.folder():
                raise ValueError("The APIModels folder is missing from this build.")
            route = self._route_exits() or {}
            mode = str(route.get("mode") or "direct")
            exits = [str(url) for url in (route.get("urls") or []) if str(url).strip()]
            self._stop.clear()
            self._status = "starting"
            self._last_error = ""
            self._active_proxy = ""
            self._note = "Starting the APIModels signup run\u2026"
            self._append_log(f"--- run start ({mode}, {len(exits)} exit(s)) ---")
            if route.get("note"):
                self._append_log(str(route["note"]))
            self._thread = threading.Thread(target=self._pipeline, args=(mode, exits), daemon=True)
            self._thread.start()
        return {**self.view(), "message": "APIModels run started."}

    def stop(self, payload: dict | None = None) -> dict:
        self._stop.set()
        proc = self._proc
        if proc and proc.poll() is None:
            self._kill(proc)
        self._status = "stopping"
        self._note = "Stopping\u2026"
        self._append_log("stop requested")
        return self.view()

    # -- pipeline ----------------------------------------------------------- #

    def _pipeline(self, mode: str, exits: list[str]) -> None:
        try:
            if not exits:
                attempts: list[str | None] = [None]
                self._append_log("route: direct (this PC)")
            else:
                attempts = list(exits[:4])
                self._append_log(f"route: {mode}; trying up to {len(attempts)} exit(s)")

            last_failure = ""
            for index, proxy in enumerate(attempts):
                if self._stop.is_set():
                    self._status = "idle"
                    self._active_proxy = ""
                    self._note = "Stopped."
                    return
                label = _redact_proxy(proxy) if proxy else "this PC"
                self._status = "starting"
                self._active_proxy = label if proxy else ""
                self._note = (
                    f"Creating an APIModels account via {label}\u2026"
                    if proxy
                    else "Creating an APIModels account from this PC\u2026"
                )
                self._append_log(f"--- attempt {index + 1}/{len(attempts)} via {label} ---")
                code, output = self._run_signup(proxy)
                result = self._result(output)
                if self._stop.is_set():
                    self._status = "idle"
                    self._active_proxy = ""
                    self._note = "Stopped."
                    return
                if code == 0 and result and result.get("ok"):
                    account = result.get("account") if isinstance(result.get("account"), dict) else {}
                    email = str(result.get("email") or account.get("email") or "")
                    credits = account.get("credits")
                    try:
                        credit_text = f"${float(credits):.2f} credit claimed, "
                    except (TypeError, ValueError):
                        credit_text = ""
                    self._status = "done"
                    self._active_proxy = label if proxy else ""
                    self._note = (
                        f"Account {email} created: {credit_text}API key minted."
                        if email
                        else f"Account created: {credit_text}API key minted."
                    )
                    self._append_log(f"result: active ({email or 'account saved'})")
                    return
                error = ""
                if isinstance(result, dict):
                    error = str(result.get("error") or result.get("code") or "")
                if not error:
                    error = "The signup did not complete; see the log for the target's reason."
                last_failure = error
                self._last_error = error
                self._append_log(f"attempt failed via {label}: {error}")

            self._status = "idle"
            self._active_proxy = ""
            self._note = last_failure or "No account this time. The log has the target's reason."
        except Exception as error:  # noqa: BLE001 - surfaced in the panel
            self._status = "idle"
            self._last_error = str(error)
            self._note = str(error)
            self._append_log(f"error: {error}")
            self._log(f"apimodels: {error}")
        finally:
            with self._lock:
                self._proc = None

    def _run_signup(self, proxy: str | None) -> tuple[int, str]:
        folder = self.folder()
        node = self.node()
        if not folder or not node:
            raise RuntimeError("The APIModels folder or Node.js is missing.")
        args = [node, "signup.js", "--out", str(self.state_dir)]
        if proxy:
            args += ["--proxy", str(proxy)]
        env = self._env()
        label = _redact_proxy(proxy) if proxy else "direct"
        display = f"signup.js --out {self.state_dir}" + (f" --proxy {label}" if proxy else " (direct)")
        return self._exec(args, folder, env, 480, "signup", display=display)

    def _env(self) -> dict:
        env = os.environ.copy()
        env["APIMODELS_STATE_DIR"] = str(self.state_dir)
        env.pop("APIMODELS_PROXY", None)
        env.pop("TURNSTILE_TOKEN", None)
        return env

    def _result(self, output: str) -> dict | None:
        for line in reversed((output or "").splitlines()):
            text = line.strip()
            if not text.startswith("APIMODELS_RESULT "):
                continue
            try:
                row = json.loads(text[len("APIMODELS_RESULT "):])
            except ValueError:
                continue
            if isinstance(row, dict):
                return row
        return None

    # -- process helpers ---------------------------------------------------- #

    def _exec(
        self,
        args: list[str],
        cwd: Path,
        env: dict,
        timeout: int,
        label: str,
        display: str | None = None,
    ) -> tuple[int, str]:
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        shown = display or " ".join(
            Path(part).name if str(part).startswith(str(cwd)) else str(part) for part in args
        )
        self._append_log(f"{label}: {shown}")
        try:
            proc = subprocess.Popen(
                args,
                cwd=str(cwd),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                creationflags=flags,
            )
        except OSError as error:
            self._append_log(f"{label}: could not start ({error})")
            return 1, ""
        self._proc = proc
        timed_out = threading.Event()

        def _expire() -> None:
            if proc.poll() is None:
                timed_out.set()
                self._kill(proc)

        timer = threading.Timer(timeout, _expire)
        timer.daemon = True
        timer.start()
        lines: list[str] = []
        try:
            stream = proc.stdout
            if stream is not None:
                for raw in iter(stream.readline, ""):
                    line = raw.rstrip("\r\n")
                    if not line.strip():
                        continue
                    lines.append(line)
                    # Stream each line into the panel log while the run is active.
                    self._append_log(line, stamp=False)
            proc.wait()
        finally:
            timer.cancel()
            self._proc = None
        output = "\n".join(lines)
        if timed_out.is_set():
            self._append_log(f"{label}: timed out after {timeout}s")
            return 1, output
        return int(proc.returncode or 0), output

    def _kill(self, proc: subprocess.Popen) -> None:
        try:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/pid", str(proc.pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    check=False,
                )
            else:
                proc.terminate()
        except Exception:
            pass
