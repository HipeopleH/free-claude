"""Loopback HTTP API for MailFarm.

Speaks the same registry and inboxes.com reader as the desktop app, bound to
127.0.0.1 only by default:

    GET    /api/v1/health
    GET    /api/v1/domains
    GET    /api/v1/addresses
    POST   /api/v1/addresses                    {"address": "x@shop.cc.cd"} or {"domain": "shop"}
    GET    /api/v1/addresses/<address>/messages
    DELETE /api/v1/addresses/<address>/messages   (clear all)
    GET    /api/v1/addresses/<address>/messages/<uid>
    DELETE /api/v1/addresses/<address>/messages/<uid>
    GET    /api/v1/addresses/<address>/code?wait=30
    GET    /api/v1/ddnss?check=1                  ddnss account state / validity (the bundled provider)
    POST   /api/v1/ddnss/ensure                   create or refresh the ddnss account (job)
    POST   /api/v1/ddnss/cancel                   stop the running job
    GET    /api/v1/dynv6?check=1                  legacy dynv6 key state / validity
    POST   /api/v1/dynv6/ensure                   create or refresh the legacy dynv6 API key (job)
    POST   /api/v1/dynv6/cancel                   stop the running job
    POST   /api/v1/settings                       save {"voidcaptcha_key": "..."}
    POST   /api/v1/domains                        {"domain": "shop"} -> create under settings.base_suffix;
                                                  {"root": "random"} / {"provider": "ddnss"} picks a random ddnss
                                                  root and 10-char label; {"roots": [...], "excludeRoots": [...]}
                                                  narrows the random pick; same shape resumes pending/errored
    POST   /api/v1/domains/verify                 {"domain": "shop"} -> re-check DNS / retry the existing zone (job)
    GET    /api/v1/jobs/current                   current / most recent job
    GET    /api/v1/jobs/<id>                      one job
    POST   /api/v1/jobs/cancel                    stop the running job

Query aliases `email` / `mailbox` and header ``X-MailFarm-Address`` work
wherever an address is expected. Forward Email's own notices are removed on
read and never listed. No third-party dependency; standard library only.
"""

from __future__ import annotations

import json
import os
import secrets
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from . import desktop_core as core

API_HOST = "127.0.0.1"
API_PORT = 8765
MAX_REQUEST_BYTES = 64 * 1024
MAX_WAIT_S = 120.0
WAIT_POLL_S = 2.0
API_VERSION = "1"


class _HTTPError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def _public_summary(row: dict) -> dict:
    return {
        "uid": str(row.get("uid") or ""),
        "from": str(row.get("from") or ""),
        "to": str(row.get("to") or ""),
        "subject": str(row.get("subject") or ""),
        "date": str(row.get("date") or ""),
        "preview": str(row.get("preview") or ""),
        "code": row.get("code") or None,
        "attachments": row.get("attachments") or [],
    }


