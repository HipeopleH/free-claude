#!/usr/bin/env node
/**
 * Infinall bridge — OpenAI-compatible lane for the freeclaude desktop host.
 *
 * Left side (what chat_server.py talks to):
 *   GET  /health
 *   GET  /v1/models
 *   POST /v1/chat/completions        (stream: true and false)
 *   POST /create                     { kind, prompt, model, aspect, count } -> { statusUrl }
 *   GET  /jobs/<id>                  { status, progress, message, imageUrl|audioUrl|videoUrl }
 *   GET  /media/<file>
 *   GET  /account
 *
 * Right side (Infinall):
 *   POST https://api.infinall.ai/api/v1/auth/refresh          (refresh_token cookie)
 *   GET  https://app.infinall.ai/api/v1/chat/api/models
 *   POST https://app.infinall.ai/api/v1/chat/api/chat         multipart -> { run_id }
 *   GET  https://app.infinall.ai/api/v1/chat/api/runs/<id>/events?after=N   (SSE)
 *   POST https://app.infinall.ai/api/v1/chat/api/create       multipart -> { run_id }
 *   GET  https://app.infinall.ai/api/v1/chat/api/media/<id>   bytes
 *   POST https://api.infinall.ai/api/v1/audio/voice           { text, voice, engine }
 *
 * No dependencies. Node 18+.
 */

import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { buildTurn } from "../bridge/src/render.mjs";
import {
  buildToolReminder,
  buildUserToolPreamble,
  createToolParser,
  functionTools,
  parseToolText,
} from "../bridge/src/tools.mjs";

// --------------------------------------------------------------------------- //
// config
// --------------------------------------------------------------------------- //
const PORT = Number(process.env.INFINALL_PORT || 8794);
const HOST = "127.0.0.1";
const APP = "https://app.infinall.ai";
const API = "https://api.infinall.ai/api/v1";
const CHAT = `${APP}/api/v1/chat`;

const STATE_FILE =
  process.env.INFINALL_STATE ||
  path.join(process.env.LOCALAPPDATA || process.cwd(), "freeclaude", "infinall.json");
const MEDIA_DIR =
  process.env.INFINALL_MEDIA || path.join(path.dirname(STATE_FILE), "media");
/**
 * Catalogues change weekly at most. Fetching them through the paid exit on
 * every lane start is pure waste, so the last good answer is kept on disk for
 * a day and reused across restarts.
 */
const CACHE_DIR = path.join(path.dirname(STATE_FILE), "infinall-cache");
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

function readCatalog(name) {
  try {
    const row = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, name), "utf8"));
    if (!row || typeof row !== "object") return null;
    if (Date.now() - Number(row.at || 0) > CATALOG_TTL_MS) return null;
    return row.data ?? null;
  } catch {
    return null;
  }
}

