"""GPTree tab: its own lane in the control center.

GPTree uses the shared Proxy page route (direct, the free list, SimplyProxies
or a custom exit) - it no longer scans its own lists. Creating an account runs
the vendored gp-signup pipeline: mint a Turnstile token in headless Chrome
through the chosen exit(s), register a temp.tf mailbox and click the
verification link. When the exit needs credentials or TLS to the proxy itself,
a loopback relay (``proxy_relay``) sits between Chrome and the real exit; the
Node registration calls take the credentialed URL directly.
"""

from __future__ import annotations

import json
import os
import random
import shutil
import socket
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import account_store
import proxy_relay


def _free_port(low: int = 9250, high: int = 9399) -> int:
    for _ in range(40):
        port = random.randint(low, high)
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind(("127.0.0.1", port))
            except OSError:
                continue
        return port
    return random.randint(low, high)


class Gptree:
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
        self.state_dir = self._data_dir / "gptree"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.log_file = self.state_dir / "run.log"
        self._lock = threading.Lock()
        self._proc: subprocess.Popen | None = None
        self._race_procs: dict[int, subprocess.Popen] = {}
        self._race_lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._status = "idle"
        self._note = ""
        self._last_error = ""
        self._active_proxy = ""

    # -- folder / process --------------------------------------------------- #

    def folder(self) -> Path | None:
        custom = os.environ.get("FREECLAUDE_GPTREE") or ""
        candidates = [Path(custom)] if custom else []
        here = Path(__file__).resolve().parent
        bundle = Path(getattr(sys, "_MEIPASS", here))
        candidates += [here / "gptree", here.parent / "gptree", bundle / "gptree-node", bundle.parent / "gptree-node"]
        for candidate in candidates:
            try:
                if (candidate / "src" / "cli.js").is_file():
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
        info = settings.get("gptree") if isinstance(settings, dict) else None
        return bool(isinstance(info, dict) and info.get("auto_delete_dead"))

    def accounts_path(self) -> Path:
        return self.state_dir / "state" / "accounts.jsonl"

    def dead_count(self) -> int:
        return sum(
            1
            for row in account_store.latest_rows(self.accounts_path())
            if account_store.is_dead(row)
        )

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
            raise ValueError(f"Could not delete dead GPTree accounts: {error}") from error
        if removed:
            self._append_log(f"deleted {len(removed)} dead account(s): {', '.join(removed)}")
        return removed

    def delete_account(self, email: str) -> list[str]:
        normalized = account_store.normalize_email(email)
        if not normalized:
            raise ValueError("Choose a GPTree account to delete.")
        try:
            removed = account_store.delete_accounts(self.accounts_path(), emails=[normalized])
        except Exception as error:  # noqa: BLE001
            raise ValueError(f"Could not delete the GPTree account: {error}") from error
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
            "gptree": {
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
                "log": self.log_text(80),
                "folder": str(folder or ""),
                "node": bool(self.node()),
                "stateDir": str(self.state_dir),
            },
        }

    def accounts(self, limit: int = 10) -> list[dict]:
        rows = sorted(
            account_store.latest_rows(self.accounts_path()),
            key=lambda row: str(row.get("savedAt") or ""),
            reverse=True,
        )
        out = []
        for row in rows[:limit]:
            reason = account_store.dead_reason(row)
            out.append(
                {
                    "email": str(row.get("email") or ""),
                    "status": str(row.get("status") or ""),
                    "userId": str(row.get("userId") or ""),
                    "verified": bool(row.get("emailVerifiedAt")),
                    "savedAt": str(row.get("savedAt") or ""),
                    "dead": bool(reason),
                    "deadReason": reason,
                }
            )
        return out

    def log_text(self, lines: int = 80) -> str:
        try:
            text = self.log_file.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""
        return "\n".join(text.strip().splitlines()[-lines:])

    def _append_log(self, message: str) -> None:
        if not message:
            return
        stamp = time.strftime("%H:%M:%S")
        try:
            with self.log_file.open("a", encoding="utf-8") as handle:
                for line in str(message).splitlines():
                    handle.write(f"[{stamp}] {line}\n")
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
                raise ValueError("The GPTree folder is missing from this build.")
            route = self._route_exits() or {}
            mode = str(route.get("mode") or "direct")
            exits = [str(url) for url in (route.get("urls") or []) if str(url).strip()]
            self._stop.clear()
            self._status = "starting"
            self._last_error = ""
            self._active_proxy = ""
            self._note = "Starting the GPTree route\u2026"
            self._append_log(f"--- run start ({mode}, {len(exits)} exit(s)) ---")
            if route.get("note"):
                self._append_log(str(route["note"]))
            self._thread = threading.Thread(target=self._pipeline, args=(mode, exits), daemon=True)
            self._thread.start()
        return {**self.view(), "message": "GPTree run started."}

    def stop(self, payload: dict | None = None) -> dict:
        self._stop.set()
        proc = self._proc
        if proc and proc.poll() is None:
            self._kill(proc)
        with self._race_lock:
            racers = [row for row in self._race_procs.values() if row.poll() is None]
        for racer in racers:
            self._kill(racer)
        self._status = "stopping"
        self._note = "Stopping\u2026"
        self._append_log("stop requested")
        return self.view()

    # -- pipeline ----------------------------------------------------------- #

    def _pipeline(self, mode: str, exits: list[str]) -> None:
        try:
            if not exits:
                if self._stop.is_set():
                    self._status = "idle"
                    self._note = "Stopped."
                    return
                self._note = "Minting a token from this PC\u2026"
                token = self._mint_token(None, self.state_dir)
                if token and not self._stop.is_set() and self._register(None, token):
                    self._status = "done"
                    self._active_proxy = ""
                    self._note = "Account created and verified from this PC."
                    self._append_log("result: active")
                    return
                self._status = "idle"
                self._note = self._last_error or "No account from this PC. The log has the target's reason."
                return

            race = exits[:4]
            self._append_log(f"route: {mode}; minting through {len(race)} exit(s)")
            self._status = "starting"
            self._note = f"Minting tokens through {len(race)} route exit(s)\u2026"
            winners = self._race_tokens(race)
            if not winners:
                raise RuntimeError(
                    "Chrome could not mint a token through the saved proxy route. "
                    "Check the route on the Proxy page or try again."
                )

            for proxy, token in winners:
                if self._stop.is_set():
                    self._status = "idle"
                    self._note = "Stopped."
                    return
                self._note = f"Registering through {proxy}\u2026"
                self._append_log(f"registering via {proxy}")
                if self._register(proxy, token):
                    self._status = "done"
                    self._active_proxy = proxy
                    self._note = f"Account created and verified via {proxy}."
                    self._append_log("result: active")
                    return
                self._append_log(f"registration failed via {proxy}: {self._last_error}")

            self._status = "idle"
            self._note = self._last_error or "No account this time. The log has the target's reason."
        except Exception as error:  # noqa: BLE001 - surfaced in the panel
            self._status = "idle"
            self._last_error = str(error)
            self._note = str(error)
            self._append_log(f"error: {error}")
            self._log(f"gptree: {error}")
        finally:
            with self._lock:
                self._proc = None
            with self._race_lock:
                leftovers = [row for row in self._race_procs.values() if row.poll() is None]
            for leftover in leftovers:
                self._kill(leftover)

    def _chrome_proxy(self, proxy: str | None) -> tuple[str, object | None]:
        """Chrome cannot take proxy credentials, and SimplyProxies needs TLS to
        the proxy itself. Put the loopback relay in front when either applies."""
        if not proxy:
            return "", None
        value = str(proxy).strip()
        needs_relay = "@" in value or value.lower().startswith("https://")
        if needs_relay:
            relay = proxy_relay.start(value)
            return relay.url, relay
        return (value if "://" in value else f"http://{value}"), None

    def _mint_token(self, proxy: str | None, state_dir: Path) -> str:
        folder = self.folder()
        node = self.node()
        if not folder or not node:
            raise RuntimeError("The GPTree folder or Node.js is missing.")
        (state_dir / "state").mkdir(parents=True, exist_ok=True)
        tokens = state_dir / "state" / "tokens.txt"
        tokens.write_text("", encoding="utf-8")
        browser_proxy, relay = self._chrome_proxy(proxy)
        try:
            args = [
                node, "src/cli.js", "token", "--headless", "--close",
                "--port", str(_free_port()), "--timeout", "120",
            ]
            if browser_proxy:
                args += ["--proxy", browser_proxy]
            code, _ = self._exec(args, folder, self._env(state_dir), 160, "token")
            if code != 0:
                self._last_error = "The Turnstile widget did not issue a token on this route."
                return ""
            try:
                rows = [
                    row.strip()
                    for row in tokens.read_text(encoding="utf-8").splitlines()
                    if row.strip()
                ]
            except OSError:
                rows = []
            token = rows[-1] if rows else ""
            if not token:
                self._last_error = "Chrome returned no Turnstile token on this route."
            return token
        finally:
            if relay is not None:
                relay.close()

    def _env(self, state_dir: Path | None = None) -> dict:
        env = os.environ.copy()
        env["GP_STATE_DIR"] = str(state_dir or self.state_dir)
        env.pop("GP_PROXY", None)
        env.pop("TURNSTILE_TOKEN", None)
        return env

    def _race_tokens(self, proxies: list[str]) -> list[tuple[str, str]]:
        """Mint tokens through several exits at once; keep the first success.

        A slow exit can take ~30s just to load the page, so racing the real
        mint is faster than probing and the token is already bound to its
        winning exit.
        """
        folder = self.folder()
        node = self.node()
        if not folder or not node:
            raise RuntimeError("The GPTree folder or Node.js is missing.")
        race_root = self.state_dir / "state" / "race"
        shutil.rmtree(race_root, ignore_errors=True)
        race_root.mkdir(parents=True, exist_ok=True)
        winners: list[tuple[str, str]] = []

        def mint(index: int, proxy: str) -> tuple[int, str, str]:
            sub = race_root / str(index)
            (sub / "state").mkdir(parents=True, exist_ok=True)
            tokens = sub / "state" / "tokens.txt"
            tokens.write_text("", encoding="utf-8")
            browser_proxy, relay = self._chrome_proxy(proxy)
            try:
                args = [
                    node, "src/cli.js", "token", "--headless", "--close",
                    "--port", str(_free_port()), "--timeout", "180",
                    "--fail-fast-ms", "75000",
                ]
                if browser_proxy:
                    args += ["--proxy", browser_proxy]
                code, _ = self._exec_race(args, folder, self._env(sub), 240, index)
                token = ""
                if code == 0:
                    try:
                        rows = [
                            row.strip()
                            for row in tokens.read_text(encoding="utf-8").splitlines()
                            if row.strip()
                        ]
                        if rows:
                            token = rows[-1]
                    except OSError:
                        pass
                return index, proxy, token
            finally:
                if relay is not None:
                    relay.close()

        pool = ThreadPoolExecutor(max_workers=min(len(proxies), 4))
        futures = [pool.submit(mint, i, p) for i, p in enumerate(proxies, start=1)]
        try:
            for future in as_completed(futures):
                index, proxy, token = future.result()
                if not token:
                    continue
                winners.append((proxy, token))
                self._append_log(f"token from {proxy} ({len(token)} chars)")
                with self._race_lock:
                    losers = [
                        row for key, row in self._race_procs.items()
                        if key != index and row.poll() is None
                    ]
                for loser in losers:
                    self._kill(loser)
                break
        finally:
            pool.shutdown(wait=False, cancel_futures=True)
            with self._race_lock:
                leftovers = [row for row in self._race_procs.values() if row.poll() is None]
            for leftover in leftovers:
                self._kill(leftover)
            shutil.rmtree(race_root, ignore_errors=True)
        return winners

    def _exec_race(self, args: list[str], cwd: Path, env: dict, timeout: int, index: int) -> tuple[int, str]:
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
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
            self._append_log(f"[p{index}] could not start ({error})")
            return 1, ""
        with self._race_lock:
            self._race_procs[index] = proc
        try:
            output, _ = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            self._kill(proc)
            output, _ = proc.communicate()
            self._append_log(f"[p{index}] timed out after {timeout}s")
        finally:
            with self._race_lock:
                self._race_procs.pop(index, None)
        for line in (output or "").splitlines():
            if line.strip():
                self._append_log(f"[p{index}] {line}")
        return int(proc.returncode or 0), output or ""

    def _register(self, proxy: str | None, token: str) -> bool:
        folder = self.folder()
        node = self.node()
        if not folder or not node:
            raise RuntimeError("The GPTree folder or Node.js is missing.")
        tokens = self.state_dir / "state" / "tokens.txt"
        tokens.parent.mkdir(parents=True, exist_ok=True)
        tokens.write_text(token.strip() + "\n", encoding="utf-8")
        args = [node, "src/cli.js", "run", "--count", "1", "--mail-provider", "temp-tf"]
        if proxy:
            args += ["--proxy", str(proxy)]
        env = self._env()
        # The token is IP-bound: hand it to the runner directly so the pool path
        # can never disagree with the folder the mint wrote to.
        env["TURNSTILE_TOKEN"] = token.strip()
        code, output = self._exec(args, folder, env, 480, "run")
        if code == 0:
            return True
        self._last_error = self._reason(output, code)
        return False

    def _reason(self, output: str, code: int) -> str:
        for line in reversed(output.splitlines()):
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if isinstance(row, dict) and row.get("reason"):
                return str(row["reason"])
        return "The target rejected the signup on this route." if code != 1 else "Fatal error; see the log."

    # -- process helpers ---------------------------------------------------- #

    def _exec(self, args: list[str], cwd: Path, env: dict, timeout: int, label: str) -> tuple[int, str]:
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        self._append_log(f"{label}: {' '.join(Path(part).name if str(part).startswith(str(cwd)) else str(part) for part in args)}")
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
        try:
            output, _ = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            self._kill(proc)
            output, _ = proc.communicate()
            self._append_log(f"{label}: timed out after {timeout}s")
            return 1, output or ""
        finally:
            self._proc = None
        for line in (output or "").splitlines():
            if line.strip():
                self._append_log(line)
        return int(proc.returncode or 0), output or ""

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