class MailFarmAPI:
    """Thread-safe request router; no Tk access, callable from tests directly."""

    def __init__(self, state_dir, settings=None) -> None:
        self.state_dir = state_dir
        self.settings = settings
        self._jobs_lock = threading.RLock()
        self._job: dict | None = None
        self._job_stop: threading.Event | None = None
        self._jobs: dict[str, dict] = {}

    # ------------------------------------------------------------------ #
    # background jobs: ddnss/legacy dynv6 account setup and domain provisioning
    # ------------------------------------------------------------------ #

    @staticmethod
    def _public_job(job: dict | None) -> dict | None:
        if not job:
            return None
        return {
            "id": job.get("id") or "",
            "kind": job.get("kind") or "",
            "label": job.get("label") or "",
            "status": job.get("status") or "",
            "createdAt": job.get("createdAt") or "",
            "startedAt": job.get("startedAt") or "",
            "finishedAt": job.get("finishedAt") or "",
            "progress": job.get("progress") or "",
            "log": list(job.get("log") or []),
            "message": job.get("message") or "",
            "error": job.get("error") or "",
            "result": job.get("result") or {},
            "cancelRequested": bool(job.get("cancelRequested")),
        }

    def _job_view(self) -> dict:
        with self._jobs_lock:
            return {"ok": True, "job": self._public_job(self._job)}

    def _job_by_id(self, job_id: str) -> dict:
        with self._jobs_lock:
            job = self._jobs.get(str(job_id or ""))
            if job is None:
                raise _HTTPError(404, "no such job")
            return {"ok": True, "job": self._public_job(job)}

    def _start_job(self, kind: str, label: str, worker, result_extra=None) -> tuple[int, dict]:
        settings = self._settings()
        with self._jobs_lock:
            if self._job is not None and self._job.get("status") in ("queued", "running"):
                raise _HTTPError(409, f"{self._job.get('label') or 'Another job'} is already running")
            job_id = f"job-{int(time.time() * 1000)}-{len(self._jobs) + 1}"
            stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            job = {
                "id": job_id, "kind": kind, "label": label, "status": "running",
                "createdAt": stamp, "startedAt": stamp, "finishedAt": "",
                "progress": "Starting...", "log": [], "message": "",
                "error": "", "result": {}, "cancelRequested": False,
            }
            self._jobs[job_id] = job
            if len(self._jobs) > 20:
                for old_id in list(self._jobs)[:-20]:
                    if old_id != job_id and self._jobs[old_id].get("status") not in ("queued", "running"):
                        self._jobs.pop(old_id, None)
            self._job = job
            stop = threading.Event()
            self._job_stop = stop

        def note(message: str) -> None:
            text = " ".join(str(message or "").split())
            if not text:
                return
            with self._jobs_lock:
                job["progress"] = text[:300]
                job["log"].append(text[:500])
                if len(job["log"]) > 200:
                    del job["log"][:-200]

        def run() -> None:
            status, result, error, message = "done", {}, "", ""
            try:
                result = worker(settings, stop, note) or {}
            except core.Stopped:
                status, message = "cancelled", "Stopped."
            except Exception as exc:  # noqa: BLE001 - job records the message for the UI
                status, error = "failed", str(exc) or exc.__class__.__name__
                message = error
            with self._jobs_lock:
                job["status"] = status
                job["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                job["result"] = result if isinstance(result, dict) else {}
                job["error"] = error
                job["message"] = message
                if status == "done" and result_extra:
                    extra = result_extra(job["result"])
                    job["result"].update(extra)

        thread = threading.Thread(target=run, name=f"mailfarm-{kind}", daemon=True)
        thread.start()
        return 202, {"ok": True, "job": self._public_job(job)}

    def _cancel_job(self) -> tuple[int, dict]:
        with self._jobs_lock:
            job = self._job
            if job is None or job.get("status") not in ("queued", "running"):
                return 200, {"ok": True, "job": self._public_job(job),
                             "message": "No job is running."}
            job["cancelRequested"] = True
            if self._job_stop is not None:
                self._job_stop.set()
            return 200, {"ok": True, "job": self._public_job(job),
                         "message": "Stopping the job..."}

    def _dynv6_status(self, check: bool = False) -> dict:
        """Legacy dynv6 account/key state (used by existing *.dynv6.net zones)."""
        settings = self._settings()
        state_dir = Path(self.state_dir)
        token = core.dynv6_token(state_dir)
        try:
            account = core._read_json(state_dir / "dynv6_account.json")
        except Exception:  # noqa: BLE001 - a corrupt account file just reads as absent
            account = {}
        out: dict[str, Any] = {
            "ok": True,
            "provider": "dynv6",
            "hasToken": bool(token),
            "hasAccount": bool(str(account.get("email") or "").strip()),
            "email": str(account.get("email") or "").strip(),
            "pending": bool(account.get("pending")),
            "hasVoidcaptcha": bool(settings.voidcaptcha_key),
            "tokenValid": None,
            "error": "",
        }
        if check and token:
            try:
                # Keep this check short: callers have their own request
                # timeout, and a slow dynv6 lookup must not make the key look
                # missing or invalid.
                check_timeout = max(5.0, min(float(settings.request_timeout_s), 12.0))
                zones = core.Dynv6API(token, check_timeout).list_zones()
                out["tokenValid"] = True
                out["zones"] = len(zones)
            except core.ApiError as error:
                if error.status in (401, 403):
                    out["tokenValid"] = False
                    out["error"] = f"dynv6 rejected the key: {error}"
                else:
                    out["error"] = f"Could not check dynv6: {error}"
            except Exception as error:  # noqa: BLE001 - offline is reported, not raised
                out["error"] = f"Could not check dynv6: {error}"
        elif check:
            out["tokenValid"] = False
        return out

    def _dnshe_status(self, check: bool = False) -> dict:
        """DNSHE account state: the default provider for new ``*.cc.cd`` zones."""
        settings = self._settings()
        state_dir = Path(self.state_dir)
        try:
            return core.dnshe_status(state_dir, settings, check=check)
        except Exception as error:  # noqa: BLE001 - offline is reported, not raised
            return {
                "ok": True, "provider": "dnshe",
                "defaultSuffix": core.DNSHE_ZONE_SUFFIX,
                "roots": list(core.DNSHE_ROOT_SUFFIXES),
                "hasKey": False, "hasAccount": False, "email": "",
                "tokenValid": False, "domainsUsed": None, "domainsTotal": None,
                "domainsAvailable": None, "zones": [],
                "error": f"Could not check DNSHE: {error}",
            }

    def _ensure_dnshe_job(self) -> tuple[int, dict]:
        def worker(settings, stop, note):
            account = core.ensure_dnshe_account(
                self.state_dir, settings, progress=note, stop=stop)
            return {"hasKey": bool(account.get("api_key") and account.get("api_secret")),
                    "tokenValid": True, "provider": "dnshe"}

        def extra(result: dict) -> dict:
            status = self._dnshe_status(check=False)
            return {k: status.get(k) for k in
                    ("email", "hasAccount", "provider", "defaultSuffix")}

        return self._start_job("dnshe", "Create / refresh DNSHE account",
                               worker, result_extra=extra)

    def _ddnss_status(self, check: bool = False) -> dict:
        """ddnss account state: the alternate provider for new ``*.ddnss.*`` zones."""
        settings = self._settings()
        state_dir = Path(self.state_dir)
        try:
            out: dict[str, Any] = core.ddnss_status(
                state_dir, settings, check=check)
        except Exception as error:  # noqa: BLE001 - offline is reported, not raised
            out = {
                "ok": True, "provider": "ddnss",
                "defaultSuffix": core.DDNSS_ZONE_SUFFIX,
                "hasToken": False, "hasAccount": False, "email": "",
                "pending": False,
                "hasVoidcaptcha": bool(settings.voidcaptcha_key),
                "tokenValid": False,
                "error": f"Could not check ddnss: {error}",
            }
        out["provider"] = "ddnss"
        out["defaultSuffix"] = core.DDNSS_ZONE_SUFFIX
        out["suffixes"] = list(core.DDNSS_ZONE_SUFFIXES)
        out["hasVoidcaptcha"] = bool(settings.voidcaptcha_key)
        out["legacyDynv6"] = bool(core.dynv6_token(state_dir))
        return out

    def _ensure_dynv6_job(self) -> tuple[int, dict]:
        def worker(settings, stop, note):
            token = core.ensure_dynv6_token(self.state_dir, settings,
                                            progress=note, stop=stop)
            return {"hasToken": bool(token), "tokenValid": True}

        def extra(result: dict) -> dict:
            status = self._dynv6_status(check=False)
            return {k: status.get(k) for k in ("email", "hasAccount", "hasVoidcaptcha")}

        return self._start_job("dynv6", "Create / refresh dynv6 key", worker,
                               result_extra=extra)

    def _ensure_ddnss_job(self) -> tuple[int, dict]:
        def worker(settings, stop, note):
            account = core.ensure_ddnss_account(
                self.state_dir, settings, progress=note, stop=stop)
            return {"hasToken": bool(account.get("token")),
                    "tokenValid": True, "provider": "ddnss"}

        def extra(result: dict) -> dict:
            status = self._ddnss_status(check=False)
            return {k: status.get(k) for k in
                    ("email", "hasAccount", "hasVoidcaptcha", "provider",
                     "defaultSuffix")}

        return self._start_job("ddnss", "Create / refresh ddnss account",
                               worker, result_extra=extra)

    def _save_settings(self, body: dict) -> tuple[int, dict]:
        if "voidcaptcha_key" not in body:
            raise _HTTPError(400, "Only voidcaptcha_key can be saved here.")
        key = str(body.get("voidcaptcha_key") or "").strip()
        if len(key) > 300:
            raise _HTTPError(400, "VoidCaptcha API key is too long.")
        path = Path(self.state_dir) / "settings.json"
        try:
            data = core._read_json(path)
        except Exception:  # noqa: BLE001 - replace an unreadable settings file
            data = {}
        if key:
            data["voidcaptcha_key"] = key
        else:
            data.pop("voidcaptcha_key", None)
        core._write_json(path, data)
        if self.settings is not None:
            self.settings.voidcaptcha_key = key
        return 200, {"ok": True, "hasVoidcaptcha": bool(key)}

    @staticmethod
    def _domain_result(zone: str, entry: dict, resumed: bool) -> dict:
        address = ""
        if entry.get("kind") == "inboxes" and entry.get("inbox"):
            try:
                address = core.primary_address(zone, entry)
            except Exception:  # noqa: BLE001
                address = ""
        return {
            "domain": zone,
            "verdict": str(entry.get("verdict") or ""),
            "address": address,
            "resumed": bool(resumed),
        }

    @staticmethod
    def _random_root(body: dict) -> tuple[bool, str, list[str]]:
        """Parse ``root`` / ``provider`` / ``roots`` / ``excludeRoots`` selectors."""
        root_req = str(body.get("root") or body.get("suffix") or "").strip().lower().strip(".")
        random_root = root_req in ("random", "any", "*") or bool(body.get("randomRoot"))
        provider = str(body.get("provider") or "").strip().lower()
        roots: list[str] = []
        if provider == "ddnss":
            roots = list(core.DDNSS_ZONE_SUFFIXES)
        elif provider == "dnshe":
            roots = list(getattr(core, "DNSHE_ROOT_SUFFIXES", ()))
        raw_roots = body.get("roots")
        allowed = set(core.DOMAIN_SUFFIX_CHOICES)
        if isinstance(raw_roots, (list, tuple)):
            picked = [s for s in (str(x).strip().lower().strip(".") for x in raw_roots) if s and s in allowed]
            if picked:
                roots = picked
        roots = [r for r in roots if r in allowed]
        if root_req and not random_root:
            roots = [root_req]
        excluded = {
            str(x).strip().lower().strip(".")
            for x in (body.get("excludeRoots") or [])
            if str(x).strip()
        } if isinstance(body.get("excludeRoots"), (list, tuple, set)) else set()
        return random_root, root_req, [r for r in roots if r], excluded

    def _start_domain_job(self, body: dict) -> tuple[int, dict]:
        settings = self._settings()
        raw = str(body.get("domain") or body.get("label") or body.get("zone") or "").strip()
        registry = core.load_registry(self.state_dir)
        random_root, root_req, roots, excluded = self._random_root(body)
        provider_req = str(body.get("provider") or "").strip().lower()
        allowed = set(core.DOMAIN_SUFFIX_CHOICES) | {core.DYNV6_ZONE_SUFFIX}
        if provider_req and not roots:
            raise _HTTPError(400, f"The {provider_req} provider is not available in this build.")
        if root_req and not random_root and root_req not in allowed:
            raise _HTTPError(400, f"Unsupported root {root_req}; choose one of {', '.join(core.DOMAIN_SUFFIX_CHOICES)}.")
        resume = False
        zone = ""
        if raw:
            try:
                if "." not in raw and random_root:
                    pool = [s for s in (roots or list(core.DOMAIN_SUFFIX_CHOICES)) if s not in excluded]
                    pool = pool or roots or list(core.DOMAIN_SUFFIX_CHOICES)
                    zone = core.normalize_zone_name(raw, secrets.choice(pool))
                elif "." not in raw and root_req and not random_root:
                    zone = core.normalize_zone_name(raw, root_req)
                else:
                    zone = core.normalize_zone_name(raw, settings.base_suffix)
                if not any(zone == r or zone.endswith("." + r) for r in allowed):
                    raise _HTTPError(
                        400,
                        f"{zone}: unsupported root; this build only hosts "
                        f"{', '.join(core.DOMAIN_SUFFIX_CHOICES)}",
                    )
            except ValueError as error:
                raise _HTTPError(400, str(error)) from error
            existing = registry.get(zone)
            if existing is not None:
                verdict = str(existing.get("verdict") or "unknown")
                if verdict in ("pending", "error"):
                    resume = True
                else:
                    raise _HTTPError(409, f"{zone} is already in the MailFarm registry "
                                          f"(verdict: {verdict})")
        elif random_root:
            pool = [s for s in (roots or list(core.DOMAIN_SUFFIX_CHOICES)) if s not in excluded]
            pool = pool or roots or list(core.DOMAIN_SUFFIX_CHOICES)
            excluded_domains = {
                str(x).strip().lower().strip(".")
                for x in (body.get("excludeDomains") or [])
                if str(x).strip()
            } if isinstance(body.get("excludeDomains"), (list, tuple, set)) else set()
            for _ in range(40):
                zone = core.random_zone_name(secrets.choice(pool))
                if zone not in registry and zone not in excluded_domains:
                    break
        else:
            candidates = core.resumable_domains(self.state_dir)
            if not candidates:
                raise _HTTPError(400, f"Enter a domain label, like shop, or a full *.{settings.base_suffix} name.")
            zone = candidates[0]
            resume = True

        target = None
        if not resume:
            raw_target = str(body.get("target") or "").strip() or None
            if raw_target:
                try:
                    target = core.normalize_email(raw_target)
                except ValueError as error:
                    raise _HTTPError(400, str(error)) from error

        def worker(job_settings, stop, note):
            if resume:
                entry = core.resume_domain(self.state_dir, zone, progress=note,
                                           stop=stop, settings=job_settings)
            else:
                entry = core.provision_domain(self.state_dir, zone, target=target,
                                              progress=note, stop=stop,
                                              settings=job_settings)
            return self._domain_result(zone, entry, resume)

        label = f"{'Resume' if resume else 'Create'} domain {zone}"
        message = (
            f"Retrying {zone} (reusing the existing domain; DNS may still be propagating)..."
            if resume else f"Creating {zone}..."
        )
        status, payload = self._start_job("domain", label, worker)
        payload["message"] = message
        return status, payload

    def _verify_domain_job(self, body: dict) -> tuple[int, dict]:
        settings = self._settings()
        raw = str(body.get("domain") or body.get("label") or body.get("zone") or "").strip()
        registry = core.load_registry(self.state_dir)
        if raw:
            try:
                zone = core.normalize_zone_name(raw, settings.base_suffix)
            except ValueError as error:
                raise _HTTPError(400, str(error)) from error
            entry = registry.get(zone)
            if entry is None:
                raise _HTTPError(404, f"{zone} is not in the MailFarm registry")
        else:
            candidates = core.resumable_domains(self.state_dir)
            if not candidates:
                raise _HTTPError(400, "Enter a domain to verify, or create one first.")
            zone = candidates[0]
            entry = registry.get(zone) or {}
        verdict = str(entry.get("verdict") or "")
        if verdict == "blocked":
            raise _HTTPError(409, f"{zone} is blocked; unblock it before verifying")
        resumed = verdict in ("pending", "error")
        # Pending/errored domains get a full DNS wait (resume). Live domains
        # are re-checked immediately unless the caller asks to wait.
        if verdict == "live" and not body.get("wait"):
            dns_timeout: float | None = 0.0
        else:
            dns_timeout = None

        def worker(job_settings, stop, note):
            entry = core.verify_domain(self.state_dir, zone, progress=note,
                                       stop=stop, settings=job_settings,
                                       dns_timeout=dns_timeout)
            return self._domain_result(zone, entry, resumed)

        label = f"{'Retry' if resumed else 'Verify'} domain {zone}"
        message = (
            f"Retrying {zone} (reusing the existing domain; DNS may still be propagating)..."
            if resumed else f"Checking DNS for {zone}..."
        )
        status, payload = self._start_job("domain", label, worker)
        payload["message"] = message
        return status, payload

    # ------------------------------------------------------------------ #
    # registry helpers
    # ------------------------------------------------------------------ #

    def _settings(self) -> core.Settings:
        if self.settings is not None:
            return self.settings
        return core.Settings.load(Path(self.state_dir))

    def _addresses(self) -> list[dict]:
        registry = core.load_registry(self.state_dir)
        out: list[dict] = []
        for zone in sorted(registry):
            entry = registry[zone]
            if (entry.get("verdict") != "live"
                    or entry.get("kind") != "inboxes"
                    or not entry.get("inbox")):
                continue
            raw = entry.get("addresses") or []
            addresses = sorted({str(a).strip().lower() for a in raw if str(a).strip()})
            if not addresses:
                addresses = [core.primary_address(zone, entry)]
            for address in addresses:
                out.append({
                    "address": address,
                    "zone": zone,
                    "inbox": core.address_inbox(entry, address),
                    "verdict": entry.get("verdict"),
                    "used": int(entry.get("used") or len(addresses)),
                })
        return out

    def _resolve(self, address: str) -> dict:
        target = str(address or "").strip().lower()
        if not target:
            raise _HTTPError(400, "address is required (?address= or X-MailFarm-Address)")
        try:
            target = core.normalize_email(target)
        except ValueError as error:
            raise _HTTPError(400, str(error)) from error
        for row in self._addresses():
            if row["address"] == target:
                return row
        raise _HTTPError(404, f"{target} is not a live MailFarm address")

    # ------------------------------------------------------------------ #
    # route handlers
    # ------------------------------------------------------------------ #

    def _index(self) -> dict:
        return {
            "name": "MailFarm local API",
            "version": API_VERSION,
            "host": API_HOST,
            "endpoints": [
                "GET /api/v1/health",
                "GET /api/v1/domains",
                "GET /api/v1/addresses",
                "POST /api/v1/addresses",
                "GET /api/v1/addresses/<address>/messages",
                "DELETE /api/v1/addresses/<address>/messages",
                "GET /api/v1/addresses/<address>/messages/<uid>",
                "DELETE /api/v1/addresses/<address>/messages/<uid>",
                "GET /api/v1/addresses/<address>/code",
                "GET /api/v1/dynv6?check=1",
                "POST /api/v1/dynv6/ensure",
                "POST /api/v1/dynv6/cancel",
                "GET /api/v1/dnshe?check=1",
                "POST /api/v1/dnshe/ensure",
                "POST /api/v1/dnshe/cancel",
                "GET /api/v1/ddnss?check=1",
                "POST /api/v1/ddnss/ensure",
                "POST /api/v1/ddnss/cancel",
                "POST /api/v1/settings",
                "POST /api/v1/domains",
                "POST /api/v1/domains/verify",
                "GET /api/v1/jobs/current",
                "GET /api/v1/jobs/<id>",
                "POST /api/v1/jobs/cancel",
                "GET /api/v1/messages?address=<address>",
                "DELETE /api/v1/messages?address=<address>",
                "GET /api/v1/messages/<uid>?address=<address>",
                "DELETE /api/v1/messages/<uid>?address=<address>",
                "GET /api/v1/code?address=<address>",
            ],
            "notes": "Messages are per address; Forward Email notices are deleted "
                     "on read. All destructive routes act on inboxes.com immediately. "
                     "POST /domains and /domains/verify reuse a pending/errored domain "
                     "instead of minting a new one.",
        }

    def _domains(self) -> dict:
        registry = core.load_registry(self.state_dir)
        resumable = set(core.resumable_domains(self.state_dir))
        rows: list[dict] = []
        for zone in sorted(registry):
            entry = registry[zone]
            addresses = sorted({str(a).strip().lower()
                                for a in (entry.get("addresses") or [])
                                if str(a).strip()})
            if not addresses and entry.get("verdict") == "live":
                addresses = [core.primary_address(zone, entry)]
            rows.append({
                "domain": zone,
                "verdict": entry.get("verdict"),
                "kind": entry.get("kind"),
                "addresses": addresses,
                "inbox": entry.get("inbox"),
                "last_error": str(entry.get("last_error") or ""),
                "created_at": str(entry.get("created_at") or ""),
                "last_checked": str(entry.get("last_checked") or ""),
                "resumable": zone in resumable,
            })
        return {"domains": rows, "count": len(rows)}

    def _addresses_response(self) -> dict:
        rows = self._addresses()
        return {"addresses": rows, "count": len(rows)}

    def _create_address(self, body: dict) -> dict:
        settings = self._settings()
        raw_full = str(body.get("address") or body.get("email") or "").strip()
        raw_domain = str(body.get("domain") or body.get("zone") or "").strip()
        raw_local = str(body.get("local") or body.get("name") or "").strip() or None
        registry = core.load_registry(self.state_dir)

        if raw_full:
            full = core.normalize_email(raw_full)
            local_part, zone = full.split("@", 1)
            raw_local = local_part
        elif raw_domain:
            zone = core.normalize_zone_name(raw_domain, settings.base_suffix)
        else:
            candidates = sorted(
                z for z, e in registry.items()
                if e.get("verdict") == "live" and e.get("kind") == "inboxes"
                and e.get("inbox")
            )
            if not candidates:
                waiting = core.resumable_domains(self.state_dir)
                if waiting:
                    raise _HTTPError(
                        409,
                        f"no live readable domain yet; {waiting[0]} is still waiting "
                        "for DNS — retry it on the MailFarm page or rerun Setup",
                    )
                raise _HTTPError(409, "no live readable domain exists — create one "
                                      "on the Create page first")
            zone = candidates[0]

        entry = registry.get(zone)
        verdict = str((entry or {}).get("verdict") or "")
        if (entry is None or verdict != "live"
                or entry.get("kind") != "inboxes" or not entry.get("inbox")):
            raise _HTTPError(
                404,
                f"{zone} is not a live readable MailFarm domain"
                + (f" (verdict: {verdict})" if entry is not None and verdict else ""),
            )

        existing = {str(a).lower() for a in (entry.get("addresses") or [])}
        if not existing:
            existing = {core.primary_address(zone, entry)}
        if raw_local:
            try:
                candidate = f"{core.normalize_local(raw_local)}@{zone}"
            except ValueError as error:
                raise _HTTPError(400, str(error)) from error
            if candidate in existing:
                raise _HTTPError(409, f"{candidate} already exists")

        try:
            address = core.add_address(self.state_dir, zone, raw_local,
                                       settings=settings)
        except core.MailFarmError as error:
            raise _HTTPError(502, str(error)) from error
        entry = core.load_registry(self.state_dir).get(zone) or entry
        return {
            "ok": True,
            "address": address,
            "zone": zone,
            "inbox": core.address_inbox(entry, address),
            "created": True,
        }

    def _messages(self, address: str) -> dict:
        row = self._resolve(address)
        rows = core.list_inbox(row["inbox"], timeout=self._settings().request_timeout_s)
        out = [_public_summary(item) for item in rows]
        return {"address": row["address"], "inbox": row["inbox"],
                "messages": out, "count": len(out)}

    def _message(self, address: str, uid: str) -> dict:
        row = self._resolve(address)
        msg = core.get_message(uid, row["inbox"],
                               timeout=self._settings().request_timeout_s)
        msg["text"] = core.message_text(msg)
        msg["code"] = msg.get("code") or core.extract_code(msg)
        return {"address": row["address"], "message": msg}

    def _delete_message(self, address: str, uid: str) -> dict:
        row = self._resolve(address)
        count = core.delete_messages(row["inbox"], [uid],
                                     timeout=self._settings().request_timeout_s)
        return {"address": row["address"], "uid": uid, "deleted": count}

    def _clear_messages(self, address: str) -> dict:
        row = self._resolve(address)
        count = core.clear_inbox(row["inbox"],
                                 timeout=self._settings().request_timeout_s)
        return {"address": row["address"], "deleted": count}

    def _code(self, address: str, wait_s: float) -> dict:
        row = self._resolve(address)
        settings = self._settings()
        wait_s = max(0.0, min(float(wait_s), MAX_WAIT_S))
        deadline = time.monotonic() + wait_s
        while True:
            rows = core.list_inbox(row["inbox"], timeout=settings.request_timeout_s)
            for item in rows:
                code = item.get("code")
                if not code:
                    continue
                detail = dict(item)
                if not detail.get("text") and item.get("uid"):
                    try:
                        full = core.get_message(str(item.get("uid") or ""),
                                                row["inbox"],
                                                timeout=settings.request_timeout_s)
                    except core.MailFarmError:
                        full = None  # summary's preview already carries the code
                    if full is not None:
                        full["text"] = core.message_text(full)
                        code = full.get("code") or core.extract_code(full) or code
                        detail.update(full)
                return {"address": row["address"], "code": code,
                        "message": _public_summary(detail)}
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise _HTTPError(404, f"no verification code for {row['address']} yet")
            time.sleep(min(WAIT_POLL_S, remaining))

    # ------------------------------------------------------------------ #
    # dispatch
    # ------------------------------------------------------------------ #

    @staticmethod
    def _param(query: dict, body: dict, header_address: str, *names: str) -> str:
        for name in names:
            values = query.get(name)
            if values:
                return str(values[0])
        for name in names:
            value = body.get(name)
            if value:
                return str(value)
        return str(header_address or "")

    def dispatch(self, method: str, raw_path: str, body: Any = None,
                 header_address: str = "") -> tuple[int, dict]:
        method = method.upper()
        split = urllib.parse.urlsplit(raw_path)
        query = urllib.parse.parse_qs(split.query, keep_blank_values=True)
        try:
            body = self._validate_body(body)
            segments = [urllib.parse.unquote(part)
                        for part in split.path.strip("/").split("/") if part]
            if segments[:2] == ["api", "v1"]:
                segments = segments[2:]
            elif segments[:1] == ["api"]:
                segments = segments[1:]

            if method == "GET" and not segments:
                return 200, self._index()
            if method == "GET" and segments == ["health"]:
                return 200, {"ok": True, "name": "MailFarm local API",
                             "version": API_VERSION}
            if method == "GET" and segments == ["domains"]:
                return 200, self._domains()
            if method == "POST" and segments == ["domains"]:
                return self._start_domain_job(body)
            if method == "POST" and segments == ["domains", "verify"]:
                return self._verify_domain_job(body)
            if method == "GET" and segments == ["dynv6"]:
                check = str(query.get("check", [""])[0]).strip().lower() in ("1", "true", "yes", "on")
                return 200, self._dynv6_status(check)
            if method == "GET" and segments == ["dnshe"]:
                check = str(query.get("check", [""])[0]).strip().lower() in ("1", "true", "yes", "on")
                return 200, self._dnshe_status(check)
            if method == "GET" and segments == ["ddnss"]:
                check = str(query.get("check", [""])[0]).strip().lower() in ("1", "true", "yes", "on")
                return 200, self._ddnss_status(check)
            if method == "POST" and segments == ["dynv6", "ensure"]:
                return self._ensure_dynv6_job()
            if method == "POST" and segments == ["dnshe", "ensure"]:
                return self._ensure_dnshe_job()
            if method == "POST" and segments == ["ddnss", "ensure"]:
                return self._ensure_ddnss_job()
            if method == "POST" and segments in (
                    ["dynv6", "cancel"], ["dnshe", "cancel"], ["ddnss", "cancel"]):
                return self._cancel_job()
            if method == "POST" and segments == ["settings"]:
                return self._save_settings(body)
            if method == "GET" and segments == ["jobs", "current"]:
                return 200, self._job_view()
            if method == "POST" and segments == ["jobs", "cancel"]:
                return self._cancel_job()
            if method == "GET" and len(segments) == 2 and segments[0] == "jobs":
                return 200, self._job_by_id(segments[1])
            if method == "GET" and segments == ["addresses"]:
                return 200, self._addresses_response()
            if method == "POST" and segments == ["addresses"]:
                return 201, self._create_address(body)

            address = self._param(query, body, header_address,
                                  "address", "email", "mailbox")

            if method == "GET" and segments == ["addresses"]:
                return 200, self._addresses_response()
            if method == "GET" and len(segments) == 2 and segments[0] == "addresses":
                return 200, self._resolve(segments[1])

            if len(segments) >= 2 and segments[0] == "addresses":
                address = segments[1]
                rest = segments[2:]
            elif len(segments) >= 2 and segments[0] in ("inbox", "mailbox"):
                address = segments[1]
                rest = segments[2:]
            elif segments and segments[0] in ("messages", "code"):
                rest = segments
            else:
                raise _HTTPError(404, "unknown route")

            if rest in ([], ["messages"]) and method == "GET":
                return 200, self._messages(address)
            if rest == ["messages"] and method == "DELETE":
                return 200, self._clear_messages(address)
            if rest in (["messages", "clear"], ["clear"]) and method in ("POST", "DELETE"):
                return 200, self._clear_messages(address)
            if rest == ["code"] and method == "GET":
                raw_wait = self._param(query, body, "", "wait", "timeout") or "0"
                try:
                    wait_s = float(raw_wait)
                except ValueError as error:
                    raise _HTTPError(400, "wait must be a number of seconds") from error
                return 200, self._code(address, wait_s)
            if rest[0:1] == ["messages"] and len(rest) == 2 and method == "GET":
                return 200, self._message(address, rest[1])
            if rest[0:1] == ["messages"] and len(rest) == 2 and method == "DELETE":
                return 200, self._delete_message(address, rest[1])
            if rest == ["latest"] and method == "GET":
                data = self._messages(address)
                if not data["messages"]:
                    raise _HTTPError(404, f"no messages for {data['address']}")
                return 200, {"address": data["address"],
                             "message": data["messages"][0]}
            if rest == ["messages"] and len(segments) == 2 and method == "GET":
                return 200, self._messages(address)
            raise _HTTPError(404, "unknown route")

        except _HTTPError as error:
            return error.status, {"ok": False, "error": error.message}
        except core.ApiError as error:
            status = 404 if error.status == 404 else 502
            return status, {"ok": False, "error": str(error)}
        except core.MailFarmError as error:
            return 502, {"ok": False, "error": str(error)}
        except (ValueError, TypeError) as error:
            return 400, {"ok": False, "error": str(error)}

    @staticmethod
    def _validate_body(body: Any) -> dict:
        if body is None or body == {}:
            return {}
        if not isinstance(body, dict):
            raise _HTTPError(400, "JSON body must be an object")
        return body


class _APIHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "MailFarmAPI/1.0"

    def log_message(self, fmt: str, *args) -> None:
        return  # loopback tool endpoint: no stderr chatter

    def _handle(self) -> None:
        server: _APIServer = self.server  # type: ignore[assignment]
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length < 0 or length > MAX_REQUEST_BYTES:
            self._send(413, {"ok": False, "error": "request body too large"})
            return
        raw = self.rfile.read(length) if length else b""
        body: Any = {}
        if raw:
            try:
                body = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                self._send(400, {"ok": False, "error": "body must be valid JSON"})
                return
        header_address = self.headers.get("X-MailFarm-Address") or ""
        status, payload = server.api.dispatch(self.command, self.path, body,
                                              header_address)
        self._send(status, payload)

    def _send(self, status: int, payload: dict) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError):
            pass

    do_GET = _handle
    do_POST = _handle
    do_DELETE = _handle
    do_OPTIONS = _handle

    def do_HEAD(self) -> None:  # noqa: N802 - stdlib naming
        self._handle()


class _APIServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_api_server(state_dir, settings=None, host: str = API_HOST,
                     port: int | None = None) -> tuple[_APIServer, threading.Thread]:
    """Bind the loopback API; returns (server, running thread)."""
    if port is None:
        env_port = os.environ.get("MAILFARM_API_PORT", "").strip()
        try:
            port = int(env_port) if env_port else API_PORT
        except ValueError:
            port = API_PORT
    env_host = os.environ.get("MAILFARM_API_HOST", "").strip()
    if env_host and host == API_HOST:
        host = env_host
    server = _APIServer((host, int(port)), _APIHandler)
    server.api = MailFarmAPI(state_dir, settings)  # type: ignore[attr-defined]
    thread = threading.Thread(target=server.serve_forever,
                              name="mailfarm-api", daemon=True)
    thread.start()
    return server, thread
