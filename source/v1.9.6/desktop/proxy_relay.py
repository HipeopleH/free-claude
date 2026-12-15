"""Loopback CONNECT relay for an authenticated upstream proxy.

Chrome cannot take proxy credentials in ``--proxy-server``, and some paid
providers (SimplyProxies, for one) only speak TLS to the proxy itself. This
relay listens on ``127.0.0.1``, accepts a plain HTTP ``CONNECT`` from Chrome,
and opens the tunnel to the real exit with ``Proxy-Authorization`` - over TLS
when the upstream URL says ``https://``.

Only the GPTree token harvest needs this: its registration calls already use
undici/curl, which understand ``user:pass@host:port`` directly.
"""

from __future__ import annotations

import base64
import select
import socket
import ssl
import threading
import urllib.parse


def _parse(upstream: str) -> dict:
    value = str(upstream or "").strip()
    if "://" not in value:
        value = f"http://{value}"
    parsed = urllib.parse.urlsplit(value)
    scheme = (parsed.scheme or "http").lower()
    tls = scheme == "https"
    host = parsed.hostname or ""
    port = parsed.port or (443 if tls else 80)
    username = urllib.parse.unquote(parsed.username or "")
    password = urllib.parse.unquote(parsed.password or "")
    auth = ""
    if username:
        token = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")
        auth = f"Basic {token}"
    return {"tls": tls, "host": host, "port": int(port), "auth": auth}


class Relay:
    """One listening socket; every CONNECT becomes a tunnel to the same exit."""

    def __init__(self, upstream: str):
        self.upstream = str(upstream or "")
        self._config = _parse(upstream)
        if not self._config["host"]:
            raise ValueError("The proxy exit has no host.")
        self._stop = threading.Event()
        self._threads: list[threading.Thread] = []
        self._server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._server.bind(("127.0.0.1", 0))
        self._server.listen(16)
        self._server.settimeout(0.5)
        self.port = int(self._server.getsockname()[1])
        self._thread = threading.Thread(target=self._serve, name="proxy-relay", daemon=True)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def start(self) -> "Relay":
        self._thread.start()
        return self

    def close(self) -> None:
        self._stop.set()
        try:
            self._server.close()
        except OSError:
            pass

    # -- internals ---------------------------------------------------------- #

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                client, _ = self._server.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            worker = threading.Thread(target=self._handle, args=(client,), daemon=True)
            worker.start()
            self._threads.append(worker)
        for worker in list(self._threads):
            worker.join(timeout=0.2)

    def _handle(self, client: socket.socket) -> None:
        upstream = None
        try:
            client.settimeout(25)
            head = b""
            while b"\r\n\r\n" not in head:
                chunk = client.recv(65536)
                if not chunk:
                    return
                head += chunk
                if len(head) > 65536:
                    return
            header, _, rest = head.partition(b"\r\n\r\n")
            first = header.split(b"\r\n", 1)[0].decode("latin-1")
            parts = first.split(" ")
            if len(parts) < 2 or parts[0].upper() != "CONNECT":
                client.sendall(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n")
                return
            target = parts[1]
            host, _, raw_port = target.rpartition(":")
            if not host or not raw_port.isdigit():
                client.sendall(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
                return
            opened = self._tunnel(host.strip("[]"), int(raw_port))
            if opened is None:
                client.sendall(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
                return
            upstream, extra = opened
            client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            if rest:
                upstream.sendall(rest)
            if extra:
                client.sendall(extra)
            client.settimeout(None)
            upstream.settimeout(None)
            self._pump(client, upstream)
        except OSError:
            pass
        finally:
            for sock in (client, upstream):
                if sock is None:
                    continue
                try:
                    sock.close()
                except OSError:
                    pass

    def _tunnel(self, host: str, port: int) -> tuple[socket.socket, bytes] | None:
        """Open a CONNECT tunnel to ``host:port`` through the upstream exit.

        When the exit speaks TLS to the proxy, the TLS handshake happens to the
        proxy itself *before* CONNECT; the tunnel payload is then the target's
        own TLS, untouched.
        """
        cfg = self._config
        timeout = 25
        sock = None
        try:
            sock = socket.create_connection((cfg["host"], cfg["port"]), timeout=timeout)
            if cfg["tls"]:
                context = ssl.create_default_context()
                sock = context.wrap_socket(sock, server_hostname=cfg["host"])
            target = f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
            lines = [f"CONNECT {target} HTTP/1.1", f"Host: {target}", "Proxy-Connection: Keep-Alive"]
            if cfg["auth"]:
                lines.append(f"Proxy-Authorization: {cfg['auth']}")
            sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("latin-1"))
            head = b""
            while b"\r\n\r\n" not in head:
                chunk = sock.recv(4096)
                if not chunk:
                    raise OSError("the proxy closed the tunnel before answering")
                head += chunk
                if len(head) > 16384:
                    raise OSError("the proxy answer was too large")
            header, _, extra = head.partition(b"\r\n\r\n")
            status_line = header.split(b"\r\n", 1)[0].decode("latin-1", "replace")
            parts = status_line.split(" ")
            if len(parts) < 2 or parts[1] != "200":
                raise OSError(f"the proxy refused CONNECT: {status_line[:80]}")
            return sock, extra
        except (OSError, ssl.SSLError, ValueError):
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
            return None

    def _pump(self, left: socket.socket, right: socket.socket) -> None:
        sockets = [left, right]
        while not self._stop.is_set():
            try:
                readable, _, broken = select.select(sockets, [], sockets, 1.0)
            except OSError:
                return
            if broken:
                return
            if not readable:
                continue
            for sock in readable:
                try:
                    data = sock.recv(65536)
                except OSError:
                    return
                if not data:
                    return
                other = right if sock is left else left
                try:
                    other.sendall(data)
                except OSError:
                    return


def start(upstream: str) -> Relay:
    """Start a relay for one upstream exit and return it."""
    return Relay(upstream).start()
