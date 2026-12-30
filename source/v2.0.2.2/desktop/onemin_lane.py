"""1min.ai tab: account-creation lane in the control center.

One run creates a 1min.ai account end to end:

1. Mailbox: asks bundled MailFarm for a fresh address on a live
   ``*.ddnss.eu`` domain (MX + ``forward-email`` TXT -> throwaway inboxes.com
   inbox). A legacy standalone path still supports the old per-lane dynv6 +
   Forward Email files when no MailFarm bridge is attached. The whole mail
   route is throwaway.
2. Browser: uses whichever browser exit is selected. By default that is a
   local Playwright Chromium routed through the shared Proxy tab (Direct, the
   free proxy list, Crawlbase or a Custom exit). Turning on Bright Data's
   switch for 1min.ai connects to its remote Chromium over CDP instead (a
   fresh ``-session-<hex>`` exit per run).
3. 1min.ai: solves the Tencent slider, POSTs ``/auth/signup`` with the fresh
   address, reads the "Password to log in to 1min.AI" mail over inboxes.com's
   HTTP API, then logs in with that password to activate the account and reads
   its credits.

The saved accounts live in ``state/onemin-accounts.json``.
"""

from __future__ import annotations

import asyncio
import json
import os
import random
import re
import secrets
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import atomic_io
import onemin_mail
import onemin_solver


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime())


def _extract_token(obj) -> str:
    """Find a 1min.ai JWT in a login response (top level or nested user)."""
    if isinstance(obj, str):
        text = obj.strip()
        if text.startswith("{") or text.startswith("["):
            try:
                return _extract_token(json.loads(text))
            except ValueError:
                return ""
        if text.count(".") == 2 and len(text) > 40 and text.startswith("eyJ"):
            return text
        return ""
    if isinstance(obj, dict):
        for key in ("token", "accessToken", "access_token", "jwt", "authToken", "idToken"):
            value = obj.get(key)
            if isinstance(value, str) and len(value) > 10 and value.lower() not in ("true", "false"):
                return value
        for key in ("data", "user", "result", "session", "auth"):
            if key in obj:
                found = _extract_token(obj.get(key))
                if found:
                    return found
    if isinstance(obj, list):
        for item in obj:
            found = _extract_token(item)
            if found:
                return found
    return ""


def _browser_headers(extra: dict | None = None) -> dict:
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
        "Origin": "https://app.1min.ai",
        "Referer": "https://app.1min.ai/",
        "Accept": "application/json",
        "Content-Type": "application/json",
    }
    if extra:
        headers.update(extra)
    return headers


def _opener():
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


