#!/usr/bin/env node
/**
 * APIModels bridge — OpenAI-compatible lane for the freeclaude desktop host.
 *
 * Left side (what chat_server.py talks to):
 *   GET  /health
 *   GET  /v1/models
 *   POST /v1/chat/completions        (stream: true and false)
 *   GET  /account
 *   GET  /__bridge/state
 *
 * Right side (APIModels):
 *   GET  https://api.apimodels.app/v1/models
 *   POST https://api.apimodels.app/v1/chat/completions
 *
 * The account rows (with their sk_ API keys) are written by signup.js in
 * %LOCALAPPDATA%\freeclaude\apimodels\state\accounts.jsonl. The file is
 * re-read when it changes, so a freshly minted key works without a restart.
 * A key that answers 401/403/402 is skipped for the rest of this process and
 * the next saved account is tried.
 *
 * No dependencies. Node 18+.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.APIMODELS_PORT || 8800);
const HOST = "127.0.0.1";
const API_BASE = String(process.env.APIMODELS_API_BASE || "https://api.apimodels.app/v1").replace(/\/+$/, "");
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

const STATE_DIR =
  process.env.APIMODELS_STATE_DIR ||
  path.join(process.env.LOCALAPPDATA || process.cwd(), "freeclaude", "apimodels");
const ACCOUNTS = path.join(STATE_DIR, "state", "accounts.jsonl");

const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const CHAT_TIMEOUT_MS = 10 * 60 * 1000;
const CATALOG_TIMEOUT_MS = 20_000;

// Featured in the chat picker. Cheap models first: the starter credit is only
// $0.20, so the automatic default should not burn it on a premium model.
const PREFERRED_MODELS = [
  "claude-haiku-5-5",
  "gpt-6-luna",
  "deepseek-v4.1-flash",
  "gemini-3.8-flash",
  "qwen3.8-flash",
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "gpt-6.1-terra",
];

const DEFAULT_MODEL_ORDER = [
  ...PREFERRED_MODELS,
  "claude-fable-5",
  "glm-5.4",
  "gpt-6-astra",
  "gpt-6-sol",
  "grok-4.7",
  "minimax-m4",
  "qwen3.8-max",
];

const FALLBACK_MODELS = [
  "claude-haiku-5-5",
  "gpt-6-luna",
  "deepseek-v4.1-flash",
  "gemini-3.8-flash",
  "qwen3.8-flash",
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "gpt-6.1-terra",
  "claude-fable-5",
  "glm-5.4",
  "gpt-6-astra",
  "grok-4.7",
  "minimax-m4",
  "qwen3.8-max",
];

function log(...parts) {
  process.stdout.write(`[apimodels] ${parts.join(" ")}\n`);
}

// --------------------------------------------------------------------------- //
// account pool
// --------------------------------------------------------------------------- //
// Keys that answered unauthorized / out of credit in this process. A fresh
// signup appends a row with a new key, so the bad key retires without
// poisoning the mailbox.
const badKeys = new Set();
let poolCache = { at: -1, pool: null };

const DEAD_STATUSES = new Set([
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
]);
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
let autoDeleteDead = /^(1|true|yes|on)$/i.test(
  String(process.env.APIMODELS_AUTO_DELETE_DEAD || "").trim(),
);

function sleepSync(ms) {
  Atomics.wait(sleepCell, 0, 0, ms);
}

function isDeadRow(row) {
  const status = String(row?.status || "").trim().toLowerCase();
  return Boolean(row?.deadAt) || DEAD_STATUSES.has(status);
}

function deadReasonOf(row, fallback = "dead") {
  return String(row?.deadReason || row?.message || row?.reason || fallback);
}

function rawAccountRows() {
  let text = "";
  try {
    text = fs.readFileSync(ACCOUNTS, "utf8");
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed);
      if (row && typeof row === "object") rows.push(row);
    } catch {
      /* ignore malformed line */
    }
  }
  return rows;
}

function writeAccountRows(rows) {
  fs.mkdirSync(path.dirname(ACCOUNTS), { recursive: true });
  const temp = `${ACCOUNTS}.${process.pid}.${Date.now()}.tmp`;
  const body = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
  fs.writeFileSync(temp, body, "utf8");
  try {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        fs.renameSync(temp, ACCOUNTS);
        return;
      } catch (error) {
        if (attempt === 7) throw error;
        sleepSync(40 * (attempt + 1));
      }
    }
  } finally {
    try {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    } catch {
      /* temp already moved or unreadable */
    }
  }
}

