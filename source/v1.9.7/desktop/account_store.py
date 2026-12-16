"""Shared account-file helpers for the GPTree and APIModels lanes.

Both lanes keep an append-only ``state/accounts.jsonl`` file: every line is a
JSON object and the newest row for an email is the current account state.
The bridge sidecars mark a rejected account dead by appending a row (or
deleting it when autodelete is on); the desktop host uses the helpers here to
read the merged view, sweep dead accounts and delete accounts on demand.

Writes take a lock file beside ``accounts.jsonl`` so the Python host and the
Node bridges cannot rewrite the file at the same time.
"""

from __future__ import annotations

import contextlib
import json
import os
import time
from pathlib import Path

# Statuses that mean the saved credentials can no longer serve chats.
DEAD_STATUSES = {
    "dead",
    "login_failed",
    "register_failed",
    "suspended",
    "banned",
    "invalid",
    "unauthorized",
    "expired",
    "disabled",
    "revoked",
    "out_of_credit",
    "exhausted",
}


def normalize_email(value: object) -> str:
    return str(value or "").strip().lower()


def read_rows(path: Path) -> list[dict]:
    """Parse every valid object row in an append-only JSONL account file."""
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    rows: list[dict] = []
    for line in lines:
        text = line.strip()
        if not text:
            continue
        try:
            row = json.loads(text)
        except ValueError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    return rows


def latest_rows(path: Path) -> list[dict]:
    """Return the newest row for every email in file order."""
    latest: dict[str, dict] = {}
    for row in read_rows(path):
        email = normalize_email(row.get("email"))
        if email:
            latest[email] = row
    return list(latest.values())


def dead_reason(row: dict) -> str:
    """Return why a row is dead, or an empty string when it is still usable."""
    status = str(row.get("status") or "").strip().lower()
    if row.get("deadAt") or status in DEAD_STATUSES:
        reason = row.get("deadReason") or row.get("message") or row.get("reason") or status
        return str(reason or "dead")
    return ""


def is_dead(row: dict) -> bool:
    return bool(dead_reason(row))


@contextlib.contextmanager
def _file_lock(path: Path, timeout: float = 5.0):
    lock = path.with_name(path.name + ".lock")
    lock.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.time() + timeout
    handle = None
    while handle is None:
        try:
            handle = os.open(str(lock), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            try:
                if time.time() - lock.stat().st_mtime > 15:
                    lock.unlink(missing_ok=True)
                    continue
            except OSError:
                pass
            if time.time() >= deadline:
                raise TimeoutError("The account file is busy; try again.")
            time.sleep(0.05)
        except OSError:
            if time.time() >= deadline:
                raise
            time.sleep(0.05)
    try:
        os.write(handle, f"{os.getpid()}\n".encode("ascii", errors="ignore"))
    except OSError:
        pass
    try:
        yield
    finally:
        try:
            os.close(handle)
        except OSError:
            pass
        try:
            lock.unlink(missing_ok=True)
        except OSError:
            pass


def _write_rows(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    body = "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows)
    temp.write_text(body, encoding="utf-8")
    try:
        for attempt in range(8):
            try:
                os.replace(temp, path)
                return
            except PermissionError:
                time.sleep(0.04 * (attempt + 1))
        os.replace(temp, path)
    finally:
        try:
            if temp.exists():
                temp.unlink()
        except OSError:
            pass


def delete_accounts(
    path: Path,
    *,
    emails: list[str] | tuple[str, ...] | set[str] | None = None,
    dead_only: bool = False,
) -> list[str]:
    """Remove every row for the target emails from an account file.

    With ``dead_only`` the targets are every email whose newest row is dead.
    Returns the normalized email addresses that were actually removed.
    """
    if not path.exists():
        return []
    wanted = {normalize_email(email) for email in (emails or []) if normalize_email(email)}
    if not dead_only and not wanted:
        return []
    with _file_lock(path):
        rows = read_rows(path)
        if not rows:
            return []
        present: dict[str, dict] = {}
        for row in rows:
            email = normalize_email(row.get("email"))
            if email:
                present[email] = row
        if dead_only:
            targets = {email for email, row in present.items() if is_dead(row)}
        else:
            targets = wanted & set(present)
        if not targets:
            return []
        kept = [row for row in rows if normalize_email(row.get("email")) not in targets]
        _write_rows(path, kept)
        return sorted(targets)
