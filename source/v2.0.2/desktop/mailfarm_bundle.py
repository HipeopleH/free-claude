"""Bundled MailFarm: the MailFarm loopback API hosted inside freeclaude.

MailFarm's runtime is vendored under ``desktop/mailfarm`` (``api_server`` +
``desktop_core`` + ``dynv6_browser``), so a fresh freeclaude install mints
dynv6 zones and reads mail without installing the standalone MailFarm app.

The host starts the API on 127.0.0.1 (preferred port 8765) with writable state
in ``%LOCALAPPDATA%\\freeclaude\\mailfarm``. No credentials ship with the app:
a fresh install creates its own dynv6 account/key through MailFarm (using the
VoidCaptcha key saved on the MailFarm page/Setup) and only migrates the
user's own older ``%LOCALAPPDATA%\\freeclaude\\onemin`` files if present.
If a standalone MailFarm is already answering on the port, the host attaches
to it instead.
"""

from __future__ import annotations

import json
import socket
import threading
import urllib.request
from pathlib import Path

BUNDLE_HOST = "127.0.0.1"
BUNDLE_PORT = 8765
PORT_TRIES = 12
MAX_BODY = 64 * 1024


def _healthy(host: str, port: int, timeout: float = 1.2) -> bool:
    url = f"http://{host}:{port}/api/v1/health"
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            raw = response.read(MAX_BODY)
        data = json.loads(raw.decode("utf-8", "replace"))
    except Exception:  # noqa: BLE001 - anything means "not a MailFarm API"
        return False
    return (
        isinstance(data, dict)
        and bool(data.get("ok"))
        and str(data.get("name") or "") == "MailFarm local API"
    )


def _listening(host: str, port: int, timeout: float = 0.35) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


class BundledMailfarm:
    """Owns the in-process MailFarm API server for this host."""

    def __init__(self, state_dir, seed_dir=None, seed_dirs=None,
                 host: str = BUNDLE_HOST, port: int = BUNDLE_PORT, log=None) -> None:
        self.state_dir = Path(state_dir)
        folders = []
        if seed_dirs:
            folders.extend(Path(folder) for folder in seed_dirs)
        if seed_dir:
            folders.append(Path(seed_dir))
        self.seed_dirs = folders
        self.host = host
        self.port = int(port)
        self.log = log or (lambda *args, **kwargs: None)
        self.server = None
        self.thread = None
        self.base_url = f"http://{host}:{self.port}"
        self.attached = False
        self.error = ""
        self._lock = threading.Lock()

    @property
    def running(self) -> bool:
        if self.attached:
            return True
        return bool(self.thread and self.thread.is_alive())

    def start(self) -> str:
        with self._lock:
            if self.running:
                return self.base_url
            try:
                from mailfarm import api_server, desktop_core
            except Exception as error:  # noqa: BLE001 - missing vendor is a state
                self.error = f"bundled MailFarm package is missing: {error}"
                self.log(f"mailfarm: {self.error}")
                return self.base_url
            self._prepare_state(desktop_core)
            last_error = ""
            for port in range(self.port, self.port + PORT_TRIES):
                if _healthy(self.host, port):
                    self.port = port
                    self.base_url = f"http://{self.host}:{port}"
                    self.attached = True
                    self.error = ""
                    self.log(f"mailfarm: attached to existing API on {self.base_url}")
                    return self.base_url
                if _listening(self.host, port):
                    last_error = f"port {port} is already in use"
                    continue
                try:
                    server, thread = api_server.start_api_server(
                        self.state_dir, host=self.host, port=port)
                except OSError as error:
                    last_error = str(error)
                    continue
                self.port = port
                self.base_url = f"http://{self.host}:{port}"
                self.server = server
                self.thread = thread
                self.attached = False
                self.error = ""
                self.log(f"mailfarm: bundled API up on {self.base_url} "
                         f"(state {self.state_dir})")
                return self.base_url
            self.error = last_error or "no free loopback port"
            self.log(f"mailfarm: bundled API did not start: {self.error}")
            return self.base_url

    def _prepare_state(self, desktop_core) -> None:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        # Seed once, only files that are not already in the writable dir:
        # a user who cleared their dynv6 account still goes through signup.
        # A pre-existing onemin state dir (credentials + live domains.json)
        # migrates in first so existing freeclaude users keep their zones.
        for folder in self.seed_dirs:
            copied = desktop_core.seed_state_dir(self.state_dir, folder)
            if copied:
                self.log(f"mailfarm: seeded {', '.join(copied)} from {folder}")

    def stop(self) -> None:
        with self._lock:
            server, thread = self.server, self.thread
            self.server = None
            self.thread = None
        if server is not None:
            try:
                server.shutdown()
            except Exception:
                pass
            try:
                server.server_close()
            except Exception:
                pass
            if thread is not None and thread.is_alive():
                thread.join(timeout=2.0)