function withAccountsLock(fn) {
  fs.mkdirSync(path.dirname(ACCOUNTS), { recursive: true });
  const lock = `${ACCOUNTS}.lock`;
  const deadline = Date.now() + 4000;
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lock, "wx");
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > 15000) {
          fs.unlinkSync(lock);
          continue;
        }
      } catch {
        /* lock disappeared between checks */
      }
      if (Date.now() >= deadline) throw new Error("account file is busy");
      sleepSync(40);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* already closed */
    }
    try {
      fs.unlinkSync(lock);
    } catch {
      /* already removed */
    }
  }
}

function retireAccount(email, reason) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) return;
  let outcome = "";
  try {
    withAccountsLock(() => {
      const rows = rawAccountRows();
      const latest = new Map();
      for (const row of rows) {
        const key = String(row.email || "").trim().toLowerCase();
        if (key) latest.set(key, row);
      }
      const current = latest.get(normalized);
      if (!current || isDeadRow(current)) return;
      const kept = rows.filter(
        (row) => String(row.email || "").trim().toLowerCase() !== normalized,
      );
      if (!autoDeleteDead) {
        kept.push({
          ...current,
          status: "dead",
          deadReason: reason,
          deadAt: new Date().toISOString(),
        });
      }
      writeAccountRows(kept);
      outcome = autoDeleteDead ? "deleted" : "marked";
    });
  } catch (error) {
    log(`could not retire ${normalized}: ${error?.message || error}`);
    return;
  }
  if (outcome === "deleted") log(`deleted dead account ${normalized} (${reason})`);
  if (outcome === "marked") log(`marked account ${normalized} dead (${reason})`);
}

function accountRows() {
  let stat;
  try {
    stat = fs.statSync(ACCOUNTS);
  } catch {
    return [];
  }
  if (poolCache.pool && stat.mtimeMs === poolCache.at) return poolCache.pool;
  let lines = [];
  try {
    lines = fs.readFileSync(ACCOUNTS, "utf8").split(/\r?\n/);
  } catch {
    lines = [];
  }
  const byEmail = new Map();
  for (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    let row;
    try {
      row = JSON.parse(text);
    } catch {
      continue;
    }
    if (!row || typeof row !== "object") continue;
    const email = String(row.email || "").trim().toLowerCase();
    const apiKey = String(row.apiKey || "").trim();
    if (!email || !apiKey) continue;
    byEmail.set(email, { ...row, email, apiKey });
  }
  const rows = [...byEmail.values()].sort((a, b) =>
    String(b.savedAt || b.createdAt || "").localeCompare(String(a.savedAt || a.createdAt || "")),
  );
  poolCache = { at: stat.mtimeMs, pool: rows };
  return rows;
}

function readPool() {
  const envKey = String(process.env.APIMODELS_API_KEY || "").trim();
  if (envKey) {
    const row = {
      email: String(process.env.APIMODELS_EMAIL || "env"),
      apiKey: envKey,
      status: "active",
      savedAt: "",
    };
    return {
      rows: [row],
      usable: badKeys.has(envKey) ? [] : [row],
    };
  }
  const rows = accountRows();
  const usable = rows.filter(
    (row) =>
      !isDeadRow(row) &&
      String(row.status || "active") === "active" &&
      !badKeys.has(String(row.apiKey)),
  );
  return { rows, usable };
}

function markBad(account, reason = "unauthorized") {
  const key = String(account?.apiKey || "");
  if (key) badKeys.add(key);
  poolCache = { at: -1, pool: null };
  const email = String(account?.email || "").trim().toLowerCase();
  if (email) retireAccount(email, reason);
  log(`account ${account?.email || "?"} retired (${reason})`);
}

class UpstreamError extends Error {
  constructor(status, message, upstreamStatus = status) {
    super(message);
    this.status = status;
    this.upstreamStatus = upstreamStatus;
  }
}

function extractError(text) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    const detail = parsed?.error?.message || parsed?.error || parsed?.message || parsed?.detail;
    if (typeof detail === "string" && detail) return detail;
    if (detail && typeof detail === "object") return JSON.stringify(detail).slice(0, 300);
  } catch {
    /* not JSON */
  }
  return raw.replace(/\s+/g, " ").slice(0, 300);
}

