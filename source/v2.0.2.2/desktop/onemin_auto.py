"""1min.ai account auto-creation when a model costs more than credits.

The 1min.ai lane creates one account at a time on its own thread; this
controller decides *when* another account is needed:

* it remembers the model the person picked (chat picker, resolved through the
  chat server's own picker rules),
* quotes that model against the current spendable balance: 1min.ai bills at
  three times the catalogue creditMetadata rates, which are credits per token
  (``INPUT``/``OUTPUT``) — the same 3x rule ``onemin_media`` uses for fixed
  prices,
* when one typical request (the prompt plus a bounded output budget) costs
  more than the best saved account can cover, it starts the existing signup
  lane for one fresh account, checks the new API key, and promotes it to the
  front of the bridge key pool.  Startup itself only validates saved keys
  (and refreshes dead ones from saved login tokens), so a healthy install is
  never re-provisioned on every boot.

It never swaps anything: the bridge hot-reloads the accounts file and rotates
keys, so a new account becomes usable the moment the lane writes it.

Persisted settings live in ``settings["onemin"]``: ``autoCreate`` (default
on).  There is no daily cap: a fresh account is created whenever the chosen
model costs more than the saved accounts' credits.  A short cooldown after
failed starts stops hammer loops.
"""

from __future__ import annotations

import json
import math

import atomic_io
import os
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

API_BASE = "https://api.1min.ai"
ORIGIN_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"
    ),
    "Origin": "https://app.1min.ai",
    "Referer": "https://app.1min.ai/",
    "Accept": "application/json",
    "Content-Type": "application/json",
}
CREDIT_RATE = 3.0
DEFAULT_INPUT_TOKENS = 512
DEFAULT_OUTPUT_TOKENS = 2048
PROMPT_OVERHEAD_TOKENS = 160
DEFAULT_COOLDOWN = 900.0
FAILED_COOLDOWN = 600.0
FRESH_ACCOUNT_CREDITS = 250000


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _today() -> str:
    return time.strftime("%Y-%m-%d")


def _opener():
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _number(value) -> float:
    if isinstance(value, bool):
        return 0.0
    if isinstance(value, (int, float)):
        return float(value) if value > 0 else 0.0
    return 0.0