function writeCatalog(name, data) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(path.join(CACHE_DIR, name), JSON.stringify({ at: Date.now(), data }));
  } catch {
    /* a cache miss is never fatal */
  }
}
const PROXIES = (() => {
  const list = [];
  const raw = process.env.INFINALL_PROXIES || "";
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list.push(...parsed.map(String));
    } catch {
      list.push(...raw.split(/[\n,]+/));
    }
  }
  if (process.env.INFINALL_PROXY) list.push(process.env.INFINALL_PROXY);
  return [...new Set(list.map((u) => u.trim()).filter((u) => /^https?:\/\//i.test(u)))];
})();
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const APP_HEADERS = {
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Origin: APP,
  Referer: `${APP}/chat`,
  "User-Agent": UA,
};

const FALLBACK_MODELS = [
  ["claude-opus-5-5", "Claude Opus 5.5", "Anthropic", 200000, "Most capable — best reasoning and writing"],
  ["claude-sonnet-5-5", "Claude Sonnet 5.5", "Anthropic", 200000, "Fast frontier — great quality/speed balance"],
  ["claude-fable-5-2", "Claude Fable 5.2", "Anthropic", 200000, "Newest Fable — creative writing with thinking"],
  ["gpt-6.2-astra", "GPT-6.2 Astra", "OpenAI", 200000, "Newest GPT — top-tier reasoning"],
  ["gpt-6.2-sol", "GPT-6.2 Sol", "OpenAI", 200000, "Fast 6.2 — strong general model"],
  ["FW-GLM-5.3", "GLM 5.3", "Zhipu", 128000, "Fast open model — great value"],
  ["Kimi-K3.1-Pro", "Kimi K3.1 Pro", "Moonshot", 200000, "Different perspective, long context"],
];

const DEFAULT_MODEL = "gpt-6.2-sol";
const MEDIA = new Map(); // jobId -> { status, progress, message, url, error }
const MEDIA_FILES = new Map(); // file -> mime

// --------------------------------------------------------------------------- //
// logging
// --------------------------------------------------------------------------- //
function log(...parts) {
  process.stdout.write(`[infinall] ${parts.join(" ")}\n`);
}

// --------------------------------------------------------------------------- //
// http client with optional CONNECT proxy (no deps)
// --------------------------------------------------------------------------- //
function proxyAgent(proxyUrl) {
  const u = new URL(proxyUrl);
  const auth =
    u.username || u.password
      ? "Basic " +
        Buffer.from(
          `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`
        ).toString("base64")
      : null;

  return new https.Agent({
    keepAlive: true,
    createConnection(opts, cb) {
      const sock = net.connect(Number(u.port || 80), u.hostname, () => {
        const target = `${opts.host}:${opts.port || 443}`;
        sock.write(
          `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n` +
            (auth ? `Proxy-Authorization: ${auth}\r\n` : "") +
            "\r\n"
        );
      });
      let head = "";
      const onData = (chunk) => {
        head += chunk.toString("latin1");
        const idx = head.indexOf("\r\n\r\n");
        if (idx < 0) return;
        sock.removeListener("data", onData);
        const status = head.slice(0, idx).split("\r\n")[0];
        if (!/^HTTP\/1\.[01] 200/.test(status)) {
          sock.destroy();
          return cb(new Error(`proxy refused: ${status}`));
        }
        const secure = tls.connect({ socket: sock, servername: opts.host }, () =>
          cb(null, secure)
        );
        secure.once("error", cb);
      };
      sock.once("error", cb);
      sock.on("data", onData);
    },
  });
}

const AGENTS = new Map();
let activeProxy = PROXIES[0] || "";

/**
 * Every byte that leaves through the proxy is paid for. These counters make a
 * turn's real cost visible in host.log instead of guessing from prompt sizes.
 */
const transfer = { sent: 0, received: 0, requests: 0, retries: 0 };

function kb(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(2)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${v} B`;
}

function agentFor(proxy) {
  const key = proxy || "";
  let agent = AGENTS.get(key);
  if (!agent) {
    agent = key ? proxyAgent(key) : new https.Agent({ keepAlive: true });
    AGENTS.set(key, agent);
  }
  return agent;
}

/** Walk the saved list. Infinall rate-limits per exit, so the next host is the
 *  cheapest retry there is. */
function rotateProxy() {
  if (PROXIES.length < 2) return activeProxy;
  const at = PROXIES.indexOf(activeProxy);
  activeProxy = PROXIES[(at + 1) % PROXIES.length];
  log(`egress -> ${activeProxy.replace(/\/\/[^@]*@/, "//***@")}`);
  return activeProxy;
}

/** Raw https request → IncomingMessage (stream). */
function raw(url, { method = "GET", headers = {}, body = null, proxy, timeout = 45000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload =
      body == null
        ? null
        : Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method,
        headers: {
          ...headers,
          ...(payload ? { "Content-Length": payload.length } : {}),
        },
        agent: agentFor(proxy === undefined ? activeProxy : proxy),
        timeout,
      },
      (res) => resolve(res)
    );
    // Counted here, not in the response callback: a request that the proxy
    // refuses still spent its upload, and retries are exactly what we measure.
    transfer.requests += 1;
    transfer.sent += payload ? payload.length : 0;
    req.on("timeout", () => req.destroy(new Error("infinall request timed out")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function bodyOf(res) {
  const chunks = [];
  for await (const c of res) {
    transfer.received += c.length;
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function jsonOf(url, opts) {
  const res = await raw(url, opts);
  const buf = await bodyOf(res);
  let json = null;
  try {
    json = JSON.parse(buf.toString("utf8"));
  } catch {
    json = null;
  }
  return { status: res.statusCode, json, text: buf.toString("utf8"), headers: res.headers };
}

// --------------------------------------------------------------------------- //
// account + access token
// --------------------------------------------------------------------------- //
function readState() {
  try {
    const text = fs.readFileSync(STATE_FILE, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function jwtExp(token) {
  try {
    const part = String(token).split(".")[1];
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return Number(payload.exp) * 1000 || 0;
  } catch {
    return 0;
  }
}

let cached = { token: "", exp: 0 };

/** Last successful memory state. Infinall's memory endpoint is flakier than
 *  chat, so a transient failure should not disable the switch or lose the
 *  on/off state the user already saw. */
let memoryCache = null;

/** Infinall rotates the refresh cookie on every refresh and revokes the old
 *  one, so the new value has to be written back or the session dies. */
function absorbCookies(setCookie) {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  let token = "";
  for (const line of list) {
    const match = /(?:^|,\s*)refresh_token=([^;]+)/.exec(String(line));
    if (match) token = match[1];
  }
  if (!token) return;
  const state = readState();
  if (!state || state?.cookies?.refresh_token === token) return;
  state.cookies = { ...(state.cookies || {}), refresh_token: token };
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    log("session cookie rotated and saved");
  } catch (err) {
    log("could not save the rotated cookie:", err?.message || err);
  }
}

async function accessToken(force = false) {
  if (!force && cached.token && Date.now() < cached.exp - 60000) return cached.token;

  const state = readState();
  const refresh = state?.cookies?.refresh_token;
  if (!refresh) throw new Error("No Infinall account. Generate one in the control center.");

  const r = await jsonOf(`${API}/auth/refresh`, {
    method: "POST",
    headers: {
      ...APP_HEADERS,
      Referer: `${APP}/`,
      Cookie: `refresh_token=${refresh}`,
    },
  });

  const token = r.json?.data?.accessToken;
  if (!token) {
    const reason = String(r.json?.message || "").toLowerCase();
    throw new Error(
      reason.includes("revoked")
        ? "The Infinall session was revoked. Generate a new account."
        : `Infinall session refresh failed (${r.status}). Generate a new account.`
    );
  }
  absorbCookies(r.headers?.["set-cookie"]);
  cached = { token, exp: jwtExp(token) || Date.now() + 10 * 60 * 1000 };
  return token;
}

async function authedJson(url, opts = {}) {
  let token = await accessToken();
  let r = await jsonOf(url, {
    ...opts,
    headers: { ...APP_HEADERS, ...(opts.headers || {}), Authorization: `Bearer ${token}` },
  });
  if (r.status === 401) {
    token = await accessToken(true);
    r = await jsonOf(url, {
      ...opts,
      headers: { ...APP_HEADERS, ...(opts.headers || {}), Authorization: `Bearer ${token}` },
    });
  }
  return r;
}

/** Per-IP expensive limits are real; back off instead of failing the job. */
async function authedJsonRetry(url, opts = {}, tries = 3, onRetry) {
  let r = null;
  for (let n = 1; n <= tries; n++) {
    try {
      r = await authedJson(url, opts);
    } catch (err) {
      if (n >= tries) throw err;
      const wait = Math.min(15, 2 * n);
      rotateProxy();
      transfer.retries += 1;
      log(`request failed (${err?.message || err}) -> retrying in ${wait}s`);
      if (onRetry) onRetry({ attempt: n, tries, wait, status: 0 });
      await new Promise((done) => setTimeout(done, wait * 1000));
      continue;
    }
    if (r.status !== 429 && r.status < 500) return r;
    if (n >= tries) return r;
    const wait = Number(r.headers?.["retry-after"]) || Math.min(15, 2 * n);
    rotateProxy();
    transfer.retries += 1;
    log(`upstream ${r.status} -> waiting ${wait}s (attempt ${n}/${tries})`);
    if (onRetry) onRetry({ attempt: n, tries, wait, status: r.status });
    await new Promise((done) => setTimeout(done, Math.min(20000, wait * 1000)));
  }
  return r;
}

/** Memory is a small status read, not a chat turn. Try each saved exit in turn
 *  without moving the active chat egress or counting a chat retry. */
async function memoryRequest(url, opts = {}, tries = 3) {
  const at = Math.max(0, PROXIES.indexOf(activeProxy));
  let last = null;
  for (let n = 1; n <= tries; n++) {
    const proxy = PROXIES.length ? PROXIES[(at + n - 1) % PROXIES.length] : activeProxy;
    try {
      const r = await authedJson(url, { ...opts, proxy });
      if (r.status !== 429 && r.status < 500) return r;
      last = new Error(`memory answered ${r.status}`);
    } catch (err) {
      last = err;
    }
    if (n < tries) await new Promise((done) => setTimeout(done, 350 * n));
  }
  throw last || new Error("Memory did not answer.");
}

// multipart (no deps)
// --------------------------------------------------------------------------- //
function multipart(fields, files = []) {
  const boundary = "----freeclaude" + crypto.randomBytes(12).toString("hex");
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n`
      ),
      Buffer.from(String(value), "utf8"),
      Buffer.from("\r\n")
    );
  }
  for (const file of files) {
    const name = String(file.name || "file").replace(/["\r\n]/g, "_").slice(0, 120);
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.field || "files"}"; filename="${name}"\r\nContent-Type: ${file.type || "application/octet-stream"}\r\n\r\n`
      ),
      file.buffer,
      Buffer.from("\r\n")
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

// --------------------------------------------------------------------------- //
// chat runs
// --------------------------------------------------------------------------- //
function runHeaders(signal) {
  return signal ? { signal } : {};
}

/** Start a run and pump its event stream. onDelta({content|reasoning}), onMeta. */
async function pumpRun(runId, { onDelta, onStatus, onEvent, signal, proxy }) {
  let after = 0;
  let done = false;
  let idle = 0;
  const deadline = Date.now() + 15 * 60 * 1000;

  while (!done && Date.now() < deadline) {
    if (signal?.aborted) throw new Error("aborted");

    let res;
    try {
      res = await raw(`${CHAT}/api/runs/${runId}/events?after=${after}`, {
        proxy,
        headers: {
          ...APP_HEADERS,
          Accept: "text/event-stream",
          Authorization: `Bearer ${await accessToken()}`,
        },
      });
    } catch (err) {
      if (++idle > 6) throw err;
      await new Promise((r) => setTimeout(r, 800 * idle));
      continue;
    }

    if (res.statusCode === 401) {
      await accessToken(true);
      res.resume();
      continue;
    }
    if (res.statusCode === 429 || res.statusCode >= 500) {
      const wait = Math.min(15, Number(res.headers["retry-after"]) || 4);
      res.resume();
      idle += 1;
      if (idle % 3 === 0) proxy = rotateProxy();
      transfer.retries += 1;
      log(`event stream ${res.statusCode} - retrying in ${wait}s`);
      if (idle > 12) throw new Error(`event stream kept answering ${res.statusCode}`);
      await new Promise((r) => setTimeout(r, wait * 1000 + 400));
      continue;
    }
    if (res.statusCode !== 200) {
      const text = (await bodyOf(res)).toString("utf8").slice(0, 200);
      throw new Error(`event stream ${res.statusCode}: ${text}`);
    }

    let buf = "";
    let advanced = false;

    for await (const chunk of res) {
      transfer.received += chunk.length;
      if (signal?.aborted) {
        res.destroy();
        throw new Error("aborted");
      }
      buf += chunk.toString("utf8");
      let cut;
      while ((cut = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, cut);
        buf = buf.slice(cut + 2);

        let id = null;
        const data = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("id:")) {
            const n = Number(line.slice(3).trim());
            if (Number.isFinite(n)) id = n;
          } else if (line.startsWith("data:")) {
            data.push(line.slice(5).replace(/^ /, ""));
          }
        }
        if (id !== null && id > after) {
          after = id;
          advanced = true;
        }
        if (!data.length) continue;
        const payload = data.join("\n");
        if (payload === "[DONE]") {
          done = true;
          continue;
        }

        let value;
        try {
          value = JSON.parse(payload);
        } catch {
          continue;
        }

        if (typeof value === "string") {
          onDelta({ content: value });
          continue;
        }
        if (!value || typeof value !== "object") continue;
        if (onEvent) onEvent(value);

        switch (value.type) {
          case "run_end":
            done = true;
            break;
          case "error":
            throw new Error(value.message || "Infinall stopped the reply.");
          case "thinking":
            if (value.text) onDelta({ reasoning: String(value.text) });
            break;
          case "status":
            if (value.message && onStatus) onStatus(String(value.message));
            break;
          case "model":
            if (onStatus) onStatus(`Routed to ${value.model}`);
            break;
          case "credits":
            if (onStatus) onStatus(`${value.used} credits`);
            break;
          default:
            break;
        }
      }
      if (done) break;
    }

    if (done) break;
    if (!advanced) {
      idle += 1;
      if (idle > 60) throw new Error("event stream stalled");
      await new Promise((r) => setTimeout(r, 500 + Math.min(4000, idle * 250)));
    } else {
      idle = 0;
    }
  }

  if (!done) throw new Error("Infinall run did not finish in time");
}

