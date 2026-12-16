#!/usr/bin/env node
/**
 * GPTree bridge — OpenAI-compatible lane for the freeclaude desktop host.
 *
 * Left side (what chat_server.py talks to):
 *   GET  /health
 *   GET  /v1/models
 *   POST /v1/chat/completions        (stream: true and false)
 *   GET  /account
 *   GET  /__bridge/state
 *
 * Right side (GPTree):
 *   GET  https://gp-tree.com/api/providers                  -> model catalog
 *   POST https://gp-tree.com/api/personas                   -> persona (system prompt)
 *   POST https://gp-tree.com/api/conversations              -> conversation
 *   POST https://gp-tree.com/api/messages/generate          -> SSE
 *
 * The desktop host holds the account token written by the signup lane in
 * %LOCALAPPDATA%\freeclaude\gptree\state\accounts.jsonl. It is re-read when the
 * file changes, so a freshly generated account works without a restart.
 *
 * GPTree has no client-tool field, so tools are emulated the same way the
 * Infinall lane does it: a manifest in the turn and a <tool_call> parser on the
 * way back. The system prompt becomes a real GPTree persona, which is the only
 * place upstream reads instructions from.
 *
 * No dependencies. Node 18+.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { buildTurn } from "./render.mjs";

// --------------------------------------------------------------------------- //
// tool emulation
//
// GPTree's models reject the usual <tool_call> contract: the whole turn comes
// back as an empty stream. A plain JSON object survives untouched, so this lane
// speaks JSON instead of the XML block the other bridges use.
// --------------------------------------------------------------------------- //
function functionTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.filter(
    (tool) =>
      tool &&
      tool.type === "function" &&
      typeof tool.function?.name === "string" &&
      tool.function.name,
  );
}

function typeName(schema) {
  if (!schema || typeof schema !== "object") return "any";
  if (Array.isArray(schema.enum)) return schema.enum.slice(0, 4).map(String).join("|");
  if (schema.type === "array") return `${typeName(schema.items)}[]`;
  if (schema.type === "object" || schema.properties) return "object";
  return String(schema.type || "any");
}

function catalogText(list) {
  return list
    .map((tool) => {
      const fn = tool.function;
      const schema = fn.parameters;
      const properties = schema?.properties || {};
      const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
      const args = Object.entries(properties)
        .slice(0, 10)
        .map(([name, definition]) => `${name}${required.has(name) ? "" : "?"}: ${typeName(definition)}`)
        .join(", ");
      const summary = String(fn.description || "").replace(/\s+/g, " ").trim().slice(0, 140);
      return `${fn.name}(${args})${summary ? ` — ${summary}` : ""}`;
    })
    .join("\n");
}

function toolPreamble(tools) {
  const list = functionTools(tools);
  if (!list.length) return "";
  const example = list.find((tool) => tool.function.name === "bash") ?? list[0];
  const sample = { tool: example.function.name, arguments: { command: "dir" } };
  return [
    "Files on my PC are available and I can run commands here. When you need to act on this computer, reply with exactly one JSON object and stop:",
    '{"tool":"<name>","arguments":{...}}',
    "Example:",
    JSON.stringify(sample),
    'I will run it and send the output back as a message that begins "Output of <name>:". Then continue with the next step.',
    "One object per call. Do not wrap it in XML tags. After a call, stop and wait for the output.",
    "",
    "Tools:",
    catalogText(list),
  ].join("\n");
}

function toolReminder() {
  return '[tools] These run locally on this PC. If this request needs a file, folder, shell command, git, python, node, or the browser, reply with one JSON object {"tool":"<name>","arguments":{...}} now and stop.';
}

function stripFence(text) {
  return String(text || "").replace(/```(?:json)?\s*$/i, "").trimEnd();
}

function parseCall(raw) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const name = value.tool ?? value.name ?? value.function?.name;
  if (typeof name !== "string" || !name) return null;
  let args = value.arguments ?? value.args ?? value.input ?? value.function?.arguments ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      args = { value: args };
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) args = {};
  return { name, arguments: args };
}

/** Index just past the closing brace of the JSON object at the start of `text`. */
function objectEnd(text) {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

const START = /^\{\s*"tool"\s*:/;
const PARTIAL = '{"tool":';

function createJsonToolParser() {
  let buffer = "";
  let inCall = false;

  return {
    push(text) {
      buffer += text;
      const out = [];
      for (;;) {
        if (!inCall) {
          let at = -1;
          let hold = -1;
          for (let index = 0; index < buffer.length; index += 1) {
            if (buffer[index] !== "{") continue;
            const rest = buffer.slice(index);
            if (START.test(rest)) {
              at = index;
              break;
            }
            // A brace that is still growing into the marker must not be sent.
            if (rest.length < PARTIAL.length && PARTIAL.startsWith(rest)) {
              hold = index;
              break;
            }
          }
          if (at >= 0) {
            const before = stripFence(buffer.slice(0, at));
            if (before) out.push({ type: "content", text: before });
            buffer = buffer.slice(at);
            inCall = true;
            continue;
          }
          if (hold >= 0) {
            const before = buffer.slice(0, hold);
            if (before) out.push({ type: "content", text: before });
            buffer = buffer.slice(hold);
            break;
          }
          const tail = buffer.slice(-PARTIAL.length);
          const suspicious = PARTIAL.startsWith(tail) ? tail.length : 0;
          const emit = buffer.slice(0, buffer.length - suspicious);
          if (emit) out.push({ type: "content", text: emit });
          buffer = buffer.slice(buffer.length - suspicious);
          break;
        }

        const end = objectEnd(buffer);
        if (end === -1) break;
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end);
        inCall = false;
        const call = parseCall(raw);
        if (call) out.push({ type: "tool_call", call });
        else out.push({ type: "content", text: raw });
        buffer = buffer.replace(/^\s*```\s*/i, "");
      }
      return out;
    },
    end() {
      const out = [];
      if (inCall) {
        const call = parseCall(buffer);
        if (call) out.push({ type: "tool_call", call });
        else if (buffer) out.push({ type: "content", text: buffer });
      } else if (buffer) {
        out.push({ type: "content", text: buffer });
      }
      buffer = "";
      inCall = false;
      return out;
    },
  };
}

function parseToolText(text) {
  const parser = createJsonToolParser();
  const deltas = [...parser.push(text), ...parser.end()];
  return {
    content: deltas
      .filter((delta) => delta.type === "content")
      .map((delta) => delta.text)
      .join(""),
    calls: deltas.filter((delta) => delta.type === "tool_call").map((delta) => delta.call),
  };
}

// --------------------------------------------------------------------------- //
// config
// --------------------------------------------------------------------------- //
const PORT = Number(process.env.GPTREE_PORT || 8799);
const HOST = "127.0.0.1";
const BASE = String(process.env.GPTREE_BASE || "https://gp-tree.com").replace(/\/+$/, "");
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

const STATE_DIR =
  process.env.GPTREE_STATE_DIR ||
  path.join(process.env.LOCALAPPDATA || process.cwd(), "freeclaude", "gptree");
const ACCOUNTS = path.join(STATE_DIR, "state", "accounts.jsonl");
const PERSONAS = path.join(STATE_DIR, "state", "bridge-personas.json");

/**
 * Personalities are per-account; a token from another account invalidates the
 * cache, so the cache file stores the account it was built for.
 */
const PERSONA_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;

const DEFAULT_PREFERENCE = [
  "claude-sonnet-5-5",
  "gpt-6.1-terra",
  "claude-haiku-5-5",
  "claude-opus-5-5",
];

function log(...parts) {
  process.stdout.write(`[gptree] ${parts.join(" ")}\n`);
}

// --------------------------------------------------------------------------- //
// account token
// --------------------------------------------------------------------------- //
let tokenCache = { at: 0, token: "", email: "", userId: null, status: "", accounts: [] };
// Accounts that answered 401/403 in this process. A suspended account should
// not make the lane unusable when another one exists in the store.
const badAccounts = new Set();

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
  String(process.env.GPTREE_AUTO_DELETE_DEAD || "").trim(),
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

function markBadAccount(account, reason = "unauthorized") {
  const email = String(account?.email || "").trim().toLowerCase();
  if (email) badAccounts.add(email);
  tokenCache = { at: 0, token: "", email: "", userId: null, status: "", accounts: [] };
  if (email) retireAccount(email, reason);
}

function readAccount() {
  if (process.env.GPTREE_TOKEN) {
    return {
      token: process.env.GPTREE_TOKEN,
      email: process.env.GPTREE_EMAIL || "env",
      userId: null,
      status: "active",
      accounts: [{ email: process.env.GPTREE_EMAIL || "env", status: "active", error: null }],
    };
  }
  let stat;
  try {
    stat = fs.statSync(ACCOUNTS);
  } catch {
    return { token: "", email: "", userId: null, status: "", accounts: [] };
  }
  if (tokenCache.token && stat.mtimeMs <= tokenCache.at) return tokenCache;

  const rows = rawAccountRows();

  // The store is append-only: the newest row for an email wins. Prefer an
  // account that reached "active", otherwise take the freshest usable token.
  // Dead rows stay on disk only for review and are never sent upstream.
  const byEmail = new Map();
  for (const row of rows) {
    const email = String(row.email || "").trim().toLowerCase();
    if (!email || !row.apiToken) continue;
    byEmail.set(email, row);
  }
  const candidates = [...byEmail.values()].reverse();
  const usable = candidates.filter((row) => {
    const email = String(row.email || "").trim().toLowerCase();
    return !isDeadRow(row) && !badAccounts.has(email);
  });
  const active = usable.find((row) => String(row.status) === "active");
  const chosen = active || usable[0] || null;
  // The lane uses one account at a time, but the UI should count every
  // account saved in the store, not just the chosen one.
  const accounts = candidates.map((row) => {
    const email = String(row.email || "");
    const dead = isDeadRow(row);
    const bad = dead || badAccounts.has(email.toLowerCase());
    const reason = dead
      ? deadReasonOf(row, "dead")
      : badAccounts.has(email.toLowerCase())
        ? "unauthorized"
        : row.error
          ? String(row.error)
          : String(row.status || "") === "login_failed"
            ? "login failed"
            : null;
    return {
      email,
      status: bad ? "bad" : String(row.status || "ready"),
      error: reason,
    };
  });

  tokenCache = {
    at: stat.mtimeMs,
    token: chosen ? String(chosen.apiToken) : "",
    email: chosen ? String(chosen.email || "") : "",
    userId: chosen ? chosen.userId ?? null : null,
    status: chosen ? String(chosen.status || "") : "",
    accounts,
  };
  return tokenCache;
}

function authHeaders() {
  const account = readAccount();
  return {
    Authorization: `Bearer ${account.token}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest",
    Origin: BASE,
    Referer: `${BASE}/`,
    "User-Agent": UA,
  };
}

class UpstreamError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(url, { method = "GET", body = null, accept = "application/json", signal } = {}) {
  const account = readAccount();
  if (!account.token) {
    throw new UpstreamError(401, "No GPTree account yet. Create one in the GPTree tab.");
  }
  const headers = { ...authHeaders(), Accept: accept };
  const res = await fetch(BASE + url, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(45000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      markBadAccount(account, "unauthorized");
    }
    const detail =
      json?.message ||
      (json?.errors ? Object.values(json.errors).flat().join(" ") : "") ||
      text.slice(0, 180) ||
      `GPTree answered ${res.status}`;
    throw new UpstreamError(res.status, `GPTree ${res.status}: ${detail}`);
  }
  return { text, json };
}

// --------------------------------------------------------------------------- //
// model catalog
// --------------------------------------------------------------------------- //
let catalogCache = { at: 0, rows: null };

const FALLBACK_MODELS = [
  ["system###1###gpt-6.1-terra", "GPT 6.1 Terra", "OpenAI", 400000],
  ["system###7###claude-sonnet-5-5", "Claude Sonnet 5.5", "Anthropic", 1000000],
  ["system###7###claude-haiku-5-5", "Claude Haiku 5.5", "Anthropic", 1000000],
  ["system###7###claude-opus-5-5", "Claude Opus 5.5", "Anthropic", 1000000],
];

function mapProfiles(payload) {
  const rows = Array.isArray(payload?.profiles) ? payload.profiles : [];
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const id = String(row?.id || "").trim();
    const model = String(row?.model || "").trim();
    if (!id || !model || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      object: "model",
      name: String(row.name || model),
      owned_by: String(row.provider_slug || "gptree"),
      vendor: String(row.provider_slug || "gptree"),
      context_window: Number(row.context_window) || 0,
      description: String(row.description || ""),
      mode: String(row.speed_tier || "") === "fastest" ? "fast" : "thinking",
      group: DEFAULT_PREFERENCE.some((name) => model === name) ? "main" : "",
      available: row.is_verified !== false,
    });
  }
  return out;
}

async function modelRows() {
  if (catalogCache.rows && Date.now() - catalogCache.at < (catalogCache.ttl ?? CATALOG_TTL_MS)) {
    return catalogCache.rows;
  }
  try {
    const { json } = await api("/api/providers");
    const rows = mapProfiles(json);
    if (rows.length) {
      catalogCache = { at: Date.now(), rows, ttl: CATALOG_TTL_MS };
      return rows;
    }
  } catch (error) {
    log(`catalog read failed: ${error?.message || error}`);
  }
  if (catalogCache.rows) return catalogCache.rows;
  const fallback = FALLBACK_MODELS.map(([id, name, vendor, context]) => ({
    id,
    object: "model",
    name,
    owned_by: vendor,
    vendor,
    context_window: context,
    description: "",
    mode: "thinking",
    group: DEFAULT_PREFERENCE.some((model) => id.endsWith(model)) ? "main" : "",
    available: true,
  }));
  // The host asks for the catalogue every few seconds. A failed read (no
  // account, suspended account) must not turn into an upstream request storm.
  catalogCache = { at: Date.now(), rows: fallback, ttl: 60_000 };
  return fallback;
}

/**
 * The host passes the id it got from /v1/models. GPTree only honours the full
 * string profile id — a bare model name or a numeric base id is silently
 * auto-routed — so resolve anything else back to a profile.
 */
async function resolveModel(wanted) {
  const rows = await modelRows();
  const value = String(wanted || "").trim();
  if (!value || value === "auto" || value === "gptree") return defaultModel(rows);
  const exact = rows.find((row) => row.id === value);
  if (exact) return exact.id;
  const byName = rows.find((row) => row.name === value || row.id.endsWith(value));
  if (byName) return byName.id;
  return defaultModel(rows);
}

function defaultModel(rows) {
  for (const name of DEFAULT_PREFERENCE) {
    const hit = rows.find((row) => row.id.endsWith(`###${name}`) && row.available !== false);
    if (hit) return hit.id;
  }
  return rows.find((row) => row.available !== false)?.id || FALLBACK_MODELS[0][0];
}

// --------------------------------------------------------------------------- //
// personas: a real GPTree persona carries the system prompt
// --------------------------------------------------------------------------- //
let personaCache = null;

function readPersonaCache() {
  if (personaCache) return personaCache;
  try {
    const data = JSON.parse(fs.readFileSync(PERSONAS, "utf8"));
    personaCache =
      data && typeof data === "object" && data.rows && typeof data.rows === "object"
        ? data
        : { rows: {} };
  } catch {
    personaCache = { rows: {} };
  }
  return personaCache;
}

function writePersonaCache() {
  try {
    fs.mkdirSync(path.dirname(PERSONAS), { recursive: true });
    fs.writeFileSync(PERSONAS, JSON.stringify(personaCache, null, 2));
  } catch {
    /* the cache is an optimisation, never a requirement */
  }
}

async function ensurePersona(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return null;
  const cache = readPersonaCache();
  const account = readAccount();
  const key = crypto.createHash("sha256").update(text).digest("hex").slice(0, 32);
  const row = cache.rows[key];
  if (
    row &&
    row.id &&
    row.account === account.email &&
    Date.now() - Number(row.at || 0) < PERSONA_TTL_MS
  ) {
    return Number(row.id);
  }
  try {
    const { json } = await api("/api/personas", {
      method: "POST",
      body: {
        name: "FreeClaude",
        description: "System prompt supplied by the FreeClaude desktop host.",
        prompt: text,
      },
    });
    const id = json?.persona?.id ?? json?.data?.id ?? json?.id ?? null;
    if (!id) return null;
    cache.rows[key] = { id: Number(id), account: account.email, at: Date.now() };
    writePersonaCache();
    log(`persona ${id} carries the system prompt (${text.length} chars)`);
    return Number(id);
  } catch (error) {
    log(`persona create failed: ${error?.message || error}`);
    return null;
  }
}

// --------------------------------------------------------------------------- //
// SSE helpers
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

function sse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sseText(res, delta, model) {
  sse(res, {
    id: "chatcmpl-gptree",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: null }],
  });
}