// --------------------------------------------------------------------------- //
// model catalog
// --------------------------------------------------------------------------- //
function providerFor(id) {
  const text = String(id || "").toLowerCase();
  if (text.startsWith("claude")) return "Anthropic";
  if (text.startsWith("gpt") || text.startsWith("o1") || text.startsWith("o3") || text.startsWith("o4")) return "OpenAI";
  if (text.startsWith("gemini")) return "Google";
  if (text.startsWith("deepseek")) return "DeepSeek";
  if (text.startsWith("grok")) return "xAI";
  if (text.startsWith("qwen")) return "Alibaba";
  if (text.startsWith("glm")) return "Z.ai";
  if (text.startsWith("minimax")) return "MiniMax";
  if (text.startsWith("kimi") || text.startsWith("moonshot")) return "Moonshot";
  if (text.startsWith("mistral") || text.startsWith("mixtral")) return "Mistral";
  if (text.startsWith("llama") || text.startsWith("meta")) return "Meta";
  return "APIModels";
}

function shapeModel(entry) {
  const id = String(entry?.id || "").trim();
  if (!id) return null;
  const vendor = providerFor(id);
  const from = Number(entry?.pricing?.from);
  const description = Number.isFinite(from) && from > 0
    ? `$${from.toFixed(from < 0.1 ? 3 : 2)} / 1M input tokens`
    : "";
  return {
    id,
    object: "model",
    name: id,
    owned_by: vendor,
    vendor,
    context_window: Number(entry?.context_window || entry?.context || entry?.context_length) || 0,
    description,
    mode: /thinking|reasoning/i.test(id) ? "thinking" : "fast",
    group: PREFERRED_MODELS.includes(id) ? "main" : "",
    available: true,
    auth: entry?.async === true ? "async" : "sync",
  };
}

let catalogCache = { at: 0, rows: null, ttl: CATALOG_TTL_MS };

function fallbackRows() {
  return FALLBACK_MODELS.map((id) =>
    shapeModel({ id, pricing: { from: 0 } }),
  );
}

function isChatModel(entry) {
  if (!entry || typeof entry !== "object") return false;
  const endpoint = String(entry.endpoint || "");
  const modality = String(entry.modality || "").toLowerCase();
  if (endpoint && endpoint !== "/v1/chat/completions") return false;
  if (modality && modality !== "chat") return false;
  return Boolean(String(entry.id || "").trim());
}