class OneminAuto:
    def __init__(
        self,
        data_dir: Path,
        settings_get,
        update_settings,
        lane,
        media,
        resolve_pick=None,
        prefer_cb=None,
        log_cb=None,
    ) -> None:
        self.state_dir = Path(data_dir) / "onemin"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.state_path = self.state_dir / "onemin-auto.json"
        self.accounts_path = self.state_dir / "onemin-accounts.json"
        self.pricing_path = self.state_dir / "chat-pricing-cache.json"
        self._settings_get = settings_get
        self._update_settings = update_settings
        self._lane = lane
        self._media = media
        self._resolve_pick = resolve_pick
        self._prefer_cb = prefer_cb
        self._host_log = log_cb
        self._lock = threading.RLock()
        self._wake = threading.Event()
        self._stop = threading.Event()

        self._last_pick: dict | None = None
        self._last_created_at = ""
        self._last_created_email = ""
        self._last_created_day = ""
        self._pricing = {"at": 0.0, "models": {}}
        self._load_state()

        self._creating = False
        self._create_reason = ""
        self._before_emails: set[str] = set()
        self._create_started_at = 0.0
        self._startup_pending = False
        self._startup_running = False
        self._startup = {
            "done": False,
            "status": "pending",
            "note": "Startup check has not run yet.",
            "at": "",
        }
        self._status = "idle"
        self._note = "Waiting for startup check."
        self._last_error = ""
        self._estimate: dict | None = None
        self._balance: dict | None = None
        self._cooldown_until = 0.0
        self._next_eval = time.time() + 30.0
        self._just_created = False
        self._last_eval_at = 0.0
        self._thread = threading.Thread(
            target=self._loop, name="onemin-auto", daemon=True
        )
        self._thread.start()

    # -- persistence ---------------------------------------------------------- #

    def _persist(self) -> None:
        try:
            tmp = self.state_path.with_suffix(".json.tmp")
            tmp.write_text(
                json.dumps(
                    {
                        "lastPick": self._last_pick,
                        "lastCreatedAt": self._last_created_at,
                        "lastCreatedEmail": self._last_created_email,
                        "lastCreatedDay": self._last_created_day,
                    },
                    indent=1,
                ),
                encoding="utf-8",
            )
            atomic_io.replace_with_retry(tmp, self.state_path)
        except OSError:
            pass

    def _load_state(self) -> None:
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(data, dict):
            return
        pick = data.get("lastPick")
        # 1min.ai is Create-only now: drop legacy chat-picker snapshots so the
        # controller does not price a chat model that is no longer served.
        self._last_pick = (
            pick if isinstance(pick, dict) and pick.get("source") == "create" else None
        )
        self._last_created_at = str(data.get("lastCreatedAt") or "")
        self._last_created_email = str(data.get("lastCreatedEmail") or "")
        self._last_created_day = str(data.get("lastCreatedDay") or "")
        try:
            pricing = json.loads(self.pricing_path.read_text(encoding="utf-8"))
            if isinstance(pricing, dict) and isinstance(pricing.get("models"), dict):
                self._pricing = pricing
        except (OSError, ValueError):
            pass

    def _log(self, message: str) -> None:
        text = str(message or "").strip()
        if not text:
            return
        if self._host_log:
            try:
                self._host_log(f"onemin-auto: {text}")
            except Exception:
                pass

    def _save_pricing(self) -> None:
        try:
            atomic_io.atomic_write_json(self.pricing_path, self._pricing, indent=None)
        except OSError:
            pass

    def _save_rows(self, rows: list[dict]) -> None:
        atomic_io.atomic_write_json(self.accounts_path, rows, indent=2)

    def _rows(self) -> list[dict]:
        try:
            rows = json.loads(self.accounts_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []

    @staticmethod
    def _latest(rows: list[dict]) -> dict[str, dict]:
        latest: dict[str, dict] = {}
        for row in rows:
            email = str(row.get("email") or "").strip().lower()
            if email:
                latest[email] = row
        return latest

    # -- settings ------------------------------------------------------------- #

    def _read_cfg(self, settings: dict | None = None) -> dict:
        data = settings if isinstance(settings, dict) else (self._settings_get() or {})
        raw = data.get("onemin") if isinstance(data, dict) else None
        raw = raw if isinstance(raw, dict) else {}
        today = _today()
        day = str(raw.get("autoCreateDay") or "")
        try:
            used = int(raw.get("autoCreateCount") or 0)
        except (TypeError, ValueError):
            used = 0
        if day != today or used < 0:
            day = today
            used = 0
        enabled = raw.get("autoCreate")
        return {
            "enabled": True if enabled is None else bool(enabled),
            "day": day,
            "used": used,
        }

    @staticmethod
    def _normalize_raw(data: dict) -> dict:
        raw = data.get("onemin")
        raw = dict(raw) if isinstance(raw, dict) else {}
        today = _today()
        if str(raw.get("autoCreateDay") or "") != today:
            raw["autoCreateDay"] = today
            raw["autoCreateCount"] = 0
        raw.pop("autoCreateCap", None)
        if "autoCreate" not in raw:
            raw["autoCreate"] = True
        raw["autoCreate"] = bool(raw.get("autoCreate"))
        try:
            raw["autoCreateCount"] = max(0, int(raw.get("autoCreateCount") or 0))
        except (TypeError, ValueError):
            raw["autoCreateCount"] = 0
        data["onemin"] = raw
        return raw

    def configure(self, payload: dict | None = None) -> dict:
        payload = payload or {}
        enabled = payload.get("enabled") if "enabled" in payload else payload.get("autoCreate")

        def mutate(data: dict) -> dict:
            raw = self._normalize_raw(data)
            if enabled is not None:
                raw["autoCreate"] = bool(enabled)
            return self._read_cfg(data)

        cfg = self._update_settings(mutate)
        self._next_eval = 0.0
        self._wake.set()
        return {"cfg": cfg, "view": self.view()}

    def _bump_used(self) -> int:
        def mutate(data: dict) -> int:
            raw = self._normalize_raw(data)
            raw["autoCreateCount"] = int(raw.get("autoCreateCount") or 0) + 1
            return raw["autoCreateCount"]

        return int(self._update_settings(mutate) or 0)

    # -- public API called by the host ---------------------------------------- #

    def note_pick(self, pick: dict | None, source: str = "chat") -> None:
        """Remember what the person selected so cost can be checked live."""
        if not isinstance(pick, dict):
            self._last_pick = None
        else:
            stored = {}
            for key in (
                "lane", "id", "name", "family", "mode", "provider", "promptTokens",
                "body", "credits", "affordable",
            ):
                value = pick.get(key)
                if value is None or value == "":
                    continue
                stored[key] = value
            stored["source"] = str(source or "chat")
            stored["at"] = _now_iso()
            self._last_pick = stored
        self._just_created = False
        self._next_eval = min(self._next_eval, time.time() + 0.4) if self._next_eval else 0.0
        self._persist()
        self._wake.set()

    def startup_check(self, force: bool = False) -> dict:
        """Queue the non-blocking startup validation / bootstrap."""
        if self._startup_running:
            return self._startup
        if self._startup.get("done") and not force:
            return self._startup
        self._startup_pending = True
        self._next_eval = 0.0
        self._wake.set()
        return self._startup

    def kick(self, delay: float = 0.0) -> None:
        self._next_eval = min(self._next_eval or time.time() + delay, time.time() + delay)
        self._wake.set()

    def close(self) -> None:
        self._stop.set()
        self._wake.set()

    def view(self) -> dict:
        cfg = self._read_cfg()
        now = time.time()
        cooldown = max(0, int(self._cooldown_until - now)) if self._cooldown_until > now else 0
        startup = dict(self._startup or {})
        status = self._status
        if not cfg["enabled"] and not self._creating and status not in ("created",):
            status = "off"
        return {
            "ok": True,
            "enabled": cfg["enabled"],
            "used": cfg["used"],
            "day": cfg["day"],
            "status": status,
            "note": self._note,
            "lastError": self._last_error,
            "creating": self._creating,
            "laneRunning": self._lane.running(),
            "cooldownSeconds": cooldown,
            "estimate": self._estimate,
            "balance": self._balance,
            "lastCreatedAt": self._last_created_at,
            "lastCreatedEmail": self._last_created_email,
            "startup": startup,
            "pricingModels": len((self._pricing.get("models") or {})),
            "pricingAt": (
                time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(self._pricing.get("at") or 0))
                if self._pricing.get("at")
                else ""
            ),
            "lastEvalAt": (
                time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(self._last_eval_at))
                if self._last_eval_at
                else ""
            ),
        }

    # -- pricing -------------------------------------------------------------- #

    def _load_pricing(self, force: bool = False) -> dict:
        now = time.time()
        cached = self._pricing
        if (
            not force
            and isinstance(cached.get("models"), dict)
            and cached.get("models")
            and now - float(cached.get("at") or 0) < 600.0
        ):
            return cached
        rows = self._media._call_json(
            "GET",
            lambda team_id, _entry: f"/models?feature=UNIFY_CHAT_WITH_AI&teamId={team_id or ''}",
            timeout=35.0,
        )
        models = {}
        for row in (rows.get("models") or rows.get("data") or []):
            if not isinstance(row, dict):
                continue
            model_id = str(row.get("modelId") or row.get("id") or "").strip()
            if not model_id:
                continue
            meta = row.get("creditMetadata") if isinstance(row.get("creditMetadata"), dict) else {}
            try:
                max_out = int(meta.get("MAX_OUTPUT_TOKEN") or 0)
            except (TypeError, ValueError):
                max_out = 0
            models[model_id] = {
                "id": model_id,
                "name": str(row.get("name") or model_id),
                "input": _number(meta.get("INPUT")),
                "output": _number(meta.get("OUTPUT")),
                "context": _number(meta.get("CONTEXT")),
                "max_output": max_out,
            }
        if not models:
            raise RuntimeError("1min.ai returned no chat model prices.")
        self._pricing = {"at": now, "models": models}
        self._save_pricing()
        return self._pricing

    # -- balance -------------------------------------------------------------- #

    def _test_api_key(self, key: str) -> tuple[bool | None, str]:
        """True = key works, False = rejected, None = network/upstream unknown."""
        key = str(key or "").strip()
        if not key:
            return False, "no key"
        request = urllib.request.Request(
            f"{API_BASE}/openai/v1/models", headers={**ORIGIN_HEADERS, "API-KEY": key}
        )
        try:
            with _opener().open(request, timeout=20) as response:
                response.read(64)
                if 200 <= response.status < 300:
                    return True, f"HTTP {response.status}"
                return None, f"HTTP {response.status}"
        except urllib.error.HTTPError as error:
            if error.code in (401, 403):
                return False, f"HTTP {error.code}"
            return None, f"HTTP {error.code}"
        except Exception as error:  # noqa: BLE001
            return None, f"network: {error}"

    def _credits(self) -> dict | None:
        """Best saved account balance from live credits, else saved rows."""
        credits = None
        total = None
        source = ""
        try:
            bal = self._media.balance()
            if isinstance(bal, dict):
                if isinstance(bal.get("maxSpendable"), int):
                    credits = int(bal["maxSpendable"])
                    total = int(bal.get("combinedBalance") or credits)
                    source = "live"
        except Exception:  # noqa: BLE001
            pass
        rows = self._rows()
        if credits is None:
            saved = []
            for row in self._latest(rows).values():
                if not str(row.get("apiKey") or "").strip():
                    continue
                try:
                    saved.append(int(row.get("credit")))
                except (TypeError, ValueError):
                    continue
            if saved:
                credits = max(saved)
                total = sum(saved)
                source = "saved"
        if credits is None:
            return None
        return {"credits": int(credits), "total": int(total or credits), "source": source, "at": _now_iso()}

    # -- account key validation / bootstrap ----------------------------------- #

    def _validate_rows(self) -> tuple[int, list[dict]]:
        """Test saved keys; mint replacements from saved login tokens."""
        if self._lane.running():
            return 0, []
        rows = self._rows()
        latest = self._latest(rows)
        details: list[dict] = []
        healthy = 0
        changed = False
        for email, row in latest.items():
            key = str(row.get("apiKey") or "").strip()
            ok: bool | None = None
            detail = ""
            if key:
                ok, detail = self._test_api_key(key)
            if ok is True or ok is None:
                if ok is True:
                    healthy += 1
                else:
                    # Unknown upstream is not proof of a dead key; do not mint.
                    healthy += 1
                details.append({"email": email, "ok": True, "detail": detail})
                continue
            token = str(row.get("token") or "").strip()
            team = str(row.get("teamId") or "").strip()
            minted = ""
            if token and team:
                try:
                    minted = str(self._lane.mint_api_key(token, team) or "").strip()
                except Exception as error:  # noqa: BLE001
                    detail = f"{detail}; mint failed: {error}"[:200]
            if minted:
                row["apiKey"] = minted
                row["apiKeyMintedAt"] = _now_iso()
                changed = True
                check, mint_detail = self._test_api_key(minted)
                if check is not False:
                    healthy += 1
                    details.append({"email": email, "ok": True, "detail": "minted key works"})
                    continue
                detail = f"minted key rejected: {mint_detail}"
            details.append({"email": email, "ok": False, "detail": detail or "key rejected"})
        if changed:
            self._save_rows(rows)
        return healthy, details

    def _bootstrap(self) -> None:
        self._startup = {
            "done": False,
            "status": "checking",
            "note": "Checking saved 1min.ai accounts…",
            "at": _now_iso(),
        }
        healthy, details = self._validate_rows()
        rows = list(self._latest(self._rows()).values())
        if rows and healthy == 0:
            bad = [d for d in details if not d["ok"]]
            if bad:
                target = bad[0]["email"]
                self._log(f"no usable key; refreshing {target} through the browser")
                self._startup["note"] = "Refreshing a saved 1min.ai key…"
                try:
                    self._lane.refresh_keys({"force": True, "email": target})
                except Exception as error:  # noqa: BLE001
                    self._log(f"key refresh failed: {error}")
                healthy, details = self._validate_rows()
        rows = list(self._latest(self._rows()).values())
        if healthy > 0:
            self._startup = {
                "done": True,
                "status": "ok",
                "note": f"{healthy} of {len(rows)} 1min.ai key(s) answered.",
                "at": _now_iso(),
            }
            self._log(f"startup: {healthy}/{len(rows)} saved key(s) answered")
            return
        if not rows:
            self._startup = {
                "done": True,
                "status": "needs-account",
                "note": "No 1min.ai account yet. Create one on the 1min.ai tab; auto-create adds one when a chosen model costs more than your credits.",
                "at": _now_iso(),
            }
            return
        self._startup = {
            "done": True,
            "status": "needs-attention",
            "note": "Saved 1min.ai keys did not answer. Refresh API keys on the 1min.ai tab.",
            "at": _now_iso(),
        }

    # -- creating one account ------------------------------------------------- #

    def _trigger_create(self, reason: str) -> dict:
        with self._lock:
            if self._creating or self._lane.running():
                return {
                    "started": False,
                    "message": "A 1min.ai signup is already running.",
                    "cooldown": 2,
                }
            cfg = self._read_cfg()
            if not cfg["enabled"]:
                return {"started": False, "message": "Auto-create is off.", "cooldown": 60}
            now = time.time()
            if self._cooldown_until > now:
                return {
                    "started": False,
                    "message": "Waiting out the pause before the next 1min.ai signup attempt.",
                    "cooldown": int(self._cooldown_until - now) + 1,
                }
            before = set(self._latest(self._rows()).keys())
            try:
                self._lane.start({})
            except Exception as error:  # noqa: BLE001
                message = str(error) or "The 1min.ai lane could not start."
                self._last_error = message
                self._cooldown_until = now + FAILED_COOLDOWN
                self._log(f"signup could not start: {message}")
                return {"started": False, "message": message, "cooldown": int(FAILED_COOLDOWN)}
            self._creating = True
            self._create_reason = reason
            self._before_emails = before
            self._create_started_at = now
            self._last_error = ""
            self._log(f"started a 1min.ai signup ({reason})")
            return {"started": True, "message": "Creating a new 1min.ai account.", "cooldown": 0}

    def _finalize_create(self) -> None:
        self._creating = False
        reason = self._create_reason
        self._create_reason = ""
        lane_view = self._lane.view().get("onemin") or {}
        lane_status = str(lane_view.get("status") or "")
        current = self._latest(self._rows())
        new_emails = [email for email in current if email not in self._before_emails]
        if lane_status == "done" and new_emails:
            email = new_emails[-1]
            row = current.get(email) or {}
            api_key = str(row.get("apiKey") or "").strip()
            token = str(row.get("token") or "").strip()
            key_state: bool | None = None
            key_detail = ""
            if api_key and token:
                key_state, key_detail = self._test_api_key(api_key)
            if api_key and token and key_state is not False:
                self._last_created_at = _now_iso()
                self._last_created_email = email
                self._last_created_day = _today()
                self._last_error = ""
                self._cooldown_until = 0.0
                self._just_created = True
                used = self._bump_used()
                self._status = "created"
                if key_state is True and callable(self._prefer_cb):
                    try:
                        self._prefer_cb(email)
                    except Exception as exc:  # noqa: BLE001
                        self._log(f"could not prefer {email}: {exc}")
                if key_state is True:
                    self._note = (
                        f"New 1min.ai account added ({email}), verified and picked first."
                    )
                else:
                    self._note = (
                        f"New 1min.ai account added ({email}) "
                        f"(key check {key_detail or 'inconclusive'})."
                    )
                self._log(
                    f"signup done: {email} key={key_detail or 'inconclusive'} "
                    f"({used} created today)"
                )
                self._startup = {
                    "done": True,
                    "status": "ok",
                    "note": f"New 1min.ai account created ({email}).",
                    "at": _now_iso(),
                }
                self._persist()
                return
            if api_key and token and key_state is False:
                error = f"The new 1min.ai account API key was rejected ({key_detail})."
            else:
                error = "The new 1min.ai account is missing its API key or login token."
        elif lane_status == "failed":
            error = str(lane_view.get("lastError") or "The 1min.ai signup failed.")
        elif lane_status in ("idle", "stopping", "stopped"):
            error = "The 1min.ai signup was stopped before it finished."
        else:
            error = f"The 1min.ai signup ended without a new account ({lane_status or 'unknown'})."
        self._last_error = error
        self._cooldown_until = time.time() + FAILED_COOLDOWN
        self._status = "failed"
        self._note = "Creating a new 1min.ai account failed; will retry after the pause."
        self._log(f"signup failed ({reason}): {error}")
        if not self._startup.get("done") and self._startup.get("status") == "creating":
            self._startup = {
                "done": True,
                "status": "failed",
                "note": error[:240],
                "at": _now_iso(),
            }

    # -- model cost evaluation ------------------------------------------------ #

    def _resolve_if_needed(self, pick: dict) -> dict:
        if pick.get("id") and pick.get("lane"):
            return pick
        if not callable(self._resolve_pick):
            return pick
        body = pick.get("body") if isinstance(pick.get("body"), dict) else None
        if body is None:
            body = {
                "lane": pick.get("lane") or "auto",
                "family": pick.get("family") or "",
                "mode": pick.get("mode") or "",
            }
        try:
            resolved = self._resolve_pick(body)
        except Exception as error:  # noqa: BLE001
            self._log(f"could not resolve pick: {error}")
            resolved = None
        if isinstance(resolved, dict) and resolved.get("id"):
            merged = dict(pick)
            for key in ("lane", "id", "name", "family", "mode", "provider"):
                if resolved.get(key) not in (None, ""):
                    merged[key] = resolved[key]
            return merged
        return pick

    def _evaluate(self) -> None:
        self._last_eval_at = time.time()
        cfg = self._read_cfg()
        if not cfg["enabled"]:
            self._status = "off"
            self._note = "Auto-create is off. Turn it on to add an account when a model costs more than your credits."
            self._next_eval = time.time() + 45.0
            return
        if self._creating or self._lane.running():
            self._next_eval = time.time() + 2.0
            return
        pick = dict(self._last_pick or {})
        if not pick:
            self._status = "idle"
            self._note = "Pick a 1min.ai model in the Create tab to compare its cost with your credits."
            self._next_eval = time.time() + 45.0
            return
        if str(pick.get("source") or "") != "create":
            pick = self._resolve_if_needed(pick)
        lane_id = str(pick.get("lane") or "auto").strip().lower()
        if lane_id in ("puter", "gptree", "slash", "capriole"):
            self._status = "not-applicable"
            self._note = f"That model runs on {lane_id}, not 1min.ai."
            self._next_eval = time.time() + 300.0
            return
        model_id = str(pick.get("id") or "").strip()
        if not model_id:
            if lane_id not in ("auto", "onemin"):
                self._status = "not-applicable"
                self._note = "That model is not served by 1min.ai."
                self._next_eval = time.time() + 300.0
                return
            self._status = "idle"
            self._note = "Pick a 1min.ai model in the Create tab to compare its cost with your credits."
            self._next_eval = time.time() + 45.0
            return
        label = str(pick.get("name") or model_id)
        if str(pick.get("source") or "") == "create":
            try:
                cost = int(pick.get("credits"))
            except (TypeError, ValueError):
                cost = None
            if cost is None:
                self._status = "idle"
                self._note = "That Create model has no published credit price yet."
                self._next_eval = time.time() + 120.0
                return
            balance = self._credits()
            self._balance = balance
            self._estimate = {
                "model": model_id,
                "label": str(pick.get("name") or model_id),
                "credits": cost,
                "source": "create",
            }
            if balance is None:
                self._status = "balance-unavailable"
                self._note = "No 1min.ai credit balance is readable yet."
                self._next_eval = time.time() + 30.0
                return
        else:
            try:
                pricing = self._load_pricing()
            except Exception as error:  # noqa: BLE001
                self._status = "price-unavailable"
                self._note = "Could not read 1min.ai model prices right now; will retry."
                self._log(f"pricing unavailable: {error}")
                self._next_eval = time.time() + 60.0
                return
            row = (pricing.get("models") or {}).get(model_id)
            if not row:
                self._status = "unpriced"
                self._note = "That model is not in 1min.ai's chat price list."
                self._next_eval = time.time() + 180.0
                return
            in_rate = float(row.get("input") or 0.0)
            out_rate = float(row.get("output") or 0.0)
            if in_rate <= 0 and out_rate <= 0:
                self._status = "unpriced"
                self._note = "That model does not quote per-token credit prices."
                self._next_eval = time.time() + 300.0
                return
            try:
                prompt_tokens = int(pick.get("promptTokens") or 0)
            except (TypeError, ValueError):
                prompt_tokens = 0
            input_tokens = max(64, prompt_tokens or DEFAULT_INPUT_TOKENS) + PROMPT_OVERHEAD_TOKENS
            output_tokens = DEFAULT_OUTPUT_TOKENS
            max_out = int(row.get("max_output") or 0)
            if max_out > 0:
                output_tokens = min(output_tokens, max_out)
            cost = int(math.ceil(CREDIT_RATE * (in_rate * input_tokens + out_rate * output_tokens)))
            label = str(pick.get("name") or row.get("name") or model_id)
            balance = self._credits()
            self._balance = balance
            self._estimate = {
                "model": model_id,
                "label": label,
                "inputTokens": input_tokens,
                "outputTokens": output_tokens,
                "inputRate": in_rate,
                "outputRate": out_rate,
                "rate": CREDIT_RATE,
                "credits": cost,
            }
            if balance is None:
                self._status = "balance-unavailable"
                self._note = "No 1min.ai credit balance is readable yet."
                self._next_eval = time.time() + 30.0
                return
        credits = int(balance["credits"])
        if cost <= credits:
            self._just_created = False
            self._status = "ok"
            self._note = (
                f"{label} fits: about {cost:,} credits per request vs {credits:,} available."
            )
            self._next_eval = time.time() + 15.0
            return
        # The selected model costs more than the best saved account can cover.
        now = time.time()
        if self._just_created:
            self._status = "too-expensive"
            self._note = (
                f"{label} needs about {cost:,} credits per request — more than a fresh "
                f"1min.ai account holds ({credits:,}). Pick a cheaper model."
            )
            self._next_eval = now + 300.0
            return
        if self._cooldown_until > now:
            wait = int(self._cooldown_until - now) + 1
            self._status = "cooldown"
            self._note = (
                f"{label} needs about {cost:,} credits vs {credits:,} available; "
                f"next account attempt in {wait}s."
            )
            self._next_eval = now + min(wait, 10.0)
            return
        self._status = "creating"
        self._note = (
            f"{label} needs about {cost:,} credits per request vs {credits:,} available. "
            "Creating a new 1min.ai account…"
        )
        result = self._trigger_create("model-cost")
        if not result.get("started"):
            self._status = "cooldown" if self._cooldown_until > now else "failed"
            self._note = result.get("message") or "Could not start a 1min.ai signup."
            self._next_eval = now + max(5.0, min(float(result.get("cooldown") or 15), 60.0))
            return
        self._next_eval = now + 2.0

    # -- background loop ------------------------------------------------------ #

    def _loop(self) -> None:
        while not self._stop.is_set():
            delay = 2.0
            try:
                if self._creating:
                    if self._lane.running():
                        delay = 2.0
                    else:
                        self._finalize_create()
                        self._startup_pending = False
                        self._next_eval = 0.0
                        delay = 0.2
                elif self._startup_pending:
                    self._startup_pending = False
                    self._startup_running = True
                    try:
                        self._bootstrap()
                    finally:
                        self._startup_running = False
                    if self._creating:
                        delay = 2.0
                    else:
                        self._next_eval = 0.0
                        delay = 0.2
                elif time.time() >= self._next_eval:
                    self._evaluate()
                    delay = max(0.2, min(30.0, self._next_eval - time.time()))
                else:
                    delay = max(0.2, min(5.0, self._next_eval - time.time()))
            except Exception as error:  # noqa: BLE001 - keep the loop alive
                self._last_error = str(error)[:240]
                self._status = "failed"
                self._note = "The 1min.ai auto-create check hit an error; will retry."
                if self._startup and not self._startup.get("done"):
                    self._startup = {
                        "done": True,
                        "status": "failed",
                        "note": f"1min.ai startup check failed: {error}"[:240],
                        "at": _now_iso(),
                    }
                self._log(f"check error: {error}")
                self._next_eval = time.time() + 30.0
                delay = 5.0
            self._wake.wait(delay)
            self._wake.clear()