function logTurnBytes(meter) {
  log(
    `turn bytes: up ${kb(transfer.sent - meter.sent)} · ` +
      `down ${kb(transfer.received - meter.received)} · ` +
      `${transfer.requests - meter.requests} request(s) · ` +
      `${transfer.retries - meter.retries} retry(ies)`
  );
}

function sse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sseText(res, delta) {
  sse(res, {
    id: "chatcmpl-infinall",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "infinall",
    choices: [{ index: 0, delta, finish_reason: null }],
  });
}

function toolCallDelta(call, index) {
  return {
    index,
    id: `call_infinall_${Date.now()}_${index}`,
    type: "function",
    function: {
      name: call.name,
      arguments: JSON.stringify(call.arguments ?? {}),
    },
  };
}

/**
 * Infinall is text-only here, on purpose.
 *
 * The desktop host already turns an attached image into text (OCR) before the
 * turn reaches this bridge, so there is nothing to upload. The old path fetched
 * the image and posted it as a multipart file: up to 8 images of 12 MB each,
 * i.e. up to 96 MB of *paid proxy egress per message*. It is gone. If a caller
 * still sends an image part we say so in the prompt instead of downloading it.
 */
const IMAGE_PART_TYPES = new Set(["image_url", "input_image", "image"]);

function imageNote(message) {
  const parts = Array.isArray(message?.content) ? message.content : [];
  let count = 0;
  for (const part of parts) {
    if (IMAGE_PART_TYPES.has(part?.type)) count += 1;
  }
  return count
    ? `[${count} image attachment${count === 1 ? "" : "s"} omitted: this lane is text-only]`
    : "";
}