async function modelRows() {
  if (catalogCache.rows && Date.now() - catalogCache.at < catalogCache.ttl) {
    return catalogCache.rows;
  }
  try {
    const pool = readPool();
    const headers = { Accept: "application/json", "User-Agent": UA };
    if (pool.usable.length) headers.Authorization = `Bearer ${pool.usable[0].apiKey}`;
    const res = await fetch(`${API_BASE}/models`, {
      headers,
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    const rows = [];
    const seen = new Set();
    for (const entry of Array.isArray(payload?.data) ? payload.data : []) {
      if (!isChatModel(entry)) continue;
      const row = shapeModel(entry);
      if (!row || seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
    if (rows.length) {
      catalogCache = { at: Date.now(), rows, ttl: CATALOG_TTL_MS };
      return rows;
    }
    throw new Error("catalog was empty");
  } catch (error) {
    log(`catalog read failed: ${error?.message || error}`);
  }
  if (catalogCache.rows) return catalogCache.rows;
  const rows = fallbackRows();
  catalogCache = { at: Date.now(), rows, ttl: 60_000 };
  return rows;
}

function defaultModel(rows) {
  for (const wanted of DEFAULT_MODEL_ORDER) {
    const hit = rows.find((row) => row.id === wanted && row.available !== false);
    if (hit) return hit.id;
  }
  return rows.find((row) => row.available !== false)?.id || FALLBACK_MODELS[0];
}

function resolveModel(wanted, rows) {
  const value = String(wanted || "").trim();
  if (!value || value === "auto" || value === "apimodels") return defaultModel(rows);
  const exact = rows.find((row) => row.id === value);
  if (exact) return exact.id;
  const ci = rows.find((row) => row.id.toLowerCase() === value.toLowerCase());
  if (ci) return ci.id;
  return value;
}

// --------------------------------------------------------------------------- //
// HTTP plumbing
// --------------------------------------------------------------------------- //
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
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

function sseWrite(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024 * 1024) throw new UpstreamError(413, "body too large");
    chunks.push(chunk);
  }
  const buf = Buffer.concat(chunks);
  if (!buf.length) return {};
  try {
    const parsed = JSON.parse(buf.toString("utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    throw new UpstreamError(400, "The request body was not valid JSON.");
  }
}

function relayJsonAsSse(res, json, model) {
  if (json?.error) {
    throw new UpstreamError(502, extractError(JSON.stringify(json)) || "APIModels refused the turn.");
  }
  const message = json?.choices?.[0]?.message || {};
  const finish = json?.choices?.[0]?.finish_reason || "stop";
  const base = {
    id: json?.id || "chatcmpl-apimodels",
    object: "chat.completion.chunk",
    created: json?.created || Math.floor(Date.now() / 1000),
    model: json?.model || model,
  };
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    ...CORS,
  });
  const delta = {};
  if (message.content) delta.content = String(message.content);
  if (message.reasoning_content) delta.reasoning_content = String(message.reasoning_content);
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
    delta.tool_calls = message.tool_calls.map((call, index) => ({
      index,
      id: call.id || `call_apimodels_${index}`,
      type: "function",
      function: {
        name: call.function?.name || call.name || "",
        arguments:
          typeof call.function?.arguments === "string"
            ? call.function.arguments
            : JSON.stringify(call.function?.arguments ?? call.arguments ?? {}),
      },
    }));
  }
  sseWrite(res, { ...base, choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] });
  sseWrite(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
  if (json?.usage) sseWrite(res, { ...base, choices: [], usage: json.usage });
  res.write("data: [DONE]\n\n");
  res.end();
}

async function chatCompletions(req, body, res) {
  const pool = readPool();
  if (!pool.usable.length) {
    throw new UpstreamError(401, "No usable APIModels account yet. Create one in the APIModels tab.");
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) throw new UpstreamError(400, "No messages were sent.");

  const rows = await modelRows();
  const model = resolveModel(body.model, rows);
  const payload = { ...body, model };
  const streaming = body.stream !== false;

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  let lastError = null;
  const candidates = [...pool.usable];
  for (const account of candidates) {
    if (controller.signal.aborted) throw new UpstreamError(499, "The request was cancelled.");
    log(`chat ${model} via ${account.email} (${streaming ? "stream" : "json"}, ${messages.length} message(s))`);
    const timeout = AbortSignal.timeout(CHAT_TIMEOUT_MS);
    const signal = typeof AbortSignal.any === "function"
      ? AbortSignal.any([controller.signal, timeout])
      : controller.signal;
    let upstream;
    try {
      upstream = await fetch(`${API_BASE}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${account.apiKey}`,
          "Content-Type": "application/json",
          Accept: streaming ? "text/event-stream, application/json" : "application/json",
          "User-Agent": UA,
        },
        body: JSON.stringify(payload),
        signal,
      });
    } catch (error) {
      if (controller.signal.aborted) throw new UpstreamError(499, "The request was cancelled.");
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new UpstreamError(504, "APIModels did not answer in time.");
      }
      throw new UpstreamError(502, `Could not reach APIModels: ${error?.message || error}`);
    }

    if (upstream.status === 401 || upstream.status === 403 || upstream.status === 402) {
      const detail = await upstream.text().catch(() => "");
      const why = extractError(detail) || `HTTP ${upstream.status}`;
      markBad(account, upstream.status === 402 ? "out of credit" : "unauthorized");
      lastError = new UpstreamError(
        upstream.status === 402 ? 402 : 401,
        `APIModels rejected ${account.email}: ${why}`,
        upstream.status,
      );
      continue;
    }

    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => "");
      const status = upstream.status >= 500 ? 502 : upstream.status;
      throw new UpstreamError(
        status,
        `APIModels ${upstream.status}: ${extractError(detail) || detail.slice(0, 220) || "request failed"}`,
        upstream.status,
      );
    }

    const contentType = String(upstream.headers.get("content-type") || "").toLowerCase();
    if (!streaming) {
      const text = await upstream.text();
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        ...CORS,
      });
      res.end(text || "{}");
      return;
    }

    if (!contentType.includes("text/event-stream")) {
      const text = await upstream.text();
      let parsed;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        throw new UpstreamError(502, `APIModels answered without a stream: ${text.slice(0, 180)}`);
      }
      relayJsonAsSse(res, parsed, model);
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      ...CORS,
    });
    const reader = upstream.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        log(`stream broke: ${error?.message || error}`);
        try {
          sseWrite(res, {
            error: {
              message: `APIModels stream stopped: ${error?.message || error}`,
              type: "upstream_error",
              code: "apimodels_stream",
            },
          });
          res.write("data: [DONE]\n\n");
        } catch {
          /* client already gone */
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* already closed */
      }
    }
    try {
      res.end();
    } catch {
      /* already closed */
    }
    return;
  }

  throw lastError || new UpstreamError(401, "No usable APIModels account answered.");
}

