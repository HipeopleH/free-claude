"""Stage the pinned Playwright headless Chromium inside the frozen bundle.

In a frozen app Playwright forces ``PLAYWRIGHT_BROWSERS_PATH=0``
(playwright/_impl/_transport.py), so the bundled node driver looks for its
browser at ``playwright/driver/package/.local-browsers`` instead of the user's
``%LOCALAPPDATA%\\ms-playwright`` cache.  ``--collect-all playwright`` ships
the driver but not that folder, so every browser launch from the exe fails
with "Executable doesn't exist".

Only ``chromium_headless_shell`` is staged: every launch in this app is
headless, and the full ``chromium-<rev>`` folder is ~160 MB larger.

Usage: bundle_browsers.py <target .local-browsers dir>
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path


def browser_cache() -> Path:
    env_value = str(os.environ.get("PLAYWRIGHT_BROWSERS_PATH") or "").strip()
    if env_value and env_value != "0":
        return Path(env_value)
    local = os.environ.get("LOCALAPPDATA")
    base = Path(local) if local else Path.home() / "AppData" / "Local"
    return base / "ms-playwright"


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: bundle_browsers.py <target .local-browsers dir>", file=sys.stderr)
        return 2
    target = Path(argv[1]).resolve()

    import playwright  # noqa: PLC0415 - the same package PyInstaller bundled

    package = Path(playwright.__file__).resolve().parent
    manifest = package / "driver" / "package" / "browsers.json"
    descriptors = json.loads(manifest.read_text(encoding="utf-8")).get("browsers") or []
    entry = next((b for b in descriptors if b.get("name") == "chromium-headless-shell"), None)
    if not entry or not entry.get("revision"):
        print("browsers.json has no chromium-headless-shell revision; cannot stage a browser.", file=sys.stderr)
        return 1

    # Playwright's directory name replaces dashes with underscores and appends "-<revision>".
    folder = f"chromium_headless_shell-{entry['revision']}"
    source = browser_cache() / folder
    marker = source / "INSTALLATION_COMPLETE"
    if not marker.exists():
        print(f"Playwright browser missing at {source}; installing {folder} ...", flush=True)
        subprocess.run(
            [sys.executable, "-m", "playwright", "install", "chromium-headless-shell"],
            check=False,
        )
    if not marker.exists():
        print(f"Playwright browser still missing at {source}.", file=sys.stderr)
        return 1

    destination = target / folder
    if destination.exists():
        shutil.rmtree(destination)
    target.mkdir(parents=True, exist_ok=True)
    # debug.log is written by the browser into its own cache folder on every
    # run. It is runtime state from this PC (and can grow without bound), so it
    # must never be copied into the release bundle.
    shutil.copytree(source, destination, ignore=shutil.ignore_patterns("debug.log", "*.log"))
    size_mb = sum(p.stat().st_size for p in destination.rglob("*") if p.is_file()) / (1024 * 1024)
    print(f"Bundled Playwright {folder} ({size_mb:.1f} MB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
