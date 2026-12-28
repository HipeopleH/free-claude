"""Bring your own tools: MCP servers, HTTP tools and local plugins.

The chat model already calls tools by name; this module is the thing that makes
that list extensible without touching the built-ins. Three sources feed one
registry:

* **MCP servers** - a real Model Context Protocol client. `stdio` spawns the
  server and speaks JSON-RPC over its stdin/stdout; `http` posts JSON-RPC and
  accepts either JSON or an SSE reply. The HTTP transport tries the current
  streamable single-endpoint spec first and falls back to the older HTTP+SSE
  transport (`GET /sse`, then POST the announced endpoint), so a URL copied
  from either kind of server works. Tools are discovered with `tools/list` and
  called with `tools/call`.
* **HTTP tools** - the exposed endpoint. POST `{"name", "arguments"}` to a URL
  the user owns and read back text or JSON.
* **Plugins** - a `.py` file in `%LOCALAPPDATA%\\freeclaude\\plugins` that
  defines `TOOLS` (OpenAI function schemas) and `run(name, args)`.

Everything is best effort and additive: a broken server hides its tools and
reports why, it never breaks a chat. Nothing here is bundled into a release zip
and nothing leaves the machine except the HTTP/MCP calls the user configured.
"""

from __future__ import annotations

import importlib.util
import json
import os
import queue
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

PROTOCOL_VERSION = "2025-06-18"
CLIENT_INFO = {"name": "freeclaude", "version": "2.0.1-beta"}
REQUEST_TIMEOUT = 30.0
START_TIMEOUT = 20.0
MAX_TEXT = 24000

_PROXY_ENV = (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
)

_PREFIX_MCP = "mcp__"
_PREFIX_HTTP = "http__"
_PREFIX_PLUGIN = "plugin__"


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #
def _clean(value: str, limit: int = 60) -> str:
    """A tool-name segment: letters, digits and underscores only."""
    out = "".join(ch if ch.isalnum() else "_" for ch in str(value or ""))
    out = "_".join(part for part in out.split("_") if part)
    return (out or "tool")[:limit]


def _clip(text: str, limit: int = MAX_TEXT) -> str:
    text = str(text or "")
    if len(text) <= limit:
        return text
    return f"{text[: limit - 60].rstrip()}\n\n… {len(text) - limit + 60} characters cut …"


def _sse_events(text: str) -> list:
    """Every JSON payload in an SSE body, in the order it arrived.

    A stream can contain more than one event (comments, keep-alives, a final
    result), so the whole body is not one JSON document.
    """
    events = []
    data: list[str] = []
    for line in text.splitlines():
        if not line:
            if data:
                _push_sse(events, "\n".join(data))
            data = []
            continue
        if line.startswith(":"):
            continue
        key, _, value = line.partition(":")
        if key == "data":
            data.append(value[1:] if value.startswith(" ") else value)
    if data:
        _push_sse(events, "\n".join(data))
    return events


def _push_sse(events: list, payload: str) -> None:
    payload = payload.strip()
    if not payload or payload == "[DONE]":
        return
    try:
        events.append(json.loads(payload))
    except ValueError:
        return


def _json_or_text(raw: bytes, ctype: str) -> object:
    text = raw.decode("utf-8", "replace")
    if "text/event-stream" in (ctype or ""):
        events = _sse_events(text)
        # Prefer the reply (an event with result/error) over notifications.
        for event in reversed(events):
            if isinstance(event, dict) and ("result" in event or "error" in event):
                return event
        return events[-1] if events else ""
    try:
        return json.loads(text)
    except ValueError:
        return text