// --------------------------------------------------------------------------- //
// server
// --------------------------------------------------------------------------- //
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const route = url.pathname;

  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS);
      return res.end();
    }

    if (req.method === "POST" && route === "/__bridge/config") {
      const body = await readBody(req);
      if (typeof body.autoDeleteDead === "boolean") autoDeleteDead = body.autoDeleteDead;
      return sendJson(res, 200, { ok: true, autoDeleteDead });
    }

    if (req.method === "GET" && (route === "/health" || route === "/")) {
      const pool = readPool();
      const chosen = pool.usable[0] || null;
      return sendJson(res, 200, {
        ok: Boolean(chosen),
        lane: "apimodels",
        account: chosen ? chosen.email : null,
        accounts: pool.rows.length,
        status: chosen ? String(chosen.status || "active") : null,
        version: 1,
      });
    }

    if (req.method === "GET" && route === "/v1/models") {
      const rows = await modelRows();
      return sendJson(res, 200, { object: "list", data: rows });
    }

    if (req.method === "GET" && route === "/account") {
      const pool = readPool();
      const chosen = pool.usable[0] || null;
      if (!chosen) return sendJson(res, 200, { ok: false, account: null });
      return sendJson(res, 200, {
        ok: true,
        account: {
          email: chosen.email || null,
          userId: chosen.userId ?? null,
          status: String(chosen.status || "active"),
          credits: chosen.credits ?? null,
          bonus: chosen.bonus ?? null,
          keyName: chosen.keyName || null,
          createdAt: chosen.createdAt || null,
        },
      });
    }

    if (req.method === "GET" && route === "/__bridge/state") {
      const pool = readPool();
      const accounts = pool.rows.map((row) => {
        const dead = isDeadRow(row);
        const bad = badKeys.has(String(row.apiKey)) || dead;
        return {
          email: String(row.email || ""),
          status: bad ? "bad" : String(row.status || "active"),
          error: bad
            ? dead
              ? deadReasonOf(row, "dead")
              : "unauthorized"
            : null,
          credits: row.credits ?? null,
          savedAt: row.savedAt || row.createdAt || null,
        };
      });
      return sendJson(res, 200, {
        accounts,
        autoDeleteDead,
        usage: { recent: [] },
      });
    }

    if (req.method === "POST" && route === "/v1/chat/completions") {
      const body = await readBody(req);
      await chatCompletions(req, body, res);
      return;
    }

    sendJson(res, 404, { error: `Unknown route: ${route}` });
  } catch (error) {
    const message = error?.message || String(error);
    if (error?.status !== 499) log("request failed:", message);
    if (!res.headersSent) {
      const status = Number(error?.status) >= 400 && Number(error?.status) < 600 ? Number(error.status) : 500;
      sendJson(res, status, {
        error: {
          message,
          type: error?.status === 401 ? "authentication_error" : "upstream_error",
          code: "apimodels",
        },
      });
    } else {
      try {
        sseWrite(res, { error: { message, type: "upstream_error", code: "apimodels" } });
        res.write("data: [DONE]\n\n");
        res.end();
      } catch {
        /* the client is gone */
      }
    }
  }
});

server.listen(PORT, HOST, () => {
  const pool = readPool();
  log(`listening on ${HOST}:${PORT}`);
  log(pool.usable.length
    ? `account: ${pool.usable[0].email} (${pool.rows.length} saved)`
    : "no usable account yet - create one in the APIModels tab");
});
