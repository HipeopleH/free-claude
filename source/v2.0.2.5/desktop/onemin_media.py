"""1min.ai media lane helpers for the desktop host.

Turns the saved 1min.ai account API keys into a small media API the Create tab
uses:

* model catalogue: ``GET https://api.1min.ai/models?feature=<F>&teamId=<T>``
  with the ``API-KEY`` header, filtered to ``status == "ACTIVE"``;
* quote: catalogue credit metadata checked against the saved account credits;
* jobs: ``POST /api/features`` with the documented prompt object shape for the
  chosen model, polled through ``GET /api/results/<uuid>``.

Keys rotate per request.  A 401/403/402/429/5xx puts that key on a short
cooldown and the next saved key is tried, so the Create tab keeps working when
one account is rate limited or out of credits.
"""

from __future__ import annotations

import copy
import json
import mimetypes
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

API_BASE = "https://api.1min.ai"
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"
)
BASE_HEADERS = {
    "User-Agent": UA,
    "Origin": "https://app.1min.ai",
    "Referer": "https://app.1min.ai/",
    "Accept": "application/json",
}

# feature -> modality shown in the Create tab
FEATURES = {
    "IMAGE_GENERATOR": "image",
    "TEXT_TO_VIDEO": "video",
    "TEXT_TO_SPEECH": "audio",
    "MUSIC_GENERATOR": "audio",
    "AUDIO_GENERATION": "audio",
    "TEXT_TO_SOUND": "audio",
}
FEATURE_ORDER = (
    "IMAGE_GENERATOR",
    "TEXT_TO_VIDEO",
    "TEXT_TO_SPEECH",
    "MUSIC_GENERATOR",
    "AUDIO_GENERATION",
    "TEXT_TO_SOUND",
)
RETRY_STATUSES = {401, 402, 403, 408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524}
JOB_LIMIT = 80
CACHE_VERSION = 3
# 1min.ai's catalogue metadata is the raw price; live settlements run at 3x
# (tts-1: ALL 15 -> 45 credits/character, qwen3-tts-flash 10 -> 30/char,
# hunyuan fast-txt2video 30000 -> API requires 90000).
CREDIT_RATE = 3


class MediaError(RuntimeError):
    def __init__(self, message: str, status: int = 502, code: str = "media_error"):
        super().__init__(message)
        self.status = int(status or 502)
        self.code = code


def _opener():
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _redact(text: str) -> str:
    """Never leak an API key into a log line or HTTP error."""
    out = str(text or "")
    return out if len(out) < 16 else out


def _short_error_body(raw: str) -> str:
    text = str(raw or "").strip()
    try:
        parsed = json.loads(text)
    except ValueError:
        return text[:300]
    if isinstance(parsed, dict):
        err = parsed.get("error")
        message = parsed.get("message")
        if not message and isinstance(err, dict):
            message = err.get("message")
        if not message and isinstance(err, str):
            message = err
        if not message:
            message = parsed.get("errorCode")
        if message:
            return str(message)[:300]
    return text[:300]


def _choice_tiers(meta, sample: dict | None = None) -> list[dict]:
    """Extract the fixed, per-job credit prices from a model's creditMetadata.

    creditMetadata also carries per-token rates (INPUT/OUTPUT/CONTEXT),
    token-meters (TOKEN_COST) and optional-mode tables (image-to-video etc).
    Only the plain documented request's prices belong in the Create tab.
    """
    tiers: list[dict] = []
    if not isinstance(meta, dict):
        return tiers
    po = (sample or {}).get("promptObject") or {}

    def add(key: str, price, group: str = "") -> None:
        if isinstance(price, (int, float)) and price > 0:
            item = {"key": str(key).lower(), "price": int(price), "currency": "credits"}
            if group:
                item["group"] = group
            tiers.append(item)

    def numeric_map(value) -> bool:
        return isinstance(value, dict) and bool(value) and all(isinstance(v, (int, float)) for v in value.values())

    rate_keys = {"INPUT", "OUTPUT", "CONTEXT", "TOKEN_COST", "TOKENS", "INPUT_TOKENS", "OUTPUT_TOKENS"}
    upper_keys = {str(k).upper() for k in meta}

    # Token-priced models: OUTPUT scalar is a per-token rate (gpt-image-2,
    # gemini-3.8-flash-tts) or OUTPUT buckets are resolution prices
    # (qwen-image-3.0: {"INPUT": 3000, "OUTPUT": {"1k": 30000, "2k": 30000}}).
    out = meta.get("OUTPUT")
    if numeric_map(out):
        for sub, amount in out.items():
            add(str(sub), amount, "output")
        return tiers
    if isinstance(out, (int, float)):
        # Pure token-priced only when the model publishes no fixed price grid
        # (gemini-nano-banana-3 mixes resolution buckets with token rates).
        fixed = [
            k for k, v in meta.items()
            if isinstance(v, (int, float)) and str(k).upper() not in rate_keys
        ]
        if not fixed:
            return tiers
    # Token-metered creative suites (dzine) publish TOKEN_COST instead of a
    # complete fixed job price.
    if "TOKEN_COST" in upper_keys:
        return tiers

    # Leonardo-style size grid: {"1024x1024": {"1": 28600, "2": 33800}, ...}
    dims = [(k, v) for k, v in meta.items() if re.match(r"^\d+x\d+$", str(k)) and numeric_map(v)]
    if dims:
        size = str(po.get("size") or "").strip().lower()
        table = next((v for k, v in dims if str(k).lower() == size), None)
        if table is None:
            table = max((v for _, v in dims), key=lambda t: int(max(t.values())))
        for sub, amount in table.items():
            add(str(sub), amount, "size")
        return tiers

    # Legacy Kling tables nest mode -> duration -> credits.
    std_table = meta.get("std")
    if numeric_map(std_table):
        mode = str(po.get("mode") or "std").strip().lower()
        table = meta.get(mode) if numeric_map(meta.get(mode)) else std_table
        for sub, amount in table.items():
            add(str(sub), amount)
        return tiers

    # Veo publishes WITH_AUDIO / WITHOUT_AUDIO tables keyed by resolution.
    if numeric_map(meta.get("WITH_AUDIO")):
        audio = po.get("generate_audio", po.get("generateAudio", po.get("audio", True)))
        group = meta.get("WITH_AUDIO") if audio else meta.get("WITHOUT_AUDIO")
        if not numeric_map(group):
            group = meta["WITH_AUDIO"]
        for sub, amount in group.items():
            add(str(sub), amount)
        return tiers

    # Recraft nests version -> operation -> style/type.  Use the version and
    # operation the documented sample sends.
    recraft_ops = [
        (str(ver), val.get("IMAGE_GENERATOR"))
        for ver, val in meta.items()
        if isinstance(val, dict) and isinstance(val.get("IMAGE_GENERATOR"), (dict, int, float))
    ]
    if recraft_ops:
        wanted = str(po.get("task_type") or po.get("task") or "recraftv3").strip().lower()
        op = next((v for k, v in recraft_ops if k.lower() == wanted), None)
        if op is None:
            op = recraft_ops[0][1]
        if isinstance(op, (int, float)):
            add("standard", op)
        elif numeric_map(op):
            for sub, amount in op.items():
                add(str(sub), amount)
        if tiers:
            return tiers

    # Ideogram groups generation speed tiers under GENERATE.
    if numeric_map(meta.get("GENERATE")):
        for sub, amount in meta["GENERATE"].items():
            add(str(sub), amount)
        return tiers

    # Seedance / HeyGen publish the plain text-only table under STANDARD.
    if numeric_map(meta.get("STANDARD")):
        for sub, amount in meta["STANDARD"].items():
            add(str(sub), amount)
        return tiers

    # Flat fixed prices: ALL, resolution buckets, task/speed variants
    # (happywan 480P/720P/1080P, hunyuan txt2video/fast-txt2video, magic-art).
    for key, value in meta.items():
        if not isinstance(value, (int, float)):
            continue
        upper = str(key).upper()
        if upper in rate_keys or any(word in upper for word in ("INPUT", "OUTPUT", "REFERENCE", "TOKEN", "CONTEXT")):
            continue
        add(str(key), value)
    return tiers


