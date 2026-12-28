"""Crash- and lock-safe small JSON writes for runtime state files.

``os.replace`` on Windows fails with ERROR_ACCESS_DENIED / sharing violation
when Defender, the Node bridge or another Python thread briefly holds the
target file open. A single shared ``*.tmp`` name also lets two writers race.
This helper writes a uniquely named temp file beside the target, then retries
the atomic replace with a short backoff before giving up.
"""

from __future__ import annotations

import json
import os
import tempfile
import time
from pathlib import Path


def _retryable(error: OSError) -> bool:
    return isinstance(error, PermissionError) or getattr(error, "winerror", None) in (5, 32, 33)


def replace_with_retry(tmp: Path, path: Path, attempts: int = 14) -> None:
    last: OSError | None = None
    for attempt in range(attempts):
        try:
            os.replace(tmp, path)
            return
        except OSError as error:
            if not _retryable(error):
                raise
            last = error
            time.sleep(min(0.04 * (attempt + 1), 0.40))
    if last is not None:
        raise last


def atomic_write_text(path: Path, text: str, encoding: str = "utf-8") -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent)
    )
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding=encoding, newline="\n") as handle:
            handle.write(text)
            handle.flush()
            try:
                os.fsync(handle.fileno())
            except OSError:
                pass
        replace_with_retry(tmp, path)
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass


def atomic_write_json(
    path: Path,
    data,
    *,
    indent: int | None = 2,
    ensure_ascii: bool = True,
) -> None:
    body = json.dumps(data, indent=indent, ensure_ascii=ensure_ascii)
    atomic_write_text(path, body + ("\n" if indent is not None else ""))