async function chatCompletions(body, res) {
  const meter = {
    sent: transfer.sent,
    received: transfer.received,
    requests: transfer.requests,
    retries: transfer.retries,
  };
  try {
    return await chatCompletionsInner(body, res);
  } finally {
    // Logged even when the turn fails: a refused or retried turn is exactly the
    // expensive case we want to see in host.log.
    logTurnBytes(meter);
  }
}

async function chatCompletionsInner(body, res) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const last = messages[messages.length - 1] || { role: "user", content: "" };
  const text = (m) =>
    typeof m?.content === "string"
      ? m.content
      : Array.isArray(m?.content)
      ? m.content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("")
      : "";

  const note = imageNote(last);

  // Infinall's chat API has no client-tool field, so tools are emulated the same
  // way the Capriole lane does it: a manifest in the turn, a <tool_call> parser
  // on the way back, and tool results folded into the history as text.
  const tools = functionTools(body.tools);
  const emulate =
    tools.length > 0 && (process.env.FREECLAUDE_TOOL_MODE ?? "emulate") !== "off";
  const system = messages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map(text)
    .join("\n\n");
  const hasToolOutput = messages.some((m) => m.role === "tool" || m.role === "function");
  const turn = buildTurn(messages, {
    // A competing "you are freeclaude code" persona makes Infinall's own
    // assistant reject the turn and answer "I have no access". On tool turns
    // the preamble is the only instruction the model needs.
    system: emulate ? "" : system,
    preamble: emulate ? buildUserToolPreamble(tools, { lean: true }) : "",
    reminder: emulate ? buildToolReminder() : "",
    // First turn: keep the contract beside the question. Later turns: move it
    // to the top so the model does not read a fresh manifest as an injection
    // sitting on top of its own tool output.
    fold: hasToolOutput ? "first" : "last",
  });
  const bodyText = turn.message.trim();
  const prompt = [bodyText, note].filter(Boolean).join("\n\n");
  const history = turn.history;
  const titleSource = text(last).trim() || bodyText;

  if (!prompt) throw new Error("empty message");

  const model = String(body.model || DEFAULT_MODEL);
  log(
    `chat ${model} · ${tools.length} tool(s) · emulate ${emulate ? "on" : "off"} · ` +
    `prompt ${prompt.length} chars · history ${history.length}`
  );
  const fields = {
    message: prompt,
    conversation_id: crypto.randomUUID(),
    model,
    history: JSON.stringify(history),
    user_seq: String(history.length),
    title: titleSource.replace(/\s+/g, " ").slice(0, 60) || "New chat",
    time_zone: "UTC",
  };
  const form = multipart(fields, []);

  const start = await authedJsonRetry(`${CHAT}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": form.contentType },
    body: form.body,
  }, 3);

  const runId = start.json?.run_id;
  if (!runId) {
    const message =
      start.json?.message || start.json?.error?.message || start.text?.slice(0, 200) || "no run id";
    throw new Error(`Infinall refused the run (${start.status}): ${message}`);
  }
  const runProxy = activeProxy;

  const streaming = body.stream !== false;

  if (!streaming) {
    let out = "";
    await pumpRun(runId, { proxy: runProxy, onDelta: (d) => (out += d.content || "") });
    const parsed = parseToolText(out, { enabled: emulate });
    const message = { role: "assistant", content: parsed.content };
    if (parsed.calls.length) {
      message.tool_calls = parsed.calls.map((call, index) => ({
        id: `call_infinall_${Date.now()}_${index}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
      }));
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-infinall",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message,
            finish_reason: parsed.calls.length ? "tool_calls" : "stop",
          },
        ],
      })
    );
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  sseText(res, { role: "assistant", content: "" });

  const parser = createToolParser({ enabled: emulate });
  let callIndex = 0;

  const emit = (deltas) => {
    for (const delta of deltas) {
      if (delta.type === "content") {
        if (delta.text) sseText(res, { content: delta.text });
      } else if (delta.type === "tool_call") {
        sseText(res, { tool_calls: [toolCallDelta(delta.call, callIndex)] });
        callIndex += 1;
      }
    }
  };

  await pumpRun(runId, {
    proxy: runProxy,
    onDelta: (d) => {
      if (d.content) emit(parser.push(d.content));
      else if (d.reasoning) sseText(res, { reasoning_content: d.reasoning });
    },
    onStatus: (message) => sse(res, { type: "status", message }),
  });
  emit(parser.end());

  sseText(res, {});
  sse(res, {
    id: "chatcmpl-infinall",
    object: "chat.completion.chunk",
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: callIndex > 0 ? "tool_calls" : "stop",
      },
    ],
  });
  res.write("data: [DONE]\n\n");
  res.end();
}