class Onemin:
    def __init__(
        self,
        data_dir: Path,
        settings_get,
        settings_save,
        node_get=None,
        log_cb=None,
        route_exits=None,
        route_summary=None,
        brightdata_cdp=None,
        browser_source=None,
        mail_provision=None,
    ) -> None:
        self.state_dir = Path(data_dir) / "onemin"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self._mail_provision = mail_provision
        self._settings = settings_get
        self._save_settings = settings_save
        self._node = node_get
        self._host_log = log_cb
        self._route_exits = route_exits
        self._route_summary = route_summary
        self._brightdata_cdp = brightdata_cdp
        self._browser_source_cb = browser_source
        self.log_file = Path(data_dir) / "host" / "onemin.log"
        self.log_file.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._status = "idle"
        self._note = ""
        self._last_error = ""
        self._active_proxy = ""
        self._current_email = ""

    # -- files --------------------------------------------------------------- #

    def accounts_path(self) -> Path:
        return self.state_dir / "onemin-accounts.json"

    def _rows(self) -> list[dict]:
        try:
            data = json.loads(self.accounts_path().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        return data if isinstance(data, list) else []

    def _save_rows(self, rows: list[dict]) -> None:
        atomic_io.atomic_write_json(self.accounts_path(), rows, indent=2)

    def accounts(self, limit: int = 50) -> list[dict]:
        rows = list(reversed(self._rows()))
        out = []
        for row in rows[:limit]:
            credit = row.get("credit")
            try:
                credit = int(credit) if credit is not None else None
            except (TypeError, ValueError):
                credit = None
            out.append({
                "email": str(row.get("email") or ""),
                "teamName": str(row.get("teamName") or ""),
                "plan": str(row.get("plan") or ""),
                "status": str(row.get("status") or ""),
                "credit": credit,
                "verifiedLogin": bool(row.get("verifiedLogin")),
                "hasPassword": bool(row.get("password")),
                "hasApiKey": bool(str(row.get("apiKey") or "").strip()),
                "apiKeyTail": str(row.get("apiKey") or "")[-4:] if row.get("apiKey") else "",
                "hasToken": bool(str(row.get("token") or "").strip()),
                "route": str(row.get("route") or ""),
                "mailbox": str(row.get("mailboxEmail") or ""),
                "zone": str(row.get("zone") or ""),
                "createdAt": str(row.get("signupAt") or row.get("createdAt") or ""),
                "loggedInAt": str(row.get("loggedInAt") or ""),
            })
        return out

    def delete_account(self, email: str) -> list[str]:
        normalized = str(email or "").strip().lower()
        if not normalized:
            raise ValueError("Choose a 1min.ai account to delete.")
        rows = self._rows()
        kept = [row for row in rows
                if str(row.get("email") or "").strip().lower() != normalized]
        if len(kept) == len(rows):
            return []
        self._save_rows(kept)
        self._append_log(f"deleted saved account: {normalized}")
        return [normalized]

    # -- state --------------------------------------------------------------- #

    def running(self) -> bool:
        thread = self._thread
        return bool(thread and thread.is_alive())

    def _append_log(self, message: str, stamp: bool = True) -> None:
        if not message:
            return
        prefix = f"[{time.strftime('%H:%M:%S')}] " if stamp else ""
        try:
            with self.log_file.open("a", encoding="utf-8") as handle:
                for line in str(message).splitlines():
                    handle.write(f"{prefix}{line}\n")
            if self.log_file.stat().st_size > 512 * 1024:
                keep = self.log_file.read_text(
                    encoding="utf-8", errors="replace").splitlines()[-800:]
                self.log_file.write_text("\n".join(keep) + "\n", encoding="utf-8")
        except OSError:
            pass
        if self._host_log:
            try:
                self._host_log(f"onemin: {message}")
            except Exception:
                pass

    def log_text(self, lines: int = 160) -> str:
        try:
            text = self.log_file.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""
        return "\n".join(text.strip().splitlines()[-lines:])

    def _resolve_source(self, payload_source=None) -> dict:
        """Return the browser source descriptor the host currently wants."""
        if isinstance(payload_source, dict) and payload_source.get("kind"):
            return dict(payload_source)
        if callable(self._browser_source_cb):
            src = self._browser_source_cb()
            if isinstance(src, dict) and src.get("kind"):
                return dict(src)
        if callable(self._brightdata_cdp):
            cdp = str(self._brightdata_cdp() or "").strip()
            if cdp:
                return {
                    "kind": "brightdata",
                    "cdp": cdp,
                    "label": "Bright Data CDP",
                    "note": "Bright Data CDP exit, fresh session per run",
                }
        return {}

    def view(self, source=None) -> dict:
        if isinstance(source, dict) and source:
            pass
        else:
            try:
                source = self._resolve_source()
            except Exception:
                source = {}
        return {
            "ok": True,
            "onemin": {
                "mode": str(source.get("kind") or "none"),
                "routeMode": str(source.get("routeMode") or ""),
                "sourceLabel": str(source.get("label") or "Not configured"),
                "routeCount": int(source.get("exits") or 0),
                "routeNote": str(source.get("note") or "No browser exit is configured yet."),
                "running": self.running(),
                "status": self._status,
                "note": self._note,
                "lastError": self._last_error,
                "activeProxy": self._active_proxy,
                "accounts": self.accounts(50),
                "accountCount": len(self._rows()),
                "apiKeyCount": sum(1 for r in self._rows() if str(r.get("apiKey") or "").strip()),
                "log": self.log_text(160),
                "folder": str(self.state_dir),
                "node": True,
                "stateDir": str(self.state_dir),
                "currentEmail": self._current_email,
                "hasDynv6": bool(onemin_mail.dynv6_token(self.state_dir)),
                "hasForwardEmail": onemin_mail.forward_email_session(
                    self.state_dir)[0] is not None,
                # When True the lane mints its address through bundled
                # MailFarm, so no per-lane dynv6/Forward Email files are needed.
                "mailProvision": self._mail_provision is not None,
            },
        }

    # -- API keys ------------------------------------------------------------ #

    def mint_api_key(self, token: str, team_id: str) -> str:
        """Create a team API key from a logged-in user token."""
        token = str(token or "").strip()
        team_id = str(team_id or "").strip()
        if not token or not team_id:
            raise ValueError("login token and teamId are required")
        if token.lower().startswith("bearer "):
            token = token.split(" ", 1)[1].strip()
        url = f"https://api.1min.ai/api/teams/{team_id}/keys"
        last = ""
        for payload in ({"name": "freeclaude"}, {}):
            request = urllib.request.Request(
                url,
                data=json.dumps(payload).encode("utf-8"),
                headers=_browser_headers({"X-Auth-Token": f"Bearer {token}"}),
                method="POST",
            )
            try:
                with _opener().open(request, timeout=25) as response:
                    data = json.loads(response.read().decode("utf-8", "replace"))
                body = data.get("apiKey") if isinstance(data.get("apiKey"), dict) else data
                key = str(
                    body.get("key")
                    or body.get("apiKey")
                    or data.get("key")
                    or data.get("apiKey")
                    or ""
                ).strip()
                if key:
                    return key
                last = str(data)[:240]
            except urllib.error.HTTPError as error:
                raw = error.read().decode("utf-8", "replace")
                last = f"HTTP {error.code}: {raw[:240]}"
                if error.code in (400, 422):
                    continue
                break
            except Exception as error:  # noqa: BLE001
                last = str(error)
                break
        raise RuntimeError(f"could not create a 1min.ai API key ({last or 'empty response'})")

    def mint_keys(self, payload: dict | None = None) -> dict:
        """Mint missing API keys for saved accounts that still hold a login token."""
        payload = payload or {}
        rows = self._rows()
        changed = 0
        errors: list[str] = []
        for row in rows:
            if str(row.get("apiKey") or "").strip():
                continue
            if payload.get("email") and str(row.get("email") or "").lower() != str(payload.get("email")).lower():
                continue
            token = _extract_token(row.get("token") or row.get("loginToken") or "")
            team_id = str(row.get("teamId") or "")
            if not token or not team_id:
                continue
            try:
                key = self.mint_api_key(token, team_id)
                row["apiKey"] = key
                row["apiKeyMintedAt"] = _now_iso()
                changed += 1
                self._append_log(f"API key created for {row.get('email')} (****{key[-4:]})")
            except Exception as error:  # noqa: BLE001
                errors.append(f"{row.get('email')}: {error}")
                self._append_log(f"API key mint failed for {row.get('email')}: {error}")
        if changed:
            self._save_rows(rows)
        return {
            "ok": True,
            "changed": changed,
            "errors": errors,
            "onemin": self.view()["onemin"],
        }

    async def _refresh_row_async(
        self, source, email: str | None = None, force: bool = False
    ) -> dict:
        """Log in again through the selected browser source; mint a missing API
        key and/or keep a fresh login token (needed for live credit balance).
        ``force`` redoes the login and mints a replacement key even when the
        saved key is still present (used when 1min.ai rejects that key)."""
        rows = self._rows()
        changed = 0
        tokens = 0
        errors: list[str] = []
        for row in rows:
            addr = str(row.get("email") or "")
            if email and addr.lower() != str(email).lower():
                continue
            if not addr:
                continue
            has_key = bool(str(row.get("apiKey") or "").strip())
            token = _extract_token(row.get("token") or "")
            if token.lower().startswith("bearer "):
                token = token.split(" ", 1)[1].strip()
            if has_key and token and not force:
                continue
            password = str(row.get("password") or "")
            team_id = str(row.get("teamId") or "")
            if not (password and team_id):
                errors.append(f"{addr}: login credentials or teamId are missing")
                continue
            try:
                if not token or force:
                    async with _connect(source) as browser:
                        shape, status, body, cookies = await onemin_solver.login(
                            browser, addr, password, tag="keyrefresh",
                            log=self._append_log, attempts=2,
                        )
                    if status != 200:
                        raise RuntimeError(f"login HTTP {status}: {str(body)[:160]}")
                    parsed = json.loads(body) if str(body).strip().startswith("{") else {}
                    token = _extract_token(parsed) or _extract_token(body)
                    if token.lower().startswith("bearer "):
                        token = token.split(" ", 1)[1].strip()
                    if not token:
                        for cookie in cookies or []:
                            if str(cookie.get("name") or "").lower() in ("token", "access_token", "jwt", "auth_token"):
                                token = str(cookie.get("value") or "")
                                if token:
                                    break
                    if not token:
                        raise RuntimeError("login returned no usable token")
                    row["token"] = token
                    row["loginShape"] = shape
                    row["loggedInAt"] = _now_iso()
                    row["verifiedLogin"] = True
                    tokens += 1
                    self._append_log(f"login token refreshed for {addr}")
                if not has_key or force:
                    key = await asyncio.to_thread(self.mint_api_key, token, team_id)
                    row["apiKey"] = key
                    row["apiKeyMintedAt"] = _now_iso()
                    changed += 1
                    self._append_log(f"API key created for {addr} (****{key[-4:]})")
            except Exception as error:  # noqa: BLE001
                errors.append(f"{addr}: {error}")
                self._append_log(f"1min.ai refresh failed for {addr}: {error}")
        if changed or tokens:
            self._save_rows(rows)
        return {"changed": changed, "tokens": tokens, "errors": errors}

    def refresh_keys(self, payload: dict | None = None) -> dict:
        payload = payload or {}
        source: dict = {}
        payload_cdp = str(payload.get("cdp") or "").strip()
        if payload_cdp:
            source = {"kind": "brightdata", "cdp": payload_cdp}
        else:
            try:
                source = self._resolve_source(
                    payload.get("source") if isinstance(payload.get("source"), dict) else None
                )
            except Exception:  # noqa: BLE001 - fall through to minting
                source = {}
        if not source:
            result = self.mint_keys(payload)
            if not result["changed"]:
                raise ValueError(
                    "No saved login token to mint a key from. Choose a proxy route "
                    "on the Proxy tab (or enable Bright Data for 1min.ai) so saved "
                    "accounts can log in again.")
            return result
        try:
            result = asyncio.run(
                self._refresh_row_async(
                    source,
                    payload.get("email") or None,
                    force=bool(payload.get("force")),
                )
            )
        except Exception as error:  # noqa: BLE001
            raise ValueError(f"1min.ai key refresh failed: {error}") from error
        view = self.view()
        bits: list[str] = []
        if result["changed"]:
            bits.append(f"{result['changed']} API key(s) created")
        if result.get("tokens"):
            bits.append(f"{result['tokens']} login token(s) refreshed")
        if result["errors"]:
            bits.append("; ".join(result["errors"]))
        if not bits:
            bits.append("Every saved account already has an API key and a login token.")
        view.update({
            "ok": not result["errors"] or result["changed"] > 0 or result.get("tokens", 0) > 0,
            "changed": result["changed"],
            "tokens": result.get("tokens", 0),
            "errors": result["errors"],
            "message": ". ".join(bits[:2]) + ("." if bits else ""),
        })
        return view

    # -- actions ------------------------------------------------------------- #

    def start(self, payload: dict | None = None) -> dict:
        payload = payload or {}
        with self._lock:
            if self.running():
                return {**self.view(), "message": "A run is already in progress."}
            payload_cdp = str(payload.get("cdp") or "").strip()
            if payload_cdp:
                source = {"kind": "brightdata", "cdp": payload_cdp,
                          "label": "Bright Data CDP"}
            else:
                source = self._resolve_source(
                    payload.get("source") if isinstance(payload.get("source"), dict) else None
                )
            if not source:
                raise ValueError(
                    "No browser exit is configured for 1min.ai. Choose a proxy "
                    "route on the Proxy tab, or turn on Bright Data for 1min.ai "
                    "on the Bright Data tab.")
            if self._mail_provision is None:
                # Legacy/standalone path (tests without a MailFarm bridge): the
                # old per-lane dynv6 + Forward Email credentials must exist.
                onemin_mail.seed_state_dir(self.state_dir)
                if not onemin_mail.dynv6_token(self.state_dir):
                    raise ValueError(
                        "dynv6 token missing: put dynv6_account.json in "
                        f"{self.state_dir}")
                if onemin_mail.forward_email_session(self.state_dir)[0] is None:
                    raise ValueError(
                        "Forward Email session missing: put fe_session.json in "
                        f"{self.state_dir}")
            self._stop.clear()
            self._status = "starting"
            self._last_error = ""
            self._active_proxy = str(source.get("label") or source.get("kind") or "")
            self._current_email = ""
            if self._mail_provision is not None:
                self._note = "Starting: fresh MailFarm address, then 1min.ai signup..."
            else:
                self._note = "Starting: dynv6 subdomain + tempmail, then 1min.ai signup..."
            self._append_log("--- run start ---")
            self._append_log(f"browser: {_redact_source(source)}")
            self._thread = threading.Thread(
                target=self._run_thread, args=(source,), daemon=True)
            self._thread.start()
        return {**self.view(),
                "message": "1min.ai run started: fresh MailFarm address, then 1min.ai."}

    def stop(self, payload: dict | None = None) -> dict:
        self._stop.set()
        self._status = "stopping"
        self._note = "Stopping after the current step..."
        self._append_log("stop requested")
        return self.view()

    # -- pipeline ------------------------------------------------------------ #

    def _run_thread(self, source: dict) -> None:
        try:
            asyncio.run(self._pipeline(source))
        except onemin_mail.Stopped:
            self._status = "idle"
            self._note = "Stopped."
        except Exception as error:  # noqa: BLE001
            self._status = "failed"
            self._last_error = str(error)
            self._note = "Run failed."
            self._append_log(f"FAILED: {error}")

    def _retry_source(self, source: dict, attempt: int) -> dict:
        """Keep the first source, then ask the host for a fresh session/exit."""
        if attempt <= 1:
            return source
        try:
            if callable(self._browser_source_cb):
                fresh = self._resolve_source()
                if fresh:
                    return fresh
        except Exception:  # noqa: BLE001 - the original source still works
            pass
        return source

    async def _wait_rate_limit(self, body: str, round_no: int) -> None:
        """Honor 1min.ai's 429 retryAfter before burning another captcha."""
        wait = 180.0
        match = re.search(r'"retryAfter"\s*:\s*(\d+)', str(body or ""))
        if match:
            try:
                wait = float(match.group(1))
            except ValueError:
                pass
        wait = max(15.0, min(wait + 3.0, 900.0))
        self._append_log(
            f"1min.ai rate limited signup; waiting {int(wait)}s (round {round_no})")
        end = time.monotonic() + wait
        while True:
            if self._stop.is_set():
                raise onemin_mail.Stopped()
            remaining = end - time.monotonic()
            if remaining <= 0:
                return
            self._note = (
                f"1min.ai rate limit: waiting {int(remaining)}s before retry...")
            await asyncio.sleep(min(5.0, remaining))

    async def _signup_stage(self, source: dict, addr: str, team: str):
        last = ""
        attempt = 1
        session = 0
        rate_rounds = 0
        while attempt <= 5:
            if self._stop.is_set():
                raise onemin_mail.Stopped()
            session += 1
            active = self._retry_source(source, session)
            if attempt > 1:
                self._append_log(
                    f"signup retry {attempt}/5 on a fresh browser session")
                self._note = f"Retrying signup ({attempt}/5) on a fresh exit..."
            else:
                self._note = f"Signing up {addr} on 1min.ai..."
            try:
                async with _connect(active) as browser:
                    status, body = await onemin_solver.solve_and_post(
                        browser, "/auth/signup",
                        {"teamName": team, "userName": "killywilly", "email": addr,
                         "referral": {"referrerId": None, "source": None}},
                        f"signup{session}", log=self._append_log, attempts=1)
                self._append_log(f"signup -> {status} {body[:220]}")
                if status == 200:
                    return status, body
                if status == 429:
                    if rate_rounds < 4:
                        rate_rounds += 1
                        await self._wait_rate_limit(body, rate_rounds)
                        continue
                    last = f"signup rate limited: 429 {body[:300]}"
                else:
                    last = f"signup failed: {status} {body[:300]}"
            except onemin_mail.Stopped:
                raise
            except Exception as error:  # noqa: BLE001 - retry on a fresh session
                last = str(error)
                self._append_log(f"signup attempt {attempt}: {error}")
            attempt += 1
            if attempt <= 5:
                await asyncio.sleep(2)
        raise RuntimeError(last or "signup failed")

    async def _login_stage(self, source: dict, addr: str, code: str):
        last = ""
        for attempt in range(1, 4):
            if self._stop.is_set():
                raise onemin_mail.Stopped()
            active = self._retry_source(source, attempt)
            if attempt > 1:
                self._append_log(f"login retry {attempt}/3 on a fresh browser session")
                self._note = f"Retrying login ({attempt}/3) on a fresh exit..."
            try:
                async with _connect(active) as browser:
                    shape, status, body, page = await onemin_solver.login(
                        browser, addr, code, tag=f"login{attempt}",
                        log=self._append_log, attempts=2)
                    if page is not None:
                        cookies = []
                        try:
                            cookies = await page.context.cookies()
                        except Exception:
                            cookies = []
                        try:
                            await page.close()
                        except Exception:
                            pass
                    else:
                        cookies = []
                self._append_log(f"login -> {status} shape={shape}")
                if status == 200:
                    return shape, status, body, cookies
                last = f"login failed: {status} {body[:300]}"
            except onemin_mail.Stopped:
                raise
            except Exception as error:  # noqa: BLE001 - retry on a fresh session
                last = str(error)
                self._append_log(f"login attempt {attempt}: {error}")
            if attempt < 3:
                await asyncio.sleep(2)
        raise RuntimeError(last or "login failed")

    async def _wait_mail(self, reader, addr: str, timeout: float = 240.0,
                         interval: float = 4.0) -> str:
        """Poll inboxes.com for the password mail without losing loop wakeups.

        The wait is split into short poll tasks plus timer-backed waits, so a
        remote tab close or a delayed asyncio wakeup never leaves the run
        hanging on one uninterruptible thread call.
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        last_error = ""
        while loop.time() < deadline:
            if self._stop.is_set():
                raise onemin_mail.Stopped()
            task = asyncio.create_task(asyncio.to_thread(reader.poll, addr))
            while not task.done():
                if self._stop.is_set():
                    task.cancel()
                    raise onemin_mail.Stopped()
                if loop.time() >= deadline:
                    task.cancel()
                    raise RuntimeError(
                        f"no password mail for {addr} in {timeout:.0f}s")
                await asyncio.wait({task}, timeout=1.0)
            try:
                code = task.result()
            except Exception as error:  # noqa: BLE001 - poll again
                code = None
                last_error = str(error)
            if code:
                return code
            remaining = deadline - loop.time()
            if remaining <= 0:
                break
            await asyncio.sleep(min(interval, remaining))
        detail = f" ({last_error})" if last_error else ""
        raise RuntimeError(
            f"no password mail for {addr} in {timeout:.0f}s{detail}")

    async def _pipeline(self, source: dict) -> None:
        self._status = "running"
        if self._mail_provision is not None:
            self._note = "Preparing a MailFarm address for 1min.ai..."
            mailbox = await asyncio.to_thread(
                self._mail_provision, self._note_cb, self._stop)
            if self._stop.is_set():
                raise onemin_mail.Stopped()
            addr = str(mailbox.get("address") or "").strip().lower()
            inbox = str(mailbox.get("inbox") or "").strip()
            zone = str(mailbox.get("zone") or "")
            if not (addr and inbox):
                raise RuntimeError("MailFarm did not return a usable address and inbox.")
        else:
            self._note = "Creating tempmail + dynv6 subdomain..."
            inbox, zone = await asyncio.to_thread(
                onemin_mail.provision_mailbox, self.state_dir, self._note_cb,
                self._stop)
            if self._stop.is_set():
                raise onemin_mail.Stopped()
            addr = onemin_mail.mint_address(zone)
        self._current_email = addr
        self._append_log(f"mailbox {addr} -> {inbox}")
        reader = await asyncio.to_thread(
            onemin_mail.InboxesReader, inbox, 10.0)

        self._note = f"Signing up {addr} on 1min.ai..."
        team = f"team{random.randint(100000, 999999)}"
        await self._signup_stage(source, addr, team)
        if self._stop.is_set():
            raise onemin_mail.Stopped()

        self._note = "Waiting for the 1min.ai password mail..."
        # Fresh *.ddnss.eu domains can be greylisted by Forward Email for a
        # few minutes on the first message, so allow up to 8 minutes here.
        code = await self._wait_mail(reader, addr, 480.0, 4.0)
        self._append_log(f"mail code {code} for {addr}")
        if self._stop.is_set():
            raise onemin_mail.Stopped()

        self._note = "Logging in to verify the account..."
        shape, status, body, cookies = await self._login_stage(source, addr, code)

        resp = {}
        try:
            resp = json.loads(body)
        except ValueError:
            resp = {}
        user = resp.get("user") if isinstance(resp, dict) else {}
        user = user if isinstance(user, dict) else {}
        teams = user.get("teams") if isinstance(user.get("teams"), list) else []
        team_info = {}
        if teams and isinstance(teams[0], dict):
            team_info = teams[0].get("team") if isinstance(
                teams[0].get("team"), dict) else {}
        subscription = team_info.get("subscription") if isinstance(
            team_info.get("subscription"), dict) else {}
        token = _extract_token(resp)
        if not token:
            for cookie in cookies:
                if cookie.get("name", "").lower() in (
                        "token", "access_token", "session", "auth_token", "jwt"):
                    token = str(cookie.get("value", ""))
                    break

        api_key = ""
        team_id = str(team_info.get("uuid") or "")
        if token and team_id:
            self._append_log(f"login token ok for {addr}; creating API key...")
            try:
                api_key = self.mint_api_key(token, team_id)
                row_label = f"API key created (****{api_key[-4:]})"
                self._append_log(row_label)
            except Exception as error:  # noqa: BLE001 - account still saves
                self._append_log(f"API key mint failed: {error}")

        if self._stop.is_set():
            raise onemin_mail.Stopped()
        credit = team_info.get("credit")
        try:
            credit = int(credit) if credit is not None else None
        except (TypeError, ValueError):
            credit = None
        row = {
            "email": addr,
            "password": code,
            "passwordIsInitial": True,
            "source": "1min.ai",
            "route": "brightdata",
            "sid": "",
            "signupAt": _now_iso(),
            "userId": str(user.get("uuid") or ""),
            "teamId": str(team_info.get("uuid") or ""),
            "teamName": str(team_info.get("name") or team),
            "userName": "killywilly",
            "plan": str(subscription.get("plan") or "FREE"),
            "dataRegion": str(team_info.get("dataRegion") or ""),
            "credit": credit,
            "status": str(user.get("status") or "ACTIVE"),
            "verifiedLogin": True,
            "loggedInAt": _now_iso(),
            "passwordChangeRequired": bool(user.get("passwordChangeRequired")),
            "mailboxProvider": "ddnss",
            "mailboxEmail": inbox,
            "zone": zone,
            "token": token,
            "apiKey": api_key,
            "apiKeyMintedAt": _now_iso() if api_key else "",
            "cookies": cookies,
            "loginShape": shape,
        }
        rows = self._rows()
        rows = [r for r in rows
                if str(r.get("email") or "").strip().lower() != addr.lower()]
        rows.append(row)
        self._save_rows(rows)
        self._append_log(
            f"account ready: {addr} status={row['status']} credit={credit}")
        self._status = "done"
        self._note = f"Done: {addr}"
        self._last_error = ""
        self._current_email = addr

    def _note_cb(self, message: str) -> None:
        if self._stop.is_set():
            return
        self._note = message
        self._append_log(message)


def _redact_cdp(cdp: str) -> str:
    try:
        return re.sub(r"://([^:@/]+):([^@/]+)@", r"://\1:***@", cdp)
    except Exception:
        return "cdp"


def _redact_source(source) -> str:
    """One safe log line describing a browser source."""
    if isinstance(source, str):
        return "cdp: " + _redact_cdp(source)
    source = source if isinstance(source, dict) else {}
    kind = str(source.get("kind") or "local")
    label = str(source.get("label") or kind)
    if kind == "brightdata" or source.get("cdp"):
        return f"{label}: cdp {_redact_cdp(str(source.get('cdp') or ''))}"
    proxy = source.get("proxy") if isinstance(source.get("proxy"), dict) else {}
    server = str(proxy.get("server") or "")
    user = str(proxy.get("username") or "")
    if server:
        masked = (user[:3] + "***") if user else ""
        return f"{label}: local Chromium via {server}" + (f" ({masked})" if masked else "")
    return f"{label}: local Chromium direct"


class _connect:
    """Async context manager: Bright Data CDP, or a local Playwright Chromium
    routed through the shared Proxy tab exit."""

    def __init__(self, source) -> None:
        if isinstance(source, str):
            source = {"kind": "brightdata", "cdp": source, "label": "Bright Data CDP"}
        self.source = dict(source or {})
        self._pw = None
        self._browser = None

    async def __aenter__(self):
        from playwright.async_api import async_playwright
        self._pw = await async_playwright().start()
        kind = str(self.source.get("kind") or "brightdata").lower()
        cdp = str(self.source.get("cdp") or "").strip()
        if kind == "brightdata" and cdp:
            self._browser = await self._pw.chromium.connect_over_cdp(
                cdp, timeout=120000)
            return self._browser
        proxy = self.source.get("proxy") if isinstance(self.source.get("proxy"), dict) else None
        args = [
            "--ignore-certificate-errors",
            "--disable-blink-features=AutomationControlled",
        ]
        launch_kwargs = {
            "headless": bool(self.source.get("headless", True)),
            "args": args,
        }
        if proxy and proxy.get("server"):
            entry = {"server": str(proxy["server"])}
            if proxy.get("username"):
                entry["username"] = str(proxy["username"])
                entry["password"] = str(proxy.get("password") or "")
            launch_kwargs["proxy"] = entry
        try:
            self._browser = await self._pw.chromium.launch(**launch_kwargs)
        except Exception as error:  # noqa: BLE001 - surface launch failures clearly
            raise RuntimeError(
                f"Could not launch the local Chromium for 1min.ai: {error}"
            ) from error
        # Crawlbase (and some custom exits) re-sign TLS, so the context ignores
        # certificate errors. open_page() picks contexts[0] from the browser.
        await self._browser.new_context(ignore_https_errors=True)
        return self._browser

    async def __aexit__(self, exc_type, exc, tb):
        try:
            if self._browser is not None:
                await self._browser.close()
        except Exception:
            pass
        try:
            if self._pw is not None:
                await self._pw.stop()
        except Exception:
            pass
        return False