function toolCallDelta(call, index) {
  return {
    index,
    id: `call_gptree_${Date.now()}_${index}`,
    type: "function",
    function: {
      name: call.name,
      arguments: JSON.stringify(call.arguments ?? {}),
    },
  };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024 * 1024) throw new Error("body too large");
    chunks.push(chunk);
  }
  const buf = Buffer.concat(chunks);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    return {};
  }
}

// --------------------------------------------------------------------------- //
// chat
// --------------------------------------------------------------------------- //
function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part?.type === "image_url" || part?.type === "input_image") {
          return "[image omitted]";
        }
        return part?.text ?? "";
      })
      .join("");
  }
  return "";
}

function titleOf(text) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return flat.slice(0, 80) || "FreeClaude chat";
}

async function openConversation(title) {
  const { json } = await api("/api/conversations", {
    method: "POST",
    body: { title: titleOf(title) },
  });
  const id = json?.conversation?.id ?? json?.data?.conversation?.id ?? json?.id ?? null;
  if (!id) throw new UpstreamError(502, "GPTree created no conversation.");
  return Number(id);
}

/**
 * One generate request. `onFrame` receives every decoded SSE frame; the caller
 * decides what to do with content vs. done vs. error.
 */
async function generate({ conversationId, content, model, personaId, signal, onFrame }) {
  const account = readAccount();
  const res = await fetch(`${BASE}/api/messages/generate`, {
    method: "POST",
    headers: { ...authHeaders(), Accept: "text/event-stream, application/json" },
    body: JSON.stringify({
      conversation_id: conversationId,
      parent_id: null,
      content,
      attachments: [],
      provider_profile_id: model,
      persona_id: personaId,
      stream: true,
      is_image_request: false,
      use_web_context: false,
    }),
    signal: signal ?? AbortSignal.timeout(10 * 60 * 1000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let detail = text.slice(0, 200);
    try {
      const parsed = JSON.parse(text);
      detail = parsed?.message || parsed?.error || detail;
    } catch {
      /* keep raw */
    }
    if (res.status === 401 || res.status === 403) {
      markBadAccount(account, "unauthorized");
    }
    throw new UpstreamError(res.status, `GPTree refused the turn (${res.status}): ${detail}`);
  }

  const type = res.headers.get("content-type") || "";
  if (!type.includes("text/event-stream")) {
    // 202-style "still running" or a plain JSON answer: handle both.
    const text = await res.text();
    try {
      const parsed = JSON.parse(text);
      if (parsed?.ai_message?.content) {
        onFrame({ type: "content", content: String(parsed.ai_message.content) });
        onFrame({ type: "done" });
        return;
      }
      throw new UpstreamError(
        res.status,
        parsed?.message || "GPTree answered without a stream.",
      );
    } catch (error) {
      if (error instanceof UpstreamError) throw error;
      throw new UpstreamError(res.status, text.slice(0, 200) || "GPTree answered without a stream.");
    }
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;
  while (!finished) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let cut;
    while ((cut = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data) continue;
      if (data === "[DONE]") {
        finished = true;
        break;
      }
      let frame;
      try {
        frame = JSON.parse(data);
      } catch {
        continue;
      }
      if (!frame || typeof frame !== "object") continue;
      if (frame.type === "done") {
        finished = true;
      }
      onFrame(frame);
      if (frame.type === "error") {
        throw new UpstreamError(502, frame.message || "GPTree stopped the reply.");
      }
    }
  }
  try {
    await reader.cancel();
  } catch {
    /* already closed */
  }
  log(`turn done for ${account.email || "account"} (${content.length} chars in)`);
}

async function chatCompletions(body, res) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) throw new UpstreamError(400, "No messages were sent.");
  const last = messages[messages.length - 1] || { role: "user", content: "" };

  const tools = functionTools(body.tools);
  const emulate =
    tools.length > 0 && (process.env.FREECLAUDE_TOOL_MODE ?? "emulate") !== "off";

  const system = messages
    .filter((message) => message.role === "system" || message.role === "developer")
    .map(messageText)
    .join("\n\n")
    .trim();
  const hasToolOutput = messages.some(
    (message) => message.role === "tool" || message.role === "function",
  );

  // render.mjs draws past tool calls as <tool_call> XML. GPTree's filter
  // returns an empty stream whenever that tag appears, so rewrite the history
  // into the same JSON shape this lane asks the model to use.
  const shaped = messages.map((message) => {
    if (!Array.isArray(message?.tool_calls) || !message.tool_calls.length) return message;
    const calls = message.tool_calls.map((call) => {
      let args = call?.function?.arguments ?? call?.arguments ?? {};
      if (typeof args === "string") {
        try {
          args = JSON.parse(args);
        } catch {
          args = { value: args };
        }
      }
      return JSON.stringify({
        tool: call?.function?.name ?? call?.name ?? "tool",
        arguments: args && typeof args === "object" ? args : {},
      });
    });
    return {
      ...message,
      content: [messageText(message), ...calls].filter(Boolean).join("\n"),
      tool_calls: undefined,
    };
  });

  const turn = buildTurn(shaped, {
    system: "",
    preamble: emulate ? toolPreamble(tools) : "",
    reminder: emulate ? toolReminder() : "",
    // First turn: keep the contract beside the question. Later turns: move it
    // to the top so a fresh manifest is not read as an injection sitting on
    // top of the model's own tool output.
    fold: hasToolOutput ? "first" : "last",
  });
  // /api/messages/generate takes one `content` string, not an OpenAI history
  // array, and every request opens a fresh conversation. The earlier turns ride
  // along as a plain transcript so the model keeps its context.
  const earlier = (turn.history || []).map((entry) => {
    const who = entry.role === "assistant" ? "Assistant" : "User";
    return `${who}: ${entry.content}`;
  });
  const latest = String(turn.message || "").trim();
  const prompt = (
    earlier.length
      ? `Earlier in this conversation:\n${earlier.join("\n\n")}\n\n---\n\nLatest message:\n${latest}`
      : latest
  ).trim();
  if (!prompt) throw new UpstreamError(400, "The last message was empty.");

  const model = await resolveModel(body.model);
  const personaId = system ? await ensurePersona(system) : null;
  const conversationId = await openConversation(messageText(last) || prompt);

  log(
    `chat ${model} - ${tools.length} tool(s), emulate ${emulate ? "on" : "off"}, ` +
      `prompt ${prompt.length} chars, persona ${personaId ?? "none"}`,
  );

  const streaming = body.stream !== false;

  if (!streaming) {
    let out = "";
    await generate({
      conversationId,
      content: prompt,
      model,
      personaId,
      onFrame: (frame) => {
        if (frame.type === "content" && frame.content) out += String(frame.content);
      },
    });
    const parsed = parseToolText(out);
    const message = { role: "assistant", content: parsed.content };
    if (parsed.calls.length) {
      message.tool_calls = parsed.calls.map((call, index) => ({
        id: `call_gptree_${Date.now()}_${index}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
      }));
    }
    return sendJson(res, 200, {
      id: "chatcmpl-gptree",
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
    });
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    ...CORS,
  });
  sseText(res, { role: "assistant", content: "" }, model);

  const parser = createJsonToolParser();
  let callIndex = 0;
  let produced = 0;
  const emit = (deltas) => {
    for (const delta of deltas) {
      if (delta.type === "content") {
        if (delta.text) {
          produced += delta.text.length;
          sseText(res, { content: delta.text }, model);
        }
      } else if (delta.type === "tool_call") {
        produced += 1;
        sseText(res, { tool_calls: [toolCallDelta(delta.call, callIndex)] }, model);
        callIndex += 1;
      }
    }
  };

  await generate({
    conversationId,
    content: prompt,
    model,
    personaId,
    onFrame: (frame) => {
      if (frame.type === "content" && frame.content) emit(parser.push(String(frame.content)));
      else if (frame.type === "preparation" && frame.stage) {
        sse(res, { type: "status", message: `GPTree: ${frame.stage}` });
      }
    },
  });
  emit(parser.end());

  if (!produced) {
    sse(res, {
      error: {
        message:
          "GPTree returned an empty reply. Its own filter sometimes blocks a turn; " +
          "try rewording, or switch to another model family.",
        code: "gptree_empty",
      },
    });
  }

  sse(res, {
    id: "chatcmpl-gptree",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      { index: 0, delta: {}, finish_reason: callIndex > 0 ? "tool_calls" : "stop" },
    ],
  });
  res.write("data: [DONE]\n\n");
  res.end();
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
      const account = readAccount();
      return sendJson(res, 200, {
        ok: Boolean(account.token),
        lane: "gptree",
        account: account.email || null,
        accounts: Array.isArray(account.accounts) ? account.accounts.length : account.token ? 1 : 0,
        status: account.status || null,
        version: 1,
      });
    }

    if (req.method === "GET" && route === "/v1/models") {
      const rows = await modelRows();
      return sendJson(res, 200, { object: "list", data: rows });
    }

    if (req.method === "GET" && route === "/account") {
      const account = readAccount();
      if (!account.token) return sendJson(res, 200, { ok: false, account: null });
      let usage = null;
      try {
        const { json } = await api("/api/account/usage");
        usage = json?.usage ?? null;
      } catch {
        usage = null;
      }
      return sendJson(res, 200, {
        ok: true,
        account: {
          email: account.email || null,
          userId: account.userId,
          status: account.status || null,
          usage,
        },
      });
    }

    if (req.method === "GET" && route === "/__bridge/state") {
      const account = readAccount();
      return sendJson(res, 200, {
        accounts: Array.isArray(account.accounts) && account.accounts.length
          ? account.accounts
          : account.token
            ? [{ email: account.email || "", status: account.status || "ready", error: null }]
            : [],
        autoDeleteDead,
        usage: { recent: [] },
      });
    }

    if (req.method === "POST" && route === "/v1/chat/completions") {
      const body = await readBody(req);
      await chatCompletions(body, res);
      return;
    }

    sendJson(res, 404, { error: `Unknown route: ${route}` });
  } catch (error) {
    const message = error?.message || String(error);
    log("request failed:", message);
    if (!res.headersSent) {
      sendJson(res, Number(error?.status) || 500, { error: message });
    } else {
      try {
        sse(res, { error: { message, code: "gptree" } });
        res.write("data: [DONE]\n\n");
        res.end();
      } catch {
        /* the client is gone */
      }
    }
  }
});

server.listen(PORT, HOST, () => {
  const account = readAccount();
  log(`listening on ${HOST}:${PORT}`);
  log(account.token ? `account: ${account.email}` : "no account yet - create one in the GPTree tab");
});