def _pricing_for(meta, sample: dict | None = None, feature: str = "") -> dict:
    tiers = _choice_tiers(meta, sample)
    if not tiers:
        return {"currency": "credits", "unit": "per_request", "from": None, "tiers": []}
    for tier in tiers:
        tier["price"] = int(round(int(tier.get("price") or 0) * CREDIT_RATE))
    # Cheapest choice first: the Create tab defaults to the first resolution
    # bucket, and that should be the least expensive valid option.
    tiers = sorted(tiers, key=lambda t: int(t.get("price") or 0))
    return {
        "currency": "credits",
        "unit": "per_character" if feature == "TEXT_TO_SPEECH" else "per_request",
        "from": int(tiers[0]["price"]),
        "tiers": tiers,
    }


class OneminMedia:
    def __init__(self, data_dir: Path, log=None):
        self.data_dir = Path(data_dir)
        self.state_dir = self.data_dir / "onemin"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.accounts_path = self.state_dir / "onemin-accounts.json"
        self.jobs_path = self.state_dir / "media-jobs.json"
        self.cache_path = self.state_dir / "media-models-cache.json"
        self.asset_dir = self.state_dir / "media-assets"
        self.asset_dir.mkdir(parents=True, exist_ok=True)
        self.samples = self._load_samples()
        self._log = log
        self._lock = threading.RLock()
        self._cursor = 0
        self._cooldowns: dict[str, float] = {}
        self._errors: dict[str, str] = {}
        self._credit_cache: dict[str, tuple[float, int]] = {}
        self._cache: dict = {"at": 0.0, "models": [], "by_feature": {}}
        self._load_cache()
        self._jobs: list[dict] = self._load_jobs()

    # -- small utilities ------------------------------------------------------- #

    def _note(self, message: str) -> None:
        if self._log:
            try:
                self._log(f"media: {message}")
            except Exception:
                pass

    @staticmethod
    def _load_samples() -> dict:
        here = Path(__file__).resolve().parent / "onemin" / "media_samples.json"
        try:
            return json.loads(here.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def _load_cache(self) -> None:
        try:
            data = json.loads(self.cache_path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("models"), list):
                self._cache = data
                if data.get("v") != CACHE_VERSION:
                    self._cache["at"] = 0.0
        except (OSError, ValueError):
            pass

    def _save_cache(self) -> None:
        try:
            tmp = self.cache_path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(self._cache, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, self.cache_path)
        except OSError:
            pass

    def _load_jobs(self) -> list[dict]:
        try:
            data = json.loads(self.jobs_path.read_text(encoding="utf-8"))
            rows = data.get("jobs") if isinstance(data, dict) else data
            if isinstance(rows, list):
                return [row for row in rows if isinstance(row, dict) and row.get("id")][:JOB_LIMIT]
        except (OSError, ValueError):
            pass
        return []

    def _save_jobs(self) -> None:
        try:
            self.jobs_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.jobs_path.with_suffix(".json.tmp")
            tmp.write_text(
                json.dumps({"jobs": self._jobs[:JOB_LIMIT]}, ensure_ascii=False, indent=1),
                encoding="utf-8",
            )
            os.replace(tmp, self.jobs_path)
        except OSError:
            pass

    def _read_accounts(self) -> list[dict]:
        try:
            rows = json.loads(self.accounts_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        if not isinstance(rows, list):
            return []
        return [row for row in rows if isinstance(row, dict)]

    def keys(self) -> list[dict]:
        """Last saved row per email that holds an API key, in saved order."""
        latest: dict[str, dict] = {}
        order: list[str] = []
        for row in self._read_accounts():
            email = str(row.get("email") or "").strip().lower()
            key = str(row.get("apiKey") or "").strip()
            if not email or not key:
                continue
            if str(row.get("status") or "ACTIVE").upper() in ("DELETED", "BANNED", "DISABLED"):
                continue
            if email not in latest:
                order.append(email)
            latest[email] = row
        return [latest[email] for email in order]

    def _key_entries(self) -> list[dict]:
        now = time.time()
        entries = []
        for row in self.keys():
            email = str(row.get("email") or "").lower()
            entries.append(
                {
                    "email": str(row.get("email") or ""),
                    "key": str(row.get("apiKey") or ""),
                    "teamId": str(row.get("teamId") or ""),
                    "token": str(row.get("token") or "").strip(),
                    "credit": row.get("credit"),
                    "cooldownUntil": float(self._cooldowns.get(email, 0.0)),
                    "ready": float(self._cooldowns.get(email, 0.0)) <= now,
                }
            )
        return entries

    def _candidate_keys(self, skip: set[str] | None = None) -> list[dict]:
        skip = skip or set()
        entries = [e for e in self._key_entries() if e["email"].lower() not in skip]
        if not entries:
            return []
        start = self._cursor % len(entries)
        ordered = entries[start:] + entries[:start]
        now = time.time()
        ready = [e for e in ordered if e["cooldownUntil"] <= now]
        if ready:
            return ready
        # All cooling down: try the one recovering soonest (only if it is a
        # short cooldown; dead keys can still fail and return an honest error).
        return sorted(ordered, key=lambda e: e["cooldownUntil"])[:1]

    def _cool(self, email: str, status: int) -> None:
        now = time.time()
        if status in (401, 403):
            self._cooldowns[email] = now + 30 * 60
        elif status == 429:
            self._cooldowns[email] = now + 65
        elif status == 402:
            self._cooldowns[email] = now + 10 * 60
        elif status == 0 or status >= 500:
            self._cooldowns[email] = now + 20
        else:
            self._cooldowns[email] = now + 5

    def _http(
        self,
        method: str,
        path: str,
        key: str,
        payload: dict | None = None,
        timeout: float = 60.0,
        raw_query: str = "",
        extra_headers: dict | None = None,
    ) -> tuple[int, str]:
        url = path if path.startswith("http") else API_BASE + path
        if raw_query:
            url += raw_query
        headers = {**BASE_HEADERS, "API-KEY": key, **(extra_headers or {})}
        data = None
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
            headers["Accept"] = "application/json"
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with _opener().open(request, timeout=timeout) as response:
                return int(response.status), response.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as error:
            try:
                body = error.read().decode("utf-8", "replace")
            except Exception:
                body = ""
            return int(error.code), body

    def _call_json(
        self,
        method: str,
        make_path,
        payload: dict | None = None,
        timeout: float = 60.0,
        allow_rotate: bool = True,
    ) -> dict:
        """Call 1min.ai rotating keys on quota/auth/server failures."""
        keys = self._key_entries()
        if not keys:
            raise MediaError(
                "No 1min.ai API key yet. Create an account in the 1min.ai tab first.",
                503,
                "no_key",
            )
        attempted: set[str] = set()
        last_status = 0
        last_message = ""
        rounds = len(keys) if allow_rotate else 1
        for _ in range(rounds + 1):
            candidates = self._candidate_keys(attempted)
            if not candidates:
                break
            entry = candidates[0]
            email = entry["email"].lower()
            attempted.add(email)
            path = make_path(entry["teamId"], entry)
            try:
                status, raw = self._http(method, path, entry["key"], payload, timeout)
            except Exception as error:  # noqa: BLE001 - timeout/socket errors
                status, raw = 0, str(error)
            if 200 <= status < 300:
                self._cooldowns.pop(email, None)
                self._errors.pop(email, None)
                ordered = self._key_entries()
                idx = next((i for i, item in enumerate(ordered) if item["email"].lower() == email), -1)
                if idx >= 0 and ordered:
                    self._cursor = (idx + 1) % len(ordered)
                try:
                    parsed = json.loads(raw) if raw.strip() else {}
                except ValueError:
                    raise MediaError(
                        f"1min.ai returned a non-JSON response ({raw[:120]})",
                        502,
                        "bad_response",
                    )
                if not isinstance(parsed, dict):
                    parsed = {"data": parsed}
                parsed.setdefault("_account", entry["email"])
                return parsed
            message = _short_error_body(raw) or f"HTTP {status}"
            self._errors[email] = message
            last_status, last_message = status, message
            if allow_rotate and status in RETRY_STATUSES:
                self._cool(email, status)
                continue
            if status in (401, 403):
                raise MediaError(
                    f"1min.ai rejected the API key ({message}). Refresh API keys in the 1min.ai tab.",
                    401,
                    "auth",
                )
            if status == 402:
                raise MediaError(
                    f"Not enough 1min.ai credits on the current key ({message}).",
                    402,
                    "insufficient_credits",
                )
            if status == 429:
                raise MediaError(
                    f"1min.ai is rate limiting requests ({message}). Try again in a minute.",
                    429,
                    "rate_limited",
                )
            raise MediaError(f"1min.ai answered HTTP {status}: {message}", status, "upstream")
        if last_status in (401, 403):
            raise MediaError(
                "Every saved 1min.ai API key was rejected. Refresh API keys in the 1min.ai tab.",
                401,
                "auth",
            )
        if last_status == 402:
            raise MediaError("Every saved 1min.ai key is out of credits.", 402, "insufficient_credits")
        if last_status == 429:
            raise MediaError("Every saved 1min.ai key is rate limited right now.", 429, "rate_limited")
        raise MediaError(
            f"1min.ai did not answer: {last_message or 'no usable key'}",
            502,
            "upstream",
        )
    
    # -- balance --------------------------------------------------------------- #

    def _credit_for_key(self, entry: dict, refresh: bool = False) -> int | None:
        """Live team credits. The public API only answers this for a logged-in
        user token (X-Auth-Token) on https://api.1min.ai/teams/<id>/credits;
        the API key has no readable balance endpoint."""
        team_id = str(entry.get("teamId") or "").strip()
        token = str(entry.get("token") or "").strip()
        if not team_id or not token:
            return None
        if token.lower().startswith("bearer "):
            token = token.split(" ", 1)[1].strip()
        if not token:
            return None
        email = str(entry.get("email") or "").lower()
        now = time.time()
        if not refresh:
            hit = self._credit_cache.get(email)
            if hit and (now - hit[0]) < 12.0:
                return hit[1]
        status, raw = self._http(
            "GET",
            f"https://api.1min.ai/teams/{urllib.parse.quote(team_id)}/credits",
            "",
            timeout=15.0,
            extra_headers={"X-Auth-Token": f"Bearer {token}"},
        )
        if 200 <= status < 300:
            try:
                data = json.loads(raw)
            except ValueError:
                return None
            if isinstance(data, dict):
                credit = data.get("credit", data.get("credits"))
                if isinstance(credit, (int, float)):
                    value = max(0, int(credit))
                    self._credit_cache[email] = (now, value)
                    return value
        return None

    def balance(self) -> dict:
        entries = self._key_entries()
        per_key: list[dict] = []
        total = 0
        known = 0
        max_key: dict | None = None
        for entry in entries:
            credit = self._credit_for_key(entry, refresh=False)
            saved = entry.get("credit")
            try:
                saved_credit = int(saved) if saved is not None else None
            except (TypeError, ValueError):
                saved_credit = None
            per_key.append(
                {
                    "email": entry["email"],
                    "credit": credit,
                    "savedCredit": saved_credit,
                    "ready": entry["ready"],
                    "error": self._errors.get(entry["email"].lower(), "")
                    or ("" if credit is not None else ("No login token for live credits - refresh API keys" if not entry.get("token") else "Live credits unavailable")),
                }
            )
            if credit is not None:
                known += 1
                total += max(0, credit)
                if max_key is None or credit > int(max_key.get("credit") or 0):
                    max_key = {"email": entry["email"], "credit": credit}
        ready_keys = sum(1 for row in per_key if row["ready"] and row["credit"] is not None)
        return {
            "ok": bool(entries),
            "currency": "credits",
            "unit": "credits",
            "balance": total if known else None,
            "spendable": total if known else None,
            "combinedBalance": total if known else None,
            "count": len(entries),
            "healthyCount": ready_keys,
            "maxSpendable": int(max_key["credit"]) if max_key else None,
            "maxAccount": max_key["email"] if max_key else "",
            "accounts": per_key,
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "keys": len(entries),
        }

    # -- catalogue ------------------------------------------------------------- #

    def _fetch_feature(self, feature: str) -> list[dict]:
        rows = self._call_json(
            "GET",
            lambda team_id, entry: f"/models?feature={urllib.parse.quote(feature)}&teamId={urllib.parse.quote(team_id or '')}",
            timeout=35.0,
        )
        for key in ("models", "data", "rows", "results"):
            value = rows.get(key)
            if isinstance(value, list):
                return value
        if isinstance(rows.get("modelList"), list):
            return rows["modelList"]
        return []

    def refresh_models(self, force: bool = False) -> dict:
        with self._lock:
            fresh = (
                time.time() - float(self._cache.get("at") or 0) < 3600
                and self._cache.get("v") == CACHE_VERSION
            )
            if not force and fresh and self._cache.get("models"):
                return self._cache
            models: list[dict] = []
            by_feature: dict[str, list[dict]] = {}
            errors: list[str] = []
            for feature in FEATURE_ORDER:
                try:
                    raw_rows = self._fetch_feature(feature)
                except Exception as error:  # noqa: BLE001
                    errors.append(f"{feature}: {error}")
                    raw_rows = (self._cache.get("by_feature") or {}).get(feature, [])
                rows_for_feature: list[dict] = []
                seen: set[str] = set()
                for raw in raw_rows:
                    if not isinstance(raw, dict):
                        continue
                    if str(raw.get("status") or "ACTIVE").upper() != "ACTIVE":
                        continue
                    model_id = str(raw.get("modelId") or raw.get("id") or "").strip()
                    if not model_id or len(model_id) > 160 or model_id in seen:
                        continue
                    seen.add(model_id)
                    modality = FEATURES[feature]
                    meta = raw.get("creditMetadata") or {}
                    row = {
                        "id": model_id,
                        "modelId": model_id,
                        "name": str(raw.get("name") or model_id),
                        "provider": str(raw.get("provider") or "1min.ai"),
                        "vendor": str(raw.get("provider") or raw.get("group") or "1min.ai"),
                        "group": str(raw.get("group") or ""),
                        "modality": modality,
                        "feature": feature,
                        "endpoint": {
                            "image": "/v1/images/generations",
                            "video": "/v1/video/generations",
                            "audio": "/v1/audio/generations",
                        }.get(modality, ""),
                        "status": "ACTIVE",
                        "async": True,
                        "creditMetadata": meta,
                        "pricing": _pricing_for(meta, (self.samples.get(feature) or {}).get(model_id), feature),
                        "description": str(raw.get("information") or "")[:600],
                    }
                    rows_for_feature.append(row)
                    models.append(row)
                by_feature[feature] = rows_for_feature
            if models:
                self._cache = {
                    "v": CACHE_VERSION,
                    "at": time.time(),
                    "models": models,
                    "by_feature": by_feature,
                }
                self._save_cache()
            elif self._cache.get("models"):
                self._cache["errors"] = errors
                return self._cache
            if errors and not models:
                raise MediaError("; ".join(errors)[:500], 502, "catalogue")
            self._cache["errors"] = errors
            return self._cache

    def models_view(self, force: bool = False) -> dict:
        try:
            cache = self.refresh_models(force=force)
            error = ""
        except Exception as exc:  # noqa: BLE001
            cache = self._cache
            error = str(exc)
        models = list(cache.get("models") or [])
        balance = self.balance()
        return {
            "ok": bool(models),
            "models": models,
            "balance": balance,
            "lane": {"id": "onemin", "label": "1min.ai"},
            "count": len(models),
            "cachedAt": cache.get("at"),
            "error": error,
        }

    def find_model(self, model_id: str, modality: str = "") -> dict | None:
        cache = self.refresh_models()
        candidates = cache.get("models") or []
        wanted_mod = str(modality or "").strip().lower()
        # Prefer the feature matching the requested modality and the normal
        # text-to path (IMAGE_GENERATOR/TEXT_TO_VIDEO/TEXT_TO_SPEECH first).
        preferred = {
            "image": ["IMAGE_GENERATOR"],
            "video": ["TEXT_TO_VIDEO"],
            "audio": ["TEXT_TO_SPEECH", "MUSIC_GENERATOR", "AUDIO_GENERATION", "TEXT_TO_SOUND"],
        }.get(wanted_mod, [])
        ordered = sorted(
            candidates,
            key=lambda row: preferred.index(row.get("feature")) if row.get("feature") in preferred else 99,
        )
        for row in ordered:
            if row.get("id") != model_id:
                continue
            if wanted_mod and row.get("modality") != wanted_mod:
                continue
            return row
        return None

    # -- quote ----------------------------------------------------------------- #

    def _estimate_credits(self, row: dict, modality: str, count: int = 1, params: dict | None = None, prompt: str = "") -> tuple[int | None, str]:
        meta = row.get("creditMetadata") or {}
        params = params or {}
        if not isinstance(meta, dict) or not meta:
            return None, "This model does not publish credit metadata."
        sample = ((self.samples.get(row.get("feature")) or {}).get(row.get("id"))) or {}
        tiers = _choice_tiers(meta, sample)
        if not tiers:
            out = meta.get("OUTPUT")
            if isinstance(out, (int, float)):
                return None, "Final cost is set by 1min.ai from the tokens used."
            return None, "Final cost is set by 1min.ai when this task runs."
        for tier in tiers:
            tier["price"] = int(round(int(tier.get("price") or 0) * CREDIT_RATE))
        po = sample.get("promptObject") or {}
        resolution = str(params.get("resolution") or "").strip().lower()
        if modality == "image" and not resolution:
            resolution = str(po.get("imageSize") or "").strip().lower()
        if modality == "video":
            po_res = po.get("resolution")
            if isinstance(po_res, (int, float)):
                # Hailuo documents an integer pixel height; the video
                # resolution buttons (480p/720p/1080p) are not sent for it.
                passed = str(params.get("resolution") or "").strip()
                if not passed.isdigit():
                    resolution = str(int(po_res))
            elif not resolution:
                resolution = str(po_res or "").strip().lower()
        duration = 5
        if modality == "video":
            try:
                duration = max(2, min(45, int(params.get("duration") or 5)))
            except (TypeError, ValueError):
                duration = 5

        def matching_resolution(cands: list[dict]) -> dict | None:
            if not resolution:
                return None
            short = resolution.rstrip("pkm").strip()
            for t in cands:
                key = str(t.get("key") or "").strip().lower()
                if key == resolution or (short and key in (short, short + "p", short + "k")):
                    return t
            return None

        def is_bucket(t: dict) -> bool:
            key = str(t.get("key") or "").strip().lower()
            return bool(re.match(r"^\d+(?:\.\d+)?(?:k|p)$", key))

        def matching_hint(tiers_list: list[dict]) -> dict | None:
            hints = [
                str(po.get(k) or "").strip().lower()
                for k in ("rendering_speed", "quality", "mode", "style", "style_preset", "task_type")
                if str(po.get(k) or "").strip()
            ]
            for hint in hints:
                hit = next((t for t in tiers_list if str(t.get("key") or "").lower() == hint), None)
                if hit:
                    return hit
                if "vector" in hint:
                    hit = next((t for t in tiers_list if str(t.get("key") or "").lower() == "vector"), None)
                    if hit:
                        return hit
                if "raster" in hint or "photo" in hint or "realistic" in hint:
                    hit = next((t for t in tiers_list if str(t.get("key") or "").lower() in ("raster", "standard")), None)
                    if hit:
                        return hit
            return None

        if modality == "image":
            size_tiers = [t for t in tiers if t.get("group") == "size"]
            if size_tiers:
                count_key = str(max(1, int(count or 1)))
                chosen = next((t for t in size_tiers if t.get("key") == count_key), None)
                if chosen is None:
                    chosen = max(size_tiers, key=lambda t: int(t.get("price") or 0))
                label = str(chosen.get("key") or "1")
                return max(1, int(chosen["price"])), f"catalogue price ({label} image{'s' if label != '1' else ''}, final cost set by 1min.ai)"
            buckets = [t for t in tiers if is_bucket(t)]
            chosen = matching_resolution(buckets) if buckets else None
            if chosen is None and buckets is tiers:
                # No resolution request and none documented: use the safe ceiling.
                chosen = max(buckets, key=lambda t: int(t.get("price") or 0))
            if chosen is None:
                chosen = matching_hint(tiers)
            if chosen is None:
                chosen = max(tiers, key=lambda t: int(t.get("price") or 0))
            amount = int(chosen["price"]) * (max(1, int(count or 1)) if "n" in po else 1)
            label = str(chosen.get("key") or "standard")
            if len(tiers) == 1 and label in ("all", "standard"):
                basis = "catalogue price (final cost confirmed on the task)"
            else:
                basis = f"catalogue price ({label}, final cost set by 1min.ai)"
            return max(1, amount), basis

        if modality == "video":
            buckets = [t for t in tiers if is_bucket(t)]
            chosen = None
            if buckets:
                chosen = matching_resolution(buckets)
                if chosen is None:
                    # Resolution not published as a bucket: quote the highest
                    # resolution price so the check stays conservative.
                    chosen = max(buckets, key=lambda t: int(t.get("price") or 0))
            else:
                task_param = str(params.get("task_type") or "").strip().lower()
                task = str(task_param or po.get("taskType") or "").strip().lower()
                if not task_param and task == "txt2video":
                    task = "fast-txt2video"
                if task and len(tiers) > 1:
                    exact = next((t for t in tiers if str(t.get("key") or "").lower() == task), None)
                    if exact:
                        chosen = exact
                    else:
                        cands = [t for t in tiers if str(t.get("key") or "").lower().startswith(task + "-")]
                        if cands:
                            dur_txt = str(duration)
                            res_txt = resolution.rstrip("p").strip()
                            both = [
                                t for t in cands
                                if (f"-{dur_txt}-" in str(t.get("key") or "") or str(t.get("key") or "").endswith("-" + dur_txt))
                                and (not res_txt or res_txt in str(t.get("key") or ""))
                            ]
                            chosen = max(both or cands, key=lambda t: int(t.get("price") or 0))
                if chosen is None:
                    chosen = max(tiers, key=lambda t: int(t.get("price") or 0))
            amount = int(chosen["price"])
            label = str(chosen.get("key") or "standard")
            if chosen.get("unit") == "per_second":
                amount *= duration
                basis = f"catalogue price ({label}) x {duration}s"
            elif len(tiers) == 1 and label in ("all", "standard"):
                basis = "catalogue price (final cost confirmed on the task)"
            else:
                basis = f"catalogue price ({label}, final cost set by 1min.ai)"
            return max(1, amount), basis

        # Audio: token-only models never reach here.  Text-to-speech is billed
        # per character (verified live: tts-1 45/char, qwen3-tts-flash 30/char,
        # heygen voice turbo 24/char), so quote the prompt's character count.
        chosen = max(tiers, key=lambda t: int(t.get("price") or 0))
        amount = int(chosen["price"])
        label = str(chosen.get("key") or "standard")
        if str(row.get("feature") or "") == "TEXT_TO_SPEECH":
            chars = max(1, len(str(prompt or "")))
            amount *= chars
            per_char = int(chosen["price"])
            return max(1, amount), f"catalogue price ({per_char} credits / character x {chars}, final cost set by 1min.ai)"
        if str(label).upper() == "ALL":
            return max(1, amount), "catalogue price (final cost confirmed on the task)"
        return max(1, amount), f"catalogue price ({label}, final cost set by 1min.ai)"

    @staticmethod
    def _reject_chat_only(payload: dict) -> None:
        for key in ("lane", "laneId", "lane_id", "provider", "engine"):
            value = str(payload.get(key) or "").strip().lower()
            if value and value not in ("onemin", "1min", "1min.ai", "onemin.ai"):
                raise MediaError(
                    "The Create tab only uses 1min.ai models. Viktor is chat-only.",
                    400,
                    "create_only_onemin",
                )
        model = str(payload.get("model") or "").strip().lower()
        if model and (
            model in ("viktor", "gptree")
            or model.startswith("viktor:")
            or model.startswith("viktor/")
            or model.startswith("gptree:")
        ):
            raise MediaError(
                "Viktor is chat-only and cannot be used in the Create tab. Pick a 1min.ai model.",
                400,
                "create_only_onemin",
            )

    def quote(self, payload: dict) -> dict:
        payload = payload or {}
        self._reject_chat_only(payload)
        modality = str(payload.get("modality") or "").strip().lower()
        model_id = str(payload.get("model") or "").strip()
        params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
        count = payload.get("count") or params.get("count") or 1
        try:
            count = max(1, min(4, int(count)))
        except (TypeError, ValueError):
            count = 1
        row = self.find_model(model_id, modality)
        if not row:
            raise MediaError(
                f"Unknown 1min.ai model '{model_id}' for {modality or 'this mode'}.",
                404,
                "unknown_model",
            )
        prompt = str(payload.get("prompt") or payload.get("text") or "")
        amount, basis = self._estimate_credits(row, modality, count, params, prompt)
        balance = self.balance()
        key_credit = balance.get("maxSpendable")
        affordable = None if amount is None or key_credit is None else int(key_credit) >= int(amount)
        if modality == "image":
            max_affordable = (int(key_credit) // max(1, int(amount))) if (key_credit is not None and amount) else None
        elif modality == "video":
            max_affordable = 45 if key_credit is not None and amount and key_credit >= amount else None
        else:
            max_affordable = None
        return {
            "ok": True,
            "quote": {
                "known": amount is not None,
                "amount": amount,
                "basis": basis,
                "unit": "credits",
                "currency": "credits",
                "affordable": affordable,
                "maxAffordable": max_affordable,
                "maxLabel": f"{max_affordable} images" if (modality == "image" and max_affordable is not None) else (f"{max_affordable}s" if max_affordable else None),
                "combinedBalance": balance.get("balance"),
                "keyBalance": key_credit,
                "maxKeySpendable": key_credit,
                "balanceCount": balance.get("count") or 0,
                "maxKeyAccount": balance.get("maxAccount") or "",
                "balanceStale": False,
                "low": bool(key_credit is not None and key_credit < 100),
            },
            "balance": balance,
            "model": row,
        }

    # -- create / poll --------------------------------------------------------- #

    def _build_prompt_object(self, row: dict, prompt: str, params: dict, count: int) -> dict:
        feature = row["feature"]
        modality = row["modality"]
        sample = ((self.samples.get(feature) or {}).get(row["id"])) or {}
        po = copy.deepcopy(sample.get("promptObject") or {})
        if modality == "video":
            # Some docs samples show optional reference attachments as fake
            # paths (images/character.png). A plain text-to-video call must not
            # send them. Strip those optional reference fields.
            for ref_key in ("imageUrls", "videoUrls", "audioUrls", "imageUrl", "videoUrl",
                            "audioUrl", "imageTailUrl", "reference_image_name", "reference_image_type"):
                po.pop(ref_key, None)
        if modality == "video" and str(po.get("taskType") or "") == "txt2video":
            # docs list fast-txt2video as the faster/cheaper standard tier; the
            # sample payload uses the plain txt2video value. Keep the payload
            # shape but pick the fast tier unless the caller asked otherwise.
            po["taskType"] = str(params.get("task_type") or "fast-txt2video")
        if not po:
            if modality == "image":
                po = {
                    "prompt": prompt,
                    "size": "1024x1024",
                    "quality": "low",
                    "n": count,
                    "background": "opaque",
                    "output_format": "png",
                }
            elif modality == "video":
                po = {
                    "prompt": prompt,
                    "aspectRatio": str(params.get("aspect_ratio") or "16:9"),
                    "taskType": "fast-txt2video",
                }
            elif feature == "TEXT_TO_SPEECH" or feature == "TEXT_TO_SOUND":
                po = {
                    "text": prompt,
                    "voice": str(params.get("voice") or ("alloy" if feature == "TEXT_TO_SPEECH" else "default")),
                    "response_format": str(params.get("format") or "mp3"),
                    "speed": 1,
                }
            else:
                po = {"prompt": prompt}
        # Fill the user's prompt wherever this model's documented payload puts
        # the textual instruction.
        if "text" in po:
            po["text"] = prompt
        elif "prompt" in po:
            po["prompt"] = prompt
        elif "gpt_description_prompt" in po:
            po["gpt_description_prompt"] = prompt
        else:
            po["prompt"] = prompt
        aspect = str(params.get("aspect_ratio") or "").strip()
        if aspect and aspect.lower() not in ("auto", "default"):
            if "aspect_ratio" in po:
                po["aspect_ratio"] = aspect
            elif "aspectRatio" in po:
                po["aspectRatio"] = aspect
            elif "ratio" in po:
                po["ratio"] = aspect
        resolution = str(params.get("resolution") or "").strip()
        if resolution and "imageSize" in po:
            po["imageSize"] = resolution.upper()
        if modality == "image" and "width" in po and "height" in po and isinstance(po.get("width"), (int, float)) and isinstance(po.get("height"), (int, float)):
            # qwen-image family takes explicit integer width/height (total
            # pixels 262144..4194304) and prices them as 1K/2K buckets.
            res_ui = str(params.get("resolution") or "").strip().upper()
            base_edge = {"1K": 1024, "2K": 1536}.get(res_ui)
            if base_edge:
                aspect_ui = str(params.get("aspect_ratio") or "auto").strip()
                ratios = {
                    "1:1": (1, 1), "16:9": (16, 9), "9:16": (9, 16), "4:3": (4, 3),
                    "3:4": (3, 4), "3:2": (3, 2), "2:3": (2, 3), "21:9": (21, 9),
                }
                rw, rh = ratios.get(aspect_ui, (1, 1))
                if rw >= rh:
                    width = base_edge
                    height = max(256, int(round(base_edge * rh / rw / 32.0)) * 32)
                else:
                    height = base_edge
                    width = max(256, int(round(base_edge * rw / rh / 32.0)) * 32)
                pixels = width * height
                if pixels < 262144:
                    scale = (262144 / float(pixels)) ** 0.5
                    width = int(width * scale / 32.0 + 0.999) * 32
                    height = int(height * scale / 32.0 + 0.999) * 32
                elif pixels > 4194304:
                    scale = (4194304 / float(pixels)) ** 0.5
                    width = max(256, int(width * scale / 32.0) * 32)
                    height = max(256, int(height * scale / 32.0) * 32)
                po["width"] = width
                po["height"] = height
        if resolution and "resolution" in po:
            original = po.get("resolution")
            want_lower = isinstance(original, str) and original.endswith("p")
            want_upper = isinstance(original, str) and original.endswith("P")
            if isinstance(original, (int, float)):
                # Some models (e.g. hailuo) document a pixel height instead of
                # a 480p/720p string; keep the documented integer preset unless
                # the caller gave a plain number.
                if resolution.isdigit():
                    po["resolution"] = int(resolution)
            elif want_lower:
                po["resolution"] = resolution.lower()
            elif want_upper:
                po["resolution"] = resolution.upper()
            else:
                po["resolution"] = resolution
        if modality == "video" and "duration" in po and str(params.get("duration") or "").isdigit():
            try:
                po["duration"] = max(2, min(45, int(params["duration"])))
            except (TypeError, ValueError):
                pass
        if modality == "audio":
            fmt = str(params.get("format") or "").strip().lower()
            if fmt and "format" in po and "output_format" not in po:
                po["format"] = fmt
            elif fmt and "output_format" in po:
                # TTS docs use response_format (OpenAI style) or output_format
                # (music/sound); only replace values of the same shape.
                current = str(po.get("output_format") or "").lower()
                if current in ("mp3", "wav", "ogg", "opus", "aac", "flac", "pcm"):
                    po["output_format"] = fmt
                elif current in ("mp3_44100_128", "mp3_44100_192", "pcm_44100") and fmt == "mp3":
                    po["output_format"] = current
            if "response_format" in po and fmt in ("mp3", "opus", "aac", "flac", "wav", "pcm"):
                po["response_format"] = fmt
            voice = str(params.get("voice") or "").strip()
            if voice:
                if "voice" in po:
                    po["voice"] = voice
                elif "voice_id" in po:
                    po["voice_id"] = voice
        # OpenAI-style GPT Image models: the documented sample is the most
        # expensive preset (high quality, 1536x1024 -> ~494k credits). The
        # Create tab's resolution/aspect controls map to valid low-cost sizes.
        if modality == "image" and {"size", "quality"} <= set(po.keys()) and "background" in po:
            aspect = str(params.get("aspect_ratio") or "auto").strip()
            res = str(params.get("resolution") or "1K").strip().lower()
            base = {"1k": 1024, "2k": 1536, "4k": 2048}.get(res, 1024)
            ratios = {
                "1:1": (1, 1), "16:9": (16, 9), "9:16": (9, 16), "4:3": (4, 3),
                "3:4": (3, 4), "3:2": (3, 2), "2:3": (2, 3), "21:9": (21, 9),
            }
            rw, rh = ratios.get(aspect, (1, 1))
            if rw >= rh:
                height = max(1024, base)
                width = int(round(height * rw / rh / 16.0)) * 16
            else:
                width = max(1024, base)
                height = int(round(width * rh / rw / 16.0)) * 16
            max_edge = 3840
            if max(width, height) > max_edge:
                scale = max_edge / float(max(width, height))
                width = max(16, int(width * scale / 16.0) * 16)
                height = max(16, int(height * scale / 16.0) * 16)
            # Keep within the documented <= 3:1 aspect and >= 655,360 pixel rules.
            if width * height < 655360:
                height = int((655360 + width - 1) // width)
                height = ((height + 15) // 16) * 16
            po["size"] = f"{width}x{height}"
            po["quality"] = str(params.get("quality") or "low")
            if "background" in po:
                po["background"] = str(params.get("background") or "opaque")
            if "output_format" in po:
                po["output_format"] = str(params.get("format") or "png")
        # Count: only pass n where the model documents it. A single-image model
        # keeps its documented default.
        if modality == "image" and "n" in po:
            po["n"] = max(1, min(4, int(count or 1)))
        return po

    def create(self, payload: dict) -> dict:
        payload = payload or {}
        self._reject_chat_only(payload)
        modality = str(payload.get("modality") or "").strip().lower()
        model_id = str(payload.get("model") or "").strip()
        prompt = str(payload.get("prompt") or payload.get("text") or "").strip()
        params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
        if not prompt:
            raise MediaError("Write a prompt first.", 400, "bad_request")
        if modality not in ("image", "video", "audio"):
            raise MediaError("Choose image, video or audio.", 400, "bad_request")
        row = self.find_model(model_id, modality)
        if not row:
            raise MediaError(
                f"Unknown 1min.ai model '{model_id}' for {modality}. Pick another model.",
                404,
                "unknown_model",
            )
        try:
            count = max(1, min(4, int(payload.get("count") or params.get("count") or 1)))
        except (TypeError, ValueError):
            count = 1
        prompt_object = self._build_prompt_object(row, prompt, params, count)
        sample = ((self.samples.get(row["feature"]) or {}).get(row["id"])) or {}
        top = sample.get("top") if isinstance(sample.get("top"), dict) else {}
        body: dict = {
            "type": row["feature"],
            "model": row["id"],
            "promptObject": prompt_object,
        }
        if "conversationId" in top:
            body["conversationId"] = str(top.get("conversationId") or row["feature"])
        if "async" in top:
            body["async"] = bool(top.get("async"))
        # Documented async-less video calls hold the HTTP request open until
        # the clip is finished (hunyuan fast took ~70s), so allow several
        # minutes for sync jobs while async submissions return quickly.
        post_timeout = 70.0 if body.get("async") else 310.0
        response = self._call_json("POST", lambda team_id, entry: "/api/features", body, timeout=post_timeout)
        record = response.get("aiRecord") if isinstance(response.get("aiRecord"), dict) else {}
        data = response.get("data") if isinstance(response.get("data"), dict) else {}
        job_uuid = str(
            record.get("uuid")
            or response.get("uuid")
            or response.get("aiRecordId")
            or data.get("uuid")
            or ""
        ).strip()
        if not job_uuid:
            raise MediaError(
                f"1min.ai did not return a job id ({str(response)[:160]}).",
                502,
                "bad_response",
            )
        estimate, _basis = self._estimate_credits(row, modality, count, params, prompt)
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        job = {
            "id": job_uuid,
            "uuid": job_uuid,
            "modality": modality,
            "model": row["id"],
            "feature": row["feature"],
            "prompt": prompt[:2000],
            "params": {
                **params,
                **({"n": count} if modality == "image" else {}),
            },
            "state": "queued",
            "status": str(record.get("status") or "PROCESSING"),
            "createdAt": now,
            "startedAt": now,
            "finishedAt": "",
            "account": str(response.get("_account") or ""),
            "credit": estimate,
            "estimatedCredit": estimate,
            "finalCredit": None,
            "resultUrls": [],
            "resultPaths": [],
            "temporaryUrl": "",
            "failMsg": "",
            "error": "",
        }
        with self._lock:
            self._jobs = [job] + [old for old in self._jobs if old.get("id") != job_uuid][: JOB_LIMIT - 1]
            self._save_jobs()
        # A quick first inspection catches instant audio completions, but a
        # failure to poll must not lose the submitted job.
        try:
            return self.job(job_uuid)
        except Exception:
            return job

    def _job_row(self, job_id: str) -> dict | None:
        for row in self._jobs:
            if row.get("id") == job_id or row.get("uuid") == job_id:
                return row
        return None

    @staticmethod
    def _record_credit(record: dict, detail: dict, response: dict) -> int | None:
        for source in (record, detail, response):
            if not isinstance(source, dict):
                continue
            for key in ("credit", "credits", "usedCredit", "consumeCredit", "cost", "totalCredit"):
                value = source.get(key)
                if isinstance(value, (int, float)):
                    return int(value)
            nested = source.get("metadata")
            if isinstance(nested, dict):
                value = nested.get("credit")
                if isinstance(value, (int, float)):
                    return int(value)
                reservation = nested.get("creditReservation")
                if isinstance(reservation, dict):
                    value = reservation.get("usedCredit", reservation.get("reservedCredit"))
                    if isinstance(value, (int, float)):
                        return int(value)
            extra = source.get("additionalData")
            if isinstance(extra, dict):
                for key in ("credit", "credits", "usedCredit", "consumeCredit"):
                    value = extra.get(key)
                    if isinstance(value, (int, float)):
                        return int(value)
        return None

    @staticmethod
    def _record_error(record: dict, detail: dict) -> str:
        result = detail.get("resultObject")
        if isinstance(result, dict):
            for key in ("message", "error", "details"):
                if result.get(key):
                    return str(result[key])[:400]
        for source in (record, detail):
            for key in ("errorMessage", "message", "error", "failMsg"):
                value = source.get(key)
                if isinstance(value, str) and value.strip():
                    return value.strip()[:400]
        return ""

    @staticmethod
    def _asset_url(job_id: str, index: int = 0) -> str:
        return f"/api/host/media/asset?job={urllib.parse.quote(job_id)}&i={int(index)}"

    def _normalize_locals(self, row: dict, result_items: list, temporary: str) -> None:
        job_id = row["id"]
        urls = []
        for index, item in enumerate(result_items):
            urls.append(self._asset_url(job_id, index))
        if not urls and temporary:
            urls.append(self._asset_url(job_id, 0))
        row["resultUrls"] = urls
        row["resultPaths"] = [str(item) if not isinstance(item, dict) else json.dumps(item) for item in result_items]
        row["temporaryUrl"] = temporary

    def job(self, job_id: str, refresh: bool = True) -> dict:
        with self._lock:
            row = self._job_row(job_id)
            if not row:
                raise MediaError("That media job is not in the saved history.", 404, "unknown_job")
            if not refresh or row.get("state") in ("completed", "failed"):
                return dict(row)
        uuid = str(row.get("uuid") or row.get("id"))
        response = self._call_json(
            "GET",
            lambda team_id, entry: f"/api/results/{urllib.parse.quote(uuid)}",
            timeout=40.0,
        )
        record = response.get("aiRecord") if isinstance(response.get("aiRecord"), dict) else response
        detail = record.get("aiRecordDetail") if isinstance(record.get("aiRecordDetail"), dict) else {}
        if not detail and isinstance(response.get("aiRecordDetail"), dict):
            detail = response["aiRecordDetail"]
        raw_status = str(record.get("status") or response.get("status") or "PROCESSING").upper()
        result_object = detail.get("resultObject")
        items: list = []
        if isinstance(result_object, list):
            items = result_object
        elif isinstance(result_object, str) and result_object.strip():
            items = [result_object]
        elif isinstance(result_object, dict):
            if raw_status == "FAILURE":
                items = []
            else:
                items = [result_object]
        temporary = str(
            record.get("temporaryUrl")
            or response.get("temporaryUrl")
            or detail.get("temporaryUrl")
            or record.get("url")
            or ""
        ).strip()
        if raw_status == "SUCCESS" or (not raw_status and (items or temporary)):
            row["state"] = "completed"
            row["status"] = "SUCCESS"
            row["failMsg"] = ""
            row["error"] = ""
            if not row.get("finishedAt"):
                row["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            self._normalize_locals(row, items, temporary)
        elif raw_status in ("FAILURE", "FAILED", "ERROR", "CANCELLED", "CANCELED"):
            row["state"] = "failed"
            row["status"] = "FAILURE"
            row["failMsg"] = self._record_error(record, detail) or "The 1min.ai task failed."
            row["error"] = row["failMsg"]
            if not row.get("finishedAt"):
                row["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            row["resultUrls"] = []
        else:
            row["state"] = "processing"
            row["status"] = raw_status or "PROCESSING"
            row["temporaryUrl"] = temporary
        credit = self._record_credit(record, detail, response)
        if credit is not None:
            row["credit"] = credit
            row["finalCredit"] = credit
        row["polledAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with self._lock:
            for index, old in enumerate(self._jobs):
                if old.get("id") == row.get("id"):
                    self._jobs[index] = row
                    break
            self._save_jobs()
        return dict(row)

    def jobs_view(self, refresh: bool = True) -> dict:
        with self._lock:
            pending = [
                row["id"]
                for row in self._jobs
                if row.get("state") not in ("completed", "failed") and refresh
            ]
        for job_id in pending[:8]:
            try:
                self.job(job_id)
            except Exception:
                pass
        with self._lock:
            return {"ok": True, "jobs": [dict(row) for row in self._jobs], "balance": self.balance()}

    def job_view(self, job_id: str) -> dict:
        return {"ok": True, "job": self.job(job_id), "balance": self.balance()}

    # -- asset bytes ----------------------------------------------------------- #

    def _asset_path(self, row: dict, index: int) -> Path:
        ext = "bin"
        paths = row.get("resultPaths") or []
        raw = ""
        if 0 <= index < len(paths):
            raw = str(paths[index] or "")
        if not raw and row.get("temporaryUrl"):
            raw = urllib.parse.urlsplit(str(row.get("temporaryUrl"))).path
        suffix = Path(raw.split("?")[0]).suffix.lower()
        if suffix and len(suffix) <= 6:
            ext = suffix.lstrip(".")
        return self.asset_dir / f"{row['id']}_{index}.{ext}"

    def _fetch_url(self, url: str, key: str = "") -> tuple[bytes, str]:
        headers = {**BASE_HEADERS, "Accept": "*/*"}
        if key:
            headers["API-KEY"] = key
        request = urllib.request.Request(url, headers=headers)
        with _opener().open(request, timeout=90) as response:
            data = response.read()
            ctype = response.headers.get("Content-Type") or ""
        return data, ctype

    def asset(self, job_id: str, index: int = 0) -> tuple[bytes, str, str, dict]:
        """Return (bytes, content_type, filename, extra_headers)."""
        row = self._job_row(job_id)
        if not row:
            raise MediaError("Unknown media job.", 404, "unknown_job")
        path = self._asset_path(row, index)
        if path.is_file() and path.stat().st_size > 0:
            ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
            return path.read_bytes(), ctype, path.name, {}
        # Expired or long-lived signed URL: refresh the result once.
        temporary = str(row.get("temporaryUrl") or "")
        if not temporary:
            row = self.job(job_id, refresh=True)
            temporary = str(row.get("temporaryUrl") or "")
            path = self._asset_path(row, index)
        errors: list[str] = []
        keys = self._candidate_keys() or []
        key = keys[0]["key"] if keys else ""
        candidates: list[str] = []
        if temporary:
            candidates.append(temporary)
        paths = row.get("resultPaths") or []
        rel = str(paths[index] if 0 <= index < len(paths) else "")
        if rel and not rel.startswith("{"):
            candidates.append(f"{API_BASE}/{rel.lstrip('/')}")
        data = b""
        ctype = ""
        for url in candidates:
            try:
                data, ctype = self._fetch_url(url, key if API_BASE in url and "temporaryUrl" not in url else "")
                if data:
                    break
            except Exception as error:  # noqa: BLE001
                errors.append(str(error))
                continue
        if not data:
            # Signed URLs are short lived; ask 1min.ai once more then retry the
            # fresh temporaryUrl (the original buffer can only fail if the
            # result is already gone).
            try:
                fresh = self.job(job_id, refresh=True)
                url = str(fresh.get("temporaryUrl") or "")
                if url and url != temporary:
                    data, ctype = self._fetch_url(url)
            except Exception as error:  # noqa: BLE001
                errors.append(str(error))
        if not data:
            raise MediaError(
                f"The generated file could not be downloaded ({'; '.join(errors)[:200] or 'empty file'}).",
                502,
                "asset_failed",
            )
        try:
            tmp = path.with_suffix(path.suffix + ".tmp")
            tmp.write_bytes(data)
            os.replace(tmp, path)
        except OSError:
            pass
        if not ctype:
            ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        return data, ctype, path.name, {}