def _http_json(url: str, payload: dict, headers: dict | None = None, timeout: float = REQUEST_TIMEOUT):
    """POST JSON and return (status, headers, body). Never follows a redirect."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    body = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            **{str(k): str(v) for k, v in (headers or {}).items()},
        },
        method="POST",
    )
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers or {}), error.read() or b""


# --------------------------------------------------------------------------- #
# MCP: stdio transport
# --------------------------------------------------------------------------- #
class McpStdio:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.name = _clean(cfg.get("name") or "mcp")
        self.proc: subprocess.Popen | None = None
        self.error = ""
        self.tools: list[dict] = []
        self._lock = threading.Lock()
        self._pending: dict[int, queue.Queue] = {}
        self._next = 0
        self._stderr = ""
        self._reader: threading.Thread | None = None
        self._started = False

    # -- process ----------------------------------------------------------- #
    def start(self) -> None:
        command = str(self.cfg.get("command") or "").strip()
        if not command:
            raise ValueError("This MCP server has no command.")
        resolved = shutil.which(command) or command
        args = [str(item) for item in (self.cfg.get("args") or [])]
        env = os.environ.copy()
        # A spawned server must not silently inherit the lane's proxy settings:
        # its traffic is the user's own tool traffic, not something to bill to
        # the shared proxy quota. A server can still opt in through its config.
        for key in _PROXY_ENV:
            env.pop(key, None)
        env.update({str(k): str(v) for k, v in (self.cfg.get("env") or {}).items()})
        env.setdefault("PYTHONUNBUFFERED", "1")
        cwd = str(self.cfg.get("cwd") or "").strip() or None
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            self.proc = subprocess.Popen(
                [resolved, *args],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                cwd=cwd,
                env=env,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                creationflags=flags,
            )
        except OSError as error:
            raise RuntimeError(f"Could not start {command}: {error}") from error
        self._reader = threading.Thread(target=self._read_stdout, daemon=True)
        self._reader.start()
        threading.Thread(target=self._read_stderr, daemon=True).start()

        self.request(
            "initialize",
            {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": CLIENT_INFO,
            },
            timeout=START_TIMEOUT,
        )
        self.notify("notifications/initialized")
        self._started = True

    def _read_stdout(self) -> None:
        stream = self.proc.stdout if self.proc else None
        if stream is None:
            return
        for line in stream:
            line = line.strip()
            if not line:
                continue
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if not isinstance(message, dict):
                continue
            msg_id = message.get("id")
            if msg_id is None:
                continue
            waiter = self._pending.pop(int(msg_id), None)
            if waiter is not None:
                waiter.put(message)

    def _read_stderr(self) -> None:
        stream = self.proc.stderr if self.proc else None
        if stream is None:
            return
        for line in stream:
            self._stderr = (self._stderr + str(line))[-4000:]

    def _send(self, message: dict) -> None:
        if not self.proc or self.proc.poll() is not None:
            raise RuntimeError("The MCP server is not running.")
        with self._lock:
            self.proc.stdin.write(json.dumps(message) + "\n")
            self.proc.stdin.flush()

    def notify(self, method: str, params: dict | None = None) -> None:
        message = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        self._send(message)

    def request(self, method: str, params: dict | None = None, timeout: float = REQUEST_TIMEOUT) -> dict:
        with self._lock:
            self._next += 1
            msg_id = self._next
            waiter: queue.Queue = queue.Queue(maxsize=1)
            self._pending[msg_id] = waiter
        message = {"jsonrpc": "2.0", "id": msg_id, "method": method}
        if params is not None:
            message["params"] = params
        try:
            self._send(message)
        except Exception:
            self._pending.pop(msg_id, None)
            raise
        try:
            reply = waiter.get(timeout=timeout)
        except queue.Empty:
            self._pending.pop(msg_id, None)
            raise TimeoutError(f"{method} timed out after {int(timeout)}s") from None
        if "error" in reply:
            detail = reply["error"]
            if isinstance(detail, dict):
                detail = detail.get("message") or detail
            raise RuntimeError(str(detail))
        return reply.get("result") or {}

    # -- MCP --------------------------------------------------------------- #
    def list_tools(self) -> list[dict]:
        if not self._started:
            self.start()
        rows: list[dict] = []
        cursor = None
        for _ in range(10):
            params = {"cursor": cursor} if cursor else {}
            result = self.request("tools/list", params)
            for tool in result.get("tools") or []:
                if isinstance(tool, dict) and tool.get("name"):
                    rows.append(tool)
            cursor = result.get("nextCursor")
            if not cursor:
                break
        self.tools = rows
        return rows

    def call(self, tool: str, arguments: dict) -> tuple[bool, str]:
        if not self._started:
            self.start()
        result = self.request("tools/call", {"name": tool, "arguments": arguments or {}})
        return _mcp_text(result)

    def close(self) -> None:
        proc, self.proc = self.proc, None
        self._started = False
        if proc is None:
            return
        try:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
        except Exception:
            pass


# --------------------------------------------------------------------------- #
# MCP: legacy HTTP+SSE transport
# --------------------------------------------------------------------------- #
class _SseSession:
    """The older MCP transport: read GET /sse, POST to the endpoint it names.

    Servers built before the streamable spec (and plenty of local servers
    today) work only this way. The event stream carries the replies, so a
    reader thread dispatches them back to the waiting request.
    """

    def __init__(self, url: str, headers: dict | None = None):
        self.url = url
        self.headers = {str(k): str(v) for k, v in (headers or {}).items()}
        self.endpoint = ""
        self.error = ""
        self._pending: dict[int, queue.Queue] = {}
        self._ready = threading.Event()
        self._response = None

    def open(self, timeout: float = START_TIMEOUT) -> None:
        request = urllib.request.Request(
            self.url,
            headers={
                "Accept": "text/event-stream",
                "Cache-Control": "no-cache",
                **self.headers,
            },
            method="GET",
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            self._response = opener.open(request, timeout=max(timeout, 60.0))
        except urllib.error.HTTPError as error:
            raise RuntimeError(f"The SSE endpoint answered {error.code}.") from error
        threading.Thread(target=self._read, name="mcp-sse-read", daemon=True).start()
        if not self._ready.wait(timeout):
            raise TimeoutError("The SSE server did not announce a POST endpoint.")
        if not self.endpoint:
            raise RuntimeError(self.error or "The SSE server did not announce a POST endpoint.")

    def _read(self) -> None:
        response = self._response
        if response is None:
            return
        data: list[str] = []
        try:
            for raw in response:
                line = raw.decode("utf-8", "replace").rstrip("\r\n")
                if not line:
                    if data:
                        self._dispatch("\n".join(data))
                    data = []
                    continue
                if line.startswith(":"):
                    continue
                key, _, value = line.partition(":")
                if key == "data":
                    data.append(value[1:] if value.startswith(" ") else value)
            if data:
                self._dispatch("\n".join(data))
        except Exception as error:  # noqa: BLE001 - closed stream is expected
            self.error = f"{type(error).__name__}: {error}"
        finally:
            self._ready.set()
            for waiter in list(self._pending.values()):
                waiter.put({"error": {"message": "The MCP event stream closed."}})

    def _dispatch(self, payload: str) -> None:
        payload = payload.strip()
        if not payload:
            return
        # The endpoint event is a URL, not JSON.
        if payload.startswith("/") or payload.startswith("http"):
            if not self.endpoint:
                self.endpoint = urllib.parse.urljoin(self.url, payload)
                self._ready.set()
                return
        try:
            message = json.loads(payload)
        except ValueError:
            return
        if not isinstance(message, dict):
            return
        msg_id = message.get("id")
        if msg_id is None:
            return
        waiter = self._pending.pop(int(msg_id), None)
        if waiter is not None:
            waiter.put(message)

    def _post(self, message: dict, timeout: float):
        if not self.endpoint:
            raise RuntimeError("The MCP event stream has no POST endpoint.")
        return _http_json(self.endpoint, message, self.headers, timeout)

    def notify(self, message: dict) -> None:
        try:
            self._post(message, REQUEST_TIMEOUT)
        except Exception:  # noqa: BLE001 - a notification has no reply
            pass

    def request(self, message: dict, timeout: float) -> dict:
        msg_id = int(message["id"])
        waiter: queue.Queue = queue.Queue(maxsize=1)
        self._pending[msg_id] = waiter
        try:
            status, headers, raw = self._post(message, timeout)
            if status >= 400:
                raise RuntimeError(f"The MCP server answered {status}.")
            # A few servers answer on the POST even in SSE mode.
            body = _json_or_text(
                raw, headers.get("Content-Type") or headers.get("content-type") or ""
            )
            if isinstance(body, dict) and body.get("id") == msg_id:
                self._pending.pop(msg_id, None)
                return _reply(body)
            reply = waiter.get(timeout=timeout)
        except queue.Empty:
            self._pending.pop(msg_id, None)
            raise TimeoutError(f"{message.get('method')} timed out after {int(timeout)}s") from None
        except Exception:
            self._pending.pop(msg_id, None)
            raise
        return _reply(reply)

    def close(self) -> None:
        response, self._response = self._response, None
        if response is not None:
            try:
                response.close()
            except Exception:
                pass


def _reply(message: dict) -> dict:
    if "error" in message:
        detail = message["error"]
        if isinstance(detail, dict):
            detail = detail.get("message") or detail
        raise RuntimeError(str(detail))
    return message.get("result") or {}


# --------------------------------------------------------------------------- #
# MCP: streamable HTTP transport
# --------------------------------------------------------------------------- #
class McpHttp:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.name = _clean(cfg.get("name") or "mcp")
        self.url = str(cfg.get("url") or "").strip()
        self.error = ""
        self.tools: list[dict] = []
        self._session = ""
        self._next = 0
        self._lock = threading.Lock()
        self._started = False
        self._mode = "streamable"
        self._sse: _SseSession | None = None
        self._headers = {str(k): str(v) for k, v in (cfg.get("headers") or {}).items()}

    def _request_headers(self) -> dict:
        headers = dict(self._headers)
        if self._session:
            headers["Mcp-Session-Id"] = self._session
        return headers

    def start(self) -> None:
        if not self.url:
            raise ValueError("This MCP server has no URL.")
        params = {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": CLIENT_INFO,
        }
        self._mode = "streamable"
        try:
            self.request("initialize", params, timeout=START_TIMEOUT)
        except Exception as stream_error:  # noqa: BLE001 - try the older transport
            self._mode = "sse"
            self._sse = _SseSession(self.url, self._headers)
            try:
                self._sse.open(START_TIMEOUT)
                self.request("initialize", params, timeout=START_TIMEOUT)
            except Exception as sse_error:  # noqa: BLE001
                self._sse = None
                raise RuntimeError(
                    f"streamable HTTP failed ({stream_error}); "
                    f"SSE failed ({sse_error})"
                ) from sse_error
        self.notify("notifications/initialized")
        self._started = True

    def notify(self, method: str, params: dict | None = None) -> None:
        message = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        if self._mode == "sse":
            if self._sse is not None:
                self._sse.notify(message)
            return
        _http_json(self.url, message, self._request_headers())

    def request(self, method: str, params: dict | None = None, timeout: float = REQUEST_TIMEOUT) -> dict:
        with self._lock:
            self._next += 1
            msg_id = self._next
        message = {"jsonrpc": "2.0", "id": msg_id, "method": method}
        if params is not None:
            message["params"] = params
        if self._mode == "sse":
            if self._sse is None:
                raise RuntimeError("The MCP SSE transport is not open.")
            return self._sse.request(message, timeout)
        status, headers, raw = _http_json(self.url, message, self._request_headers(), timeout)
        if status == 401:
            raise RuntimeError("The MCP server rejected the request (401).")
        if status >= 400:
            raise RuntimeError(f"The MCP server answered {status}.")
        if method == "initialize":
            self._session = headers.get("Mcp-Session-Id") or headers.get("mcp-session-id") or ""
        body = _json_or_text(raw, headers.get("Content-Type") or headers.get("content-type") or "")
        if isinstance(body, list):
            body = next((row for row in body if isinstance(row, dict) and row.get("id") == msg_id), None)
        if not isinstance(body, dict):
            raise RuntimeError("The MCP server did not return JSON-RPC.")
        return _reply(body)

    def list_tools(self) -> list[dict]:
        if not self._started:
            self.start()
        rows: list[dict] = []
        cursor = None
        for _ in range(10):
            params = {"cursor": cursor} if cursor else {}
            result = self.request("tools/list", params)
            for tool in result.get("tools") or []:
                if isinstance(tool, dict) and tool.get("name"):
                    rows.append(tool)
            cursor = result.get("nextCursor")
            if not cursor:
                break
        self.tools = rows
        return rows

    def call(self, tool: str, arguments: dict) -> tuple[bool, str]:
        if not self._started:
            self.start()
        result = self.request("tools/call", {"name": tool, "arguments": arguments or {}})
        return _mcp_text(result)

    def close(self) -> None:
        self._started = False
        sse, self._sse = self._sse, None
        if sse is not None:
            sse.close()


def _mcp_text(result: dict) -> tuple[bool, str]:
    """Flatten an MCP tools/call result into text the chat can show."""
    content = result.get("content")
    parts: list[str] = []
    if isinstance(content, list):
        for item in content:
            if not isinstance(item, dict):
                continue
            kind = item.get("type")
            if kind == "text":
                parts.append(str(item.get("text") or ""))
            elif kind == "resource":
                resource = item.get("resource") or {}
                parts.append(str(resource.get("text") or resource.get("uri") or "[resource]"))
            elif kind:
                parts.append(f"[{kind}]")
    elif isinstance(content, str):
        parts.append(content)
    text = "\n".join(part for part in parts if part).strip()
    if not text and result:
        text = json.dumps(result)[:2000]
    return (not result.get("isError")), _clip(text)


# --------------------------------------------------------------------------- #
# HTTP tool
# --------------------------------------------------------------------------- #
class HttpTool:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.name = _clean(cfg.get("name") or "tool")
        self.url = str(cfg.get("url") or "").strip()
        self.description = str(cfg.get("description") or "").strip()
        self.parameters = cfg.get("parameters") if isinstance(cfg.get("parameters"), dict) else {
            "type": "object",
            "properties": {},
        }
        self.headers = {str(k): str(v) for k, v in (cfg.get("headers") or {}).items()}

    def call(self, arguments: dict) -> tuple[bool, str]:
        if not self.url:
            return False, "This HTTP tool has no URL."
        status, headers, raw = _http_json(
            self.url,
            {"name": self.name, "arguments": arguments or {}},
            self.headers,
        )
        body = _json_or_text(raw, headers.get("Content-Type") or headers.get("content-type") or "")
        if status >= 400:
            detail = body if isinstance(body, str) else json.dumps(body)
            return False, f"The tool answered {status}: {detail[:400]}"
        if isinstance(body, dict):
            if "text" in body:
                ok = body.get("ok", not body.get("error"))
                return bool(ok), _clip(str(body.get("text") or ""))
            if "error" in body:
                return False, _clip(str(body.get("error")))
            return True, _clip(json.dumps(body, indent=2))
        return True, _clip(str(body))


# --------------------------------------------------------------------------- #
# plugins
# --------------------------------------------------------------------------- #
class Plugin:
    def __init__(self, path: Path, module, tools: list[dict]):
        self.path = path
        self.module = module
        self.tools = tools

    def call(self, tool: str, arguments: dict) -> tuple[bool, str]:
        runner = getattr(self.module, "run", None)
        if not callable(runner):
            return False, f"{self.path.name} has no run(name, args)."
        result = runner(tool, arguments or {})
        if isinstance(result, tuple) and len(result) == 2:
            return bool(result[0]), _clip(str(result[1]))
        return True, _clip(str(result))


# --------------------------------------------------------------------------- #
# registry
# --------------------------------------------------------------------------- #
class Registry:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._data_dir: Path | None = None
        self._settings: dict = {}
        self._stdio: list[McpStdio] = []
        self._http_mcp: list[McpHttp] = []
        self._http_tools: list[HttpTool] = []
        self._plugins: list[Plugin] = []
        self._schemas: list[dict] = []
        self._map: dict[str, tuple[str, object, str]] = {}
        self._errors: dict[str, str] = {}
        self._loaded = False

    # -- lifecycle --------------------------------------------------------- #
    def configure(self, tools: dict, data_dir: Path) -> None:
        with self._lock:
            self.close()
            self._settings = tools if isinstance(tools, dict) else {}
            self._data_dir = Path(data_dir)
            self._loaded = False
            self._schemas = []
            self._map = {}
            self._errors = {}

    def close(self) -> None:
        with self._lock:
            for client in [*self._stdio, *self._http_mcp]:
                try:
                    client.close()
                except Exception:
                    pass
            self._stdio = []
            self._http_mcp = []
            self._http_tools = []
            self._plugins = []
            self._schemas = []
            self._map = {}
            self._loaded = False

    # -- loading ----------------------------------------------------------- #
    def _load(self) -> None:
        if self._loaded:
            return
        self._loaded = True
        self._errors = {}

        for row in self._settings.get("mcp") or []:
            if not isinstance(row, dict) or row.get("enabled") is False:
                continue
            label = _clean(row.get("name") or "mcp")
            transport = str(row.get("transport") or "stdio").strip().lower()
            client = McpHttp(row) if transport == "http" else McpStdio(row)
            try:
                discovered = client.list_tools()
            except Exception as error:  # noqa: BLE001 - a bad server is reported
                client.error = f"{type(error).__name__}: {error}"
                self._errors[label] = client.error
                try:
                    client.close()
                except Exception:
                    pass
                continue
            (self._http_mcp if transport == "http" else self._stdio).append(client)
            self._register_mcp(client, discovered)

        for row in self._settings.get("http") or []:
            if not isinstance(row, dict) or row.get("enabled") is False:
                continue
            tool = HttpTool(row)
            self._http_tools.append(tool)
            self._register_http(tool)

        self._load_plugins()

    def _register_mcp(self, client, discovered: list[dict]) -> None:
        for tool in discovered:
            name = f"{_PREFIX_MCP}{client.name}__{_clean(tool.get('name'))}"
            schema = tool.get("inputSchema")
            if not isinstance(schema, dict):
                schema = {"type": "object", "properties": {}}
            self._schemas.append(
                {
                    "type": "function",
                    "function": {
                        "name": name,
                        "description": str(tool.get("description") or f"{tool.get('name')} on {client.name}")[:400],
                        "parameters": schema,
                    },
                }
            )
            self._map[name] = ("mcp", client, str(tool.get("name")))

    def _register_http(self, tool: HttpTool) -> None:
        name = f"{_PREFIX_HTTP}{tool.name}"
        self._schemas.append(
            {
                "type": "function",
                "function": {
                    "name": name,
                    "description": tool.description or f"Call the {tool.name} endpoint.",
                    "parameters": tool.parameters,
                },
            }
        )
        self._map[name] = ("http", tool, tool.name)

    def _load_plugins(self) -> None:
        if not self._data_dir:
            return
        folder = self._data_dir / "plugins"
        if not folder.is_dir():
            return
        for path in sorted(folder.glob("*.py")):
            try:
                module = _import_plugin(path)
            except Exception as error:  # noqa: BLE001
                self._errors[f"plugin:{path.name}"] = f"{type(error).__name__}: {error}"
                continue
            tools = getattr(module, "TOOLS", None)
            if not isinstance(tools, list):
                self._errors[f"plugin:{path.name}"] = "no TOOLS list"
                continue
            plugin = Plugin(path, module, tools)
            self._plugins.append(plugin)
            for entry in tools:
                fn = (entry or {}).get("function") if isinstance(entry, dict) else None
                if not isinstance(fn, dict) or not fn.get("name"):
                    continue
                name = f"{_PREFIX_PLUGIN}{_clean(fn.get('name'))}"
                params = fn.get("parameters")
                if not isinstance(params, dict):
                    params = {"type": "object", "properties": {}}
                self._schemas.append(
                    {
                        "type": "function",
                        "function": {
                            "name": name,
                            "description": str(fn.get("description") or "")[:400],
                            "parameters": params,
                        },
                    }
                )
                self._map[name] = ("plugin", plugin, str(fn.get("name")))

    # -- public ------------------------------------------------------------ #
    def schemas(self) -> list[dict]:
        with self._lock:
            self._load()
            return list(self._schemas)

    def call(self, name: str, arguments: dict) -> tuple[bool, str]:
        with self._lock:
            self._load()
            entry = self._map.get(str(name))
            if entry is None:
                return False, f"Unknown tool: {name}"
            kind, client, original = entry
        try:
            if kind == "mcp":
                return client.call(original, arguments)
            if kind == "http":
                return client.call(arguments)
            return client.call(original, arguments)
        except Exception as error:  # noqa: BLE001 - surfaced to the model
            return False, f"{type(error).__name__}: {error}"

    def status(self) -> dict:
        with self._lock:
            self._load()
            servers = []
            for client in [*self._stdio, *self._http_mcp]:
                servers.append(
                    {
                        "name": client.name,
                        "transport": "http" if isinstance(client, McpHttp) else "stdio",
                        "ok": not client.error,
                        "error": client.error,
                        "tools": [str(tool.get("name")) for tool in client.tools],
                    }
                )
            for key, error in self._errors.items():
                servers.append(
                    {"name": key, "transport": "error", "ok": False, "error": error, "tools": []}
                )
            return {
                "ok": True,
                "tools": [
                    {
                        "name": row["function"]["name"],
                        "description": row["function"].get("description") or "",
                        "source": self._map.get(row["function"]["name"], ("builtin", None, ""))[0],
                    }
                    for row in self._schemas
                ],
                "servers": servers,
                "http": [
                    {"name": tool.name, "url": tool.url, "description": tool.description}
                    for tool in self._http_tools
                ],
                "plugins": [
                    {"file": plugin.path.name, "tools": len(plugin.tools)}
                    for plugin in self._plugins
                ],
            }

    def test(self, kind: str, row: dict) -> dict:
        """Start one server/tool on demand for the settings UI."""
        row = row if isinstance(row, dict) else {}
        try:
            if kind == "http":
                tool = HttpTool(row)
                ok, text = tool.call({"ping": True})
                return {"ok": ok, "detail": text[:600]}
            transport = str(row.get("transport") or "stdio").strip().lower()
            client = McpHttp(row) if transport == "http" else McpStdio(row)
            try:
                tools = client.list_tools()
            finally:
                client.close()
            return {"ok": True, "tools": [str(tool.get("name")) for tool in tools]}
        except Exception as error:  # noqa: BLE001
            return {"ok": False, "detail": f"{type(error).__name__}: {error}"}


def _import_plugin(path: Path):
    module_name = f"freeclaude_plugin_{path.stem}_{int(time.time() * 1000)}"
    spec = importlib.util.spec_from_file_location(module_name, path)
    if spec is None or spec.loader is None:
        raise ImportError("could not load the file")
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


# The process-wide registry the tool runner talks to.
REGISTRY = Registry()


def configure(tools: dict, data_dir) -> None:
    REGISTRY.configure(tools, Path(data_dir))


def schemas() -> list[dict]:
    return REGISTRY.schemas()


def call(name: str, arguments: dict) -> tuple[bool, str]:
    return REGISTRY.call(name, arguments)


def status() -> dict:
    return REGISTRY.status()


def test(kind: str, row: dict) -> dict:
    return REGISTRY.test(kind, row)


def close() -> None:
    REGISTRY.close()