// --------------------------------------------------------------------------- //
// models
// --------------------------------------------------------------------------- //
let modelsCache = { at: 0, rows: null };

async function modelRows() {
  if (modelsCache.rows && Date.now() - modelsCache.at < CATALOG_TTL_MS) {
    return modelsCache.rows;
  }
  const saved = readCatalog("models.json");
  if (Array.isArray(saved) && saved.length) {
    modelsCache = { at: Date.now(), rows: saved };
    return saved;
  }
  try {
    const r = await authedJson(`${CHAT}/api/models`);
    const list = r.json?.models;
    if (Array.isArray(list) && list.length) {
      const rows = list.map((m) => ({
        id: String(m.id),
        name: String(m.name || m.id),
        provider: String(m.provider || "Infinall"),
        context_window: /glm/i.test(String(m.id)) ? 128000 : 200000,
        description: String(m.tag || ""),
        group: "main",
        available: m.locked !== true,
      }));
      modelsCache = { at: Date.now(), rows };
      writeCatalog("models.json", rows);
      return rows;
    }
  } catch (err) {
    log("models: falling back —", err.message);
  }
  const rows = FALLBACK_MODELS.map(([id, name, provider, context_window, description]) => ({
    id,
    name,
    provider,
    context_window,
    description,
    group: "main",
    available: true,
  }));
  modelsCache = { at: Date.now(), rows };
  return rows;
}

// --------------------------------------------------------------------------- //
// media generation (image / voice / video)
// --------------------------------------------------------------------------- //
function mediaExt(mime) {
  if (/png/i.test(mime)) return ".png";
  if (/jpe?g/i.test(mime)) return ".jpg";
  if (/webp/i.test(mime)) return ".webp";
  if (/gif/i.test(mime)) return ".gif";
  if (/mp3|mpeg/i.test(mime)) return ".mp3";
  if (/wav/i.test(mime)) return ".wav";
  if (/mp4/i.test(mime)) return ".mp4";
  return ".bin";
}

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".bin": "application/octet-stream",
};

async function saveMedia(buffer, mime) {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const name = `${Date.now()}-${crypto.randomBytes(5).toString("hex")}${mediaExt(mime)}`;
  fs.writeFileSync(path.join(MEDIA_DIR, name), buffer);
  MEDIA_FILES.set(name, mime || MIME_BY_EXT[path.extname(name)] || "application/octet-stream");
  return `/media/${name}`;
}

async function downloadAuthed(url) {
  if (url.startsWith("http")) {
    const r = await raw(url, { headers: { "User-Agent": UA } });
    if (r.statusCode !== 200) throw new Error(`download ${r.statusCode}`);
    const mime = r.headers["content-type"] || "application/octet-stream";
    return { buffer: await bodyOf(r), mime };
  }
  const target = url.startsWith("/api/v1/") ? APP + url : CHAT + url;
  const fetchBytes = async () =>
    raw(target, {
      headers: { ...APP_HEADERS, Authorization: `Bearer ${await accessToken()}` },
    });
  let r = await fetchBytes();
  if (r.statusCode === 401) {
    r.resume();
    await accessToken(true);
    r = await fetchBytes();
  }
  if (r.statusCode !== 200) {
    r.resume();
    throw new Error(`download ${r.statusCode}`);
  }
  return {
    buffer: await bodyOf(r),
    mime: r.headers["content-type"] || "application/octet-stream",
  };
}

function parseMediaFence(text) {
  const m = /```media\s*\n([\s\S]*?)\n```/.exec(String(text || ""));
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

const IMAGE_MODELS = [
  { id: "gpt-image-2.5-flare", name: "GPT Image 2.5 Flare", provider: "OpenAI", tag: "Newest, vivid ad creatives" },
  { id: "gpt-image-2.5-sunburst", name: "GPT Image 2.5 Sunburst", provider: "OpenAI", tag: "Newest, bright lifestyle look" },
  { id: "gpt-image-2", name: "GPT Image 2", provider: "OpenAI", tag: "Best overall, accurate text in images" },
  { id: "gpt-image-1.5", name: "GPT Image 1.5", provider: "OpenAI", tag: "Fast and reliable" },
  { id: "FLUX.2-pro", name: "FLUX.2 Pro", provider: "Black Forest Labs", tag: "Fastest, photoreal" },
];
const DEFAULT_IMAGE_MODEL = "gpt-image-2.5-flare";
let imageCache = { at: 0, rows: null };

async function imageModels() {
  if (imageCache.rows && Date.now() - imageCache.at < CATALOG_TTL_MS) return imageCache.rows;
  const saved = readCatalog("image-models.json");
  if (Array.isArray(saved) && saved.length) {
    imageCache = { at: Date.now(), rows: saved };
    return saved;
  }
  try {
    const r = await authedJson(`${CHAT}/api/create/models`);
    const rows = (r.json?.image || []).filter((row) => row && !row.locked);
    if (rows.length) {
      // The account's list can lag a release. Keep the newest known models in
      // the picker, and keep Flare as the default even on an older catalogue.
      const seen = new Set(rows.map((row) => row.id));
      for (const known of IMAGE_MODELS) {
        if (!seen.has(known.id)) rows.push(known);
      }
      imageCache = { at: Date.now(), rows };
      writeCatalog("image-models.json", rows);
      return rows;
    }
  } catch {
    /* fall through to the known list */
  }
  return IMAGE_MODELS;
}

let voiceCache = { at: 0, data: null };
async function voiceOptions() {
  if (voiceCache.data && Date.now() - voiceCache.at < CATALOG_TTL_MS) return voiceCache.data;
  const saved = readCatalog("voices.json");
  if (saved && Array.isArray(saved.voices) && saved.voices.length) {
    voiceCache = { at: Date.now(), data: saved };
    return saved;
  }
  const [caps, voices, languages, styles, lengths] = await Promise.all([
    authedJson(`${API}/audio/capabilities`),
    authedJson(`${API}/audio/voices`),
    authedJson(`${API}/audio/languages`),
    authedJson(`${API}/audio/styles`),
    authedJson(`${API}/audio/ad-lengths`),
  ]);
  const engines = (caps.json?.data?.models || []).filter(
    (row) => row && !String(row.id || "").startsWith("elevenlabs")
  );
  const allowed = new Set(engines.map((row) => row.id));
  const rows = (voices.json?.data || []).filter(
    (row) => row && allowed.has(row.engine)
  );
  if (!rows.length) throw new Error("Infinall did not return any free voices.");
  const data = {
    engines,
    voices: rows,
    languages: languages.json?.data || [],
    styles: styles.json?.data || [],
    adLengths: lengths.json?.data || [],
    defaultVoice: "en-US-Ava:DragonHDOmniLatestNeural",
    defaultEngine: "tts-dragon-omni",
  };
  voiceCache = { at: Date.now(), data };
  writeCatalog("voices.json", data);
  return data;
}

async function generateImage(payload, report = () => {}) {
  // Infinall occasionally accepts a run and then ends it before drawing. That
  // used to surface as a nameless failure, so start one fresh run and only
  // report the problem if the second run also comes back empty.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await imageRun(payload, report);
    } catch (err) {
      if (err?.code !== "NO_IMAGE" || attempt === 1) throw err;
      report({
        progress: 24,
        message: "Infinall ended the run before drawing. Starting a fresh run\u2026",
      });
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw new Error("Infinall did not return an image.");
}

async function imageRun(
  { prompt, model, aspect = "1:1", count = 1 },
  report = () => {}
) {
  const form = multipart({
    kind: "image",
    prompt,
    model: model || DEFAULT_IMAGE_MODEL,
    conversation_id: crypto.randomUUID(),
    user_seq: "0",
    title: prompt.replace(/\s+/g, " ").slice(0, 60),
    aspect,
    count: String(Math.max(1, Math.min(4, Number(count) || 1))),
    brand_id: "",
  });

  report({ progress: 20, message: "Sending the prompt to Infinall…" });
  const start = await authedJsonRetry(
    `${CHAT}/api/create`,
    {
      method: "POST",
      headers: { "Content-Type": form.contentType },
      body: form.body,
    },
    8,
    ({ attempt, tries, wait, status }) => {
      report({
        progress: 20,
        message: status === 429
          ? `Infinall is throttling this exit. Retrying in ${wait}s (attempt ${attempt + 1} of ${tries})…`
          : `Infinall did not answer (${status || "network"}). Retrying in ${wait}s (attempt ${attempt + 1} of ${tries})…`,
      });
    }
  );
  const runId = start.json?.run_id;
  if (!runId) {
    throw new Error(
      start.json?.message || start.text?.slice(0, 200) || `Infinall refused the image run (${start.status})`
    );
  }
  const imageProxy = activeProxy;

  report({ progress: 45, message: "Infinall accepted the run. Painting…" });

  let media = null;
  let lastText = "";
  let statusText = "";
  let runEnd = "";
  await pumpRun(runId, {
    proxy: imageProxy,
    onStatus: (message) => {
      statusText = String(message).slice(0, 160);
      report({ progress: 60, message: statusText });
    },
    onDelta: (d) => {
      if (!d.content) return;
      lastText += d.content;
      const block = parseMediaFence(lastText);
      if (block && (block.id || block.src) && !block.pending) {
        media = block;
      }
    },
    onEvent: (value) => {
      if (value?.type === "run_end") {
        runEnd = String(value.status || value.reason || "ended");
      }
      // The finished picture arrives as {"type":"replace","find":"…","with":"…"}.
      if (value?.type === "replace" && typeof value.with === "string") {
        const block = parseMediaFence(value.with);
        if (block && (block.id || block.src)) media = block;
      }
    },
  });

  if (!media) media = parseMediaFence(lastText);
  if (!media || (!media.id && !media.src)) {
    const detail = [lastText, statusText, runEnd && `run ${runEnd}`]
      .map((part) => String(part || "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join(" \u2014 ")
      .slice(0, 300);
    const error = new Error(
      detail
        ? `Infinall did not return an image: ${detail}`
        : "Infinall finished without returning an image."
    );
    error.code = "NO_IMAGE";
    throw error;
  }

  report({ progress: 90, message: "Downloading the finished PNG…" });
  const src = media.src || `/api/media/${media.id}`;
  const { buffer, mime } = await downloadAuthed(src);
  return saveMedia(buffer, media.mime || mime);
}

async function generateVoice(payload = {}, report = () => {}) {
  const text = String(payload.text || payload.prompt || "").trim().slice(0, 5000);
  if (!text) throw new Error("Write some text for the voice to read.");
  const voice = String(payload.voice || "en-US-Ava:DragonHDOmniLatestNeural");
  const engine =
    String(payload.engine || "").trim() ||
    (voice.includes("MAI-Voice") ? "tts-mai-voice-2" : "tts-dragon-omni");
  const body = { text, voice, engine };
  if (payload.emotion) body.emotion = String(payload.emotion);
  if (payload.style) body.style = String(payload.style);
  if (payload.language) body.language = String(payload.language);
  if (payload.adLength) body.adLength = String(payload.adLength);
  for (const key of ["speed", "pitch"]) {
    const value = Number(payload[key]);
    if (Number.isFinite(value) && value >= 0.5 && value <= 2) body[key] = value;
  }

  report({ progress: 30, message: "Sending the script to Infinall…" });
  const r = await authedJsonRetry(
    `${API}/audio/voice`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Referer: `${APP}/audio` },
      body,
    },
    6,
    ({ attempt, tries, wait, status }) => {
      report({
        progress: 30,
        message: `Infinall is throttling this exit (${status || "network"}). Retrying in ${wait}s (attempt ${attempt + 1} of ${tries})…`,
      });
    }
  );
  const asset = r.json?.data?.assets?.[0];
  if (!asset?.url) {
    throw new Error(
      r.json?.message || r.text?.slice(0, 200) || `voice failed (${r.status})`
    );
  }
  report({ progress: 75, message: `Downloading ${asset.voiceName || "the voice"}…` });
  const { buffer, mime } = await downloadAuthed(asset.url);
  const url = await saveMedia(buffer, asset.mimeType || mime);
  return { url, asset };
}

async function startJob(kind, payload) {
  const id = crypto.randomBytes(8).toString("hex");
  const startedAt = Date.now();
  MEDIA.set(id, {
    status: "queued",
    progress: 5,
    message: "Starting…",
    startedAt,
    elapsed: 0,
  });

  const patch = (next) => {
    const job = MEDIA.get(id);
    if (!job) return;
    MEDIA.set(id, { ...job, ...next, elapsed: Math.round((Date.now() - startedAt) / 1000) });
  };

  const tick = async () => {
    const beat = setInterval(() => {
      const job = MEDIA.get(id);
      if (!job || job.status !== "rendering") return;
      MEDIA.set(id, {
        ...job,
        progress: Math.min(88, (Number(job.progress) || 10) + 1),
        elapsed: Math.round((Date.now() - startedAt) / 1000),
      });
    }, 2000);

    try {
      patch({ status: "rendering", progress: 10, message: kind === "image" ? "Preparing the image…" : "Preparing the voice…" });
      let url;
      let extra = {};
      if (kind === "image") {
        url = await generateImage(payload, patch);
      } else if (kind === "voice") {
        const result = await generateVoice(payload, patch);
        url = result.url;
        extra = {
          voiceName: result.asset.voiceName || "",
          model: result.asset.model || "",
          style: result.asset.style || "",
          language: result.asset.language || "",
        };
      } else if (kind === "video") {
        throw new Error("Video generation is not offered in freeclaude.");
      } else {
        throw new Error(`Unsupported kind: ${kind}`);
      }
      clearInterval(beat);
      patch({
        status: "ready",
        progress: 100,
        message: "Ready",
        url,
        ...(kind === "image" ? { imageUrl: url } : { audioUrl: url }),
        ...extra,
      });
    } catch (err) {
      clearInterval(beat);
      const message = String(err?.message || err).replace(/\s+/g, " ").slice(0, 300);
      patch({ status: "failed", progress: 0, message, error: message });
    }
  };

  tick();
  return id;
}

// --------------------------------------------------------------------------- //
// server
// --------------------------------------------------------------------------- //
// The desktop page is served from the host port, so the Create tab calls this
// bridge cross-origin. The listener is loopback-only; credentials never ride
// on these requests.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    ...CORS,
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024 * 1024) throw new Error("body too large");
    chunks.push(c);
  }
  const buf = Buffer.concat(chunks);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    return {};
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const route = url.pathname;

  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS);
      return res.end();
    }

    if (req.method === "GET" && (route === "/health" || route === "/")) {
      const state = readState();
      return sendJson(res, 200, {
        ok: true,
        lane: "infinall",
        account: state?.email || null,
        media: true,
        proxies: PROXIES.length,
        proxy: activeProxy ? activeProxy.replace(/\/\/[^@]*@/, "//***@") : null,
        accounts: state?.email ? 1 : 0,
        version: 2,
      });
    }

    if (req.method === "GET" && route === "/v1/models") {
      const data = await modelRows();
      return sendJson(res, 200, { object: "list", data });
    }

    if (req.method === "GET" && route === "/account") {
      const state = readState();
      if (!state) return sendJson(res, 200, { ok: false, account: null });
      let plan = null;
      try {
        const me = await authedJson(`${API}/users/me`);
        plan = me.json?.data?.plan || null;
      } catch {
        plan = null;
      }
      return sendJson(res, 200, {
        ok: true,
        account: {
          email: state.email || null,
          userId: state.userId || null,
          createdAt: state.createdAt || null,
          plan,
        },
      });
    }

    if (req.method === "POST" && route === "/v1/chat/completions") {
      const body = await readBody(req);
      await chatCompletions(body, res);
      return;
    }

    if (req.method === "GET" && route === "/create/models") {
      return sendJson(res, 200, {
        images: await imageModels(),
        default: DEFAULT_IMAGE_MODEL,
      });
    }

    if (req.method === "GET" && route === "/voice/options") {
      try {
        const data = await voiceOptions();
        return sendJson(res, 200, { ok: true, ...data });
      } catch (err) {
        return sendJson(res, 502, {
          ok: false,
          error: err?.message || "Infinall did not answer with the voice list.",
        });
      }
    }

    if (req.method === "POST" && route === "/voice") {
      const body = await readBody(req);
      try {
        const result = await generateVoice(body, () => {});
        return sendJson(res, 200, {
          ok: true,
          url: result.url,
          voiceName: result.asset.voiceName || "",
          model: result.asset.model || "",
          style: result.asset.style || "",
          language: result.asset.language || "",
          id: result.asset.id || "",
        });
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: err?.message || "The voice did not render." });
      }
    }

    if (req.method === "GET" && route === "/memory") {
      // The switch is a status light, not a gate. Infinall rate-limits this
      // route much harder than chat, so a 429 must not disable the control or
      // claim memory is unavailable. Fall back to the last known state, or the
      // upstream default of "on", and mark the answer stale.
      try {
        const r = await memoryRequest(`${CHAT}/api/memory`, { timeout: 15000 }, 2);
        if (r.status >= 400) throw new Error(`memory answered ${r.status}`);
        const data = r.json || {};
        memoryCache = {
          enabled: Boolean(data.enabled),
          memories: Array.isArray(data.memories) ? data.memories.length : 0,
          categories: data.categories || [],
        };
        return sendJson(res, 200, { ok: true, ...memoryCache });
      } catch (err) {
        const reason = /429/.test(String(err?.message)) ? "rate limited" : err?.message || "no answer";
        log(`memory read ${reason}; using remembered state`);
        const state = memoryCache || { enabled: true, memories: 0, categories: [] };
        return sendJson(res, 200, { ok: true, ...state, stale: true, warning: reason });
      }
    }

    if (req.method === "PATCH" && route === "/memory") {
      const body = await readBody(req);
      try {
        const r = await memoryRequest(
          `${CHAT}/api/settings`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: { memory_enabled: Boolean(body.enabled) },
            timeout: 15000,
          },
          3
        );
        if (r.status >= 400) {
          throw new Error(r.json?.message || `settings answered ${r.status}`);
        }
        const enabled = Boolean(r.json?.memory_enabled ?? body.enabled);
        memoryCache = { ...(memoryCache || { memories: 0, categories: [] }), enabled };
        return sendJson(res, 200, { ok: true, enabled });
      } catch (err) {
        const reason = /429/.test(String(err?.message))
          ? "Infinall is rate limiting memory changes; try again in a moment."
          : err?.message || "Memory could not be changed.";
        log(`memory update failed: ${reason}`);
        return sendJson(res, 502, { ok: false, error: reason });
      }
    }

    if (req.method === "POST" && route === "/create") {
      const body = await readBody(req);
      const kind = String(body.kind || "image").toLowerCase();
      const prompt = String(body.prompt || body.text || "").trim();
      if (!prompt) return sendJson(res, 400, { error: "A prompt is required." });
      const id = await startJob(kind, body);
      return sendJson(res, 200, { statusUrl: `/jobs/${id}`, jobId: id });
    }

    if (req.method === "GET" && route.startsWith("/jobs/")) {
      const id = route.slice("/jobs/".length);
      const job = MEDIA.get(id);
      if (!job) return sendJson(res, 404, { error: "Unknown job." });
      return sendJson(res, 200, job);
    }

    if (req.method === "GET" && route.startsWith("/media/")) {
      const name = route.slice("/media/".length);
      if (!name || /[/\\]/.test(name) || name.startsWith(".")) {
        return sendJson(res, 404, { error: "Unknown media." });
      }
      const file = path.join(MEDIA_DIR, name);
      let bytes;
      try {
        bytes = fs.readFileSync(file);
      } catch {
        return sendJson(res, 404, { error: "Unknown media." });
      }
      const mime =
        MEDIA_FILES.get(name) ||
        MIME_BY_EXT[path.extname(name)] ||
        "application/octet-stream";
      res.writeHead(200, {
        "Content-Type": mime,
        "Content-Length": bytes.length,
        "Cache-Control": "no-store",
        ...CORS,
      });
      return res.end(bytes);
    }

    if (req.method === "GET" && route === "/__bridge/state") {
      const state = readState();
      return sendJson(res, 200, {
        accounts: state
          ? [{ email: state.email || "", status: "ready", error: null }]
          : [],
        usage: { recent: [] },
      });
    }

    sendJson(res, 404, { error: `Unknown route: ${route}` });
  } catch (err) {
    log("request failed:", err?.message || err);
    if (!res.headersSent) sendJson(res, 500, { error: err?.message || String(err) });
    else {
      try {
        sse(res, { error: { message: err?.message || String(err), code: "infinall" } });
        res.write("data: [DONE]\n\n");
        res.end();
      } catch {
        /* ignore */
      }
    }
  }
});

server.listen(PORT, HOST, () => {
  const state = readState();
  log(`listening on ${HOST}:${PORT}`);
  log(state?.email ? `account: ${state.email}` : "no account yet — generate one in the control center");
  if (PROXIES.length) log(`egress: ${PROXIES.length} prox${PROXIES.length === 1 ? "y" : "ies"} from the saved route`);
  else log("egress: this PC");
});
