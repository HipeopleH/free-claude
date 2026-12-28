#!/usr/bin/env node
/**
 * 1min.ai chat bridge for the freeclaude desktop host.
 *
 * Left side (what chat_server.py talks to):
 *   GET  /health
 *   GET  /v1/models
 *   POST /v1/chat/completions        (stream: true and false, native tools)
 *   GET  /account
 *   GET  /__bridge/state
 *
 * Right side (1min.ai):
 *   GET  https://api.1min.ai/openai/v1/models
 *   POST https://api.1min.ai/openai/v1/chat/completions
 *   GET  https://api.1min.ai/models?feature=UNIFY_CHAT_WITH_AI&teamId=...
 *   POST https://api.1min.ai/teams/<team>/features/v2/unified-chat?isStreaming=true

 * The OpenAI-compatible model list only covers 58 chat models. 1min.ai's own
 * chat page (UNIFY_CHAT_WITH_AI, 104 models) adds Anthropic Claude models
 * served through AWS Bedrock. Those are listed alongside the OpenAI models
 * and answered through the native SSE endpoint with the account's login
 * token (X-Auth-Token). Native requests do not accept tool schemas, so a
 * tools-carrying request is refused with HTTP 400 and chat_server retries it
 * without tools.
 *
 * Saved accounts live in <ONEMIN_STATE_DIR>/onemin-accounts.json (written by
 * the 1min.ai signup lane in the desktop host). Every row that carries an
 * apiKey is a rotation candidate. A key that answers 401/403/429/402/5xx is
 * put on a cooldown and the request is tried on the next key; successful
 * calls move the round-robin cursor forward.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.ONEMIN_PORT || 8800);
const HOST = "127.0.0.1";
const STATE_DIR =
  process.env.ONEMIN_STATE_DIR ||
  path.join(process.env.LOCALAPPDATA || process.cwd(), "freeclaude", "onemin");
const ACCOUNTS = path.join(STATE_DIR, "onemin-accounts.json");
const AUTO_STATE = path.join(STATE_DIR, "onemin-auto.json");
const CATALOG_CACHE = path.join(STATE_DIR, "chat-models-cache.json");
const CATALOG_VERSION = 2;
const NATIVE_CHAT_FEATURE = "UNIFY_CHAT_WITH_AI";
const USAGE_LIMIT = 40;
const UA =
  process.env.ONEMIN_UA ||
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const ORIGIN_HEADERS = {
  "User-Agent": UA,
  Origin: "https://app.1min.ai",
  Referer: "https://app.1min.ai/",
  Accept: "application/json",
};
const API_BASE = "https://api.1min.ai";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type,authorization",
};

const FALLBACK_MODELS = [
  "gpt-4.1-mini",
  "gpt-4.1",
  "gpt-4o-mini",
  "gpt-4o",
  "gpt-5-mini",
  "claude-sonnet-4-5",
  "claude-haiku-4-5",
  "gemini-2.5-flash",
  "gemini-2.5-pro",
  "qwen3.7-plus",
  "qwen3.7-flash",
  "deepseek-chat",
];

function log(...args) {
  try {
    console.log(new Date().toISOString(), ...args);
  } catch {
    /* ignore */
  }
}

// --------------------------------------------------------------------------- //
// account pool
// --------------------------------------------------------------------------- //
let rowsCache = [];
let rowsCacheMtime = 0;

function loadRows() {
  try {
    const stat = fs.statSync(ACCOUNTS);
    if (stat.mtimeMs !== rowsCacheMtime) {
      const parsed = JSON.parse(fs.readFileSync(ACCOUNTS, "utf8"));
      rowsCache = Array.isArray(parsed) ? parsed.filter((r) => r && typeof r === "object") : [];
      rowsCacheMtime = stat.mtimeMs;
    }
  } catch {
    rowsCache = [];
    rowsCacheMtime = 0;
  }
  return rowsCache;
}

/** One live pool entry per email (last row wins, matching the signup store). */
const pool = new Map();

function refreshPool() {
  const latest = new Map();
  for (const row of loadRows()) {
    const email = String(row.email || "").trim().toLowerCase();
    if (!email) continue;
    latest.set(email, row);
  }
  const seen = new Set();
  for (const [email, row] of latest) {
    const key = String(row.apiKey || "").trim();
    if (!key) continue;
    const status = String(row.status || "ACTIVE").toUpperCase();
    if (["DELETED", "BANNED", "DISABLED"].includes(status)) continue;
    seen.add(email);
    let entry = pool.get(email);
    if (!entry || entry.key !== key) {
      entry = {
        email,
        key,
        row,
        ok: 0,
        fail: 0,
        lastStatus: null,
        lastError: "",
        errorLevel: null,
        cooldownUntil: 0,
        lastUsedAt: 0,
      };
      pool.set(email, entry);
    } else {
      entry.row = row;
    }
  }
  for (const email of [...pool.keys()]) {
    if (!seen.has(email)) pool.delete(email);
  }
}

let cursor = 0;
const usageRecent = [];

function entryView(entry) {
  const cooling = entry.cooldownUntil > Date.now();
  return {
    email: entry.email,
    teamId: String(entry.row.teamId || ""),
    status: entry.lastStatus === 401 || entry.lastStatus === 403 ? "bad" : entry.row.status || "ACTIVE",
    hasKey: true,
    apiKeyTail: entry.key.slice(-4),
    error: entry.lastError || null,
    errorLevel: entry.lastError ? entry.errorLevel || "warn" : null,
    cooldownUntil: cooling ? new Date(entry.cooldownUntil).toISOString() : null,
    cooldownSeconds: cooling ? Math.ceil((entry.cooldownUntil - Date.now()) / 1000) : 0,
    requests: entry.ok,
    failures: entry.fail,
    lastUsedAt: entry.lastUsedAt ? new Date(entry.lastUsedAt).toISOString() : null,
  };
}

// The account the host last promoted after a verified auto-create stays
// first in the pool across restarts, so the fresh credits are used next.
let preferredEmail = "";
try {
  const auto = JSON.parse(fs.readFileSync(AUTO_STATE, "utf8"));
  preferredEmail = String(auto?.lastCreatedEmail || "").trim().toLowerCase();
} catch {
  preferredEmail = "";
}

function poolEntries() {
  refreshPool();
  const entries = [...pool.values()];
  if (!preferredEmail) return entries;
  const index = entries.findIndex((entry) => entry.email === preferredEmail);
  if (index <= 0) return entries;
  return [entries[index], ...entries.slice(0, index), ...entries.slice(index + 1)];
}

function rotatedCandidates(skipEmails = new Set()) {
  const entries = poolEntries().filter((entry) => !skipEmails.has(entry.email));
  if (!entries.length) return [];
  const now = Date.now();
  const start = cursor % entries.length;
  const ordered = [...entries.slice(start), ...entries.slice(0, start)];
  const ready = ordered.filter((entry) => entry.cooldownUntil <= now);
  // When every key is cooling down, try the one that recovers soonest so a
  // short rate-limit window never wedges the lane.
  if (ready.length) return ready;
  return [...ordered].sort((a, b) => a.cooldownUntil - b.cooldownUntil).slice(0, 1);
}

function noteSuccess(entry, model, usage) {
  entry.ok += 1;
  entry.lastStatus = null;
  entry.lastError = "";
  entry.errorLevel = null;
  entry.cooldownUntil = 0;
  entry.lastUsedAt = Date.now();
  const entries = poolEntries();
  const index = entries.findIndex((row) => row.email === entry.email);
  if (index >= 0) cursor = (index + 1) % Math.max(1, entries.length);
  if (usage && (usage.prompt_tokens != null || usage.completion_tokens != null)) {
    usageRecent.unshift({
      at: new Date().toISOString(),
      account: entry.email,
      model: String(model || ""),
      promptTokens: Number(usage.prompt_tokens || 0),
      completionTokens: Number(usage.completion_tokens || 0),
      totalTokens: Number(
        usage.total_tokens ||
          Number(usage.prompt_tokens || 0) + Number(usage.completion_tokens || 0),
      ),
    });
    if (usageRecent.length > USAGE_LIMIT) usageRecent.length = USAGE_LIMIT;
  }
}

function noteFailure(entry, status, message) {
  entry.fail += 1;
  entry.lastStatus = status;
  entry.lastError = String(message || `HTTP ${status}`).slice(0, 300);
  entry.lastUsedAt = Date.now();
  const now = Date.now();
  if (status === 401 || status === 403) {
    entry.errorLevel = "bad";
    entry.cooldownUntil = now + 30 * 60 * 1000;
  } else if (status === 429) {
    // 1min.ai uses 429 both for rate limits and for "Insufficient credits for
    // the requested generation".  A credit shortfall will not clear in a
    // minute, so park that key for longer and let the next key take over.
    const lowCredit = /insufficient credit|not enough credit|out of credit|quota/i.test(String(message || ""));
    entry.errorLevel = lowCredit ? "bad" : "warn";
    entry.cooldownUntil = now + (lowCredit ? 10 * 60 * 1000 : 65 * 1000);
  } else if (status === 402) {
    entry.errorLevel = "warn";
    entry.cooldownUntil = now + 10 * 60 * 1000;
  } else if (status >= 500 || status === 0) {
    entry.errorLevel = "warn";
    entry.cooldownUntil = now + 20 * 1000;
  } else {
    entry.errorLevel = "warn";
    entry.cooldownUntil = now + 5 * 1000;
  }
}

function retryable(status) {
  return status === 0 || [401, 402, 403, 408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524].includes(status);
}

function errorText(raw, fallback) {
  try {
    const parsed = JSON.parse(raw);
    return (
      parsed?.error?.message ||
      parsed?.message ||
      parsed?.error ||
      (typeof parsed === "string" ? parsed : "") ||
      fallback
    );
  } catch {
    return String(raw || fallback).slice(0, 400);
  }
}

function upstreamHeaders(entry, stream, extra = {}) {
  return {
    ...ORIGIN_HEADERS,
    Authorization: `Bearer ${entry.key}`,
    "Content-Type": "application/json",
    Accept: stream ? "text/event-stream" : "application/json",
    ...extra,
  };
}


function nativeAuth(entry) {
  let token = String(entry?.row?.token || "").trim();
  if (/^bearer\s+/i.test(token)) token = token.replace(/^bearer\s+/i, "").trim();
  const teamId = String(entry?.row?.teamId || "").trim();
  return token && teamId ? { token, teamId } : null;
}

function nativeCandidates(skipEmails = new Set()) {
  const entries = poolEntries().filter((entry) => !skipEmails.has(entry.email) && nativeAuth(entry));
  if (!entries.length) return [];
  const now = Date.now();
  const start = cursor % entries.length;
  const ordered = [...entries.slice(start), ...entries.slice(0, start)];
  const ready = ordered.filter((entry) => entry.cooldownUntil <= now);
  if (ready.length) return ready;
  return [...ordered].sort((a, b) => a.cooldownUntil - b.cooldownUntil).slice(0, 1);
}

const NATIVE_FALLBACK_MODELS = [
  "us.anthropic.claude-fable-5-2",
  "us.anthropic.claude-sonnet-5-5",
  "us.anthropic.claude-opus-5-5",
];

function mapNativeModel(raw) {
  const id = String(raw?.modelId || raw?.id || "").trim();
  if (!id) return null;
  const provider = String(raw?.provider || "1min.ai");
  const name = String(raw?.name || id);
  const meta = raw && typeof raw.creditMetadata === "object" && raw.creditMetadata ? raw.creditMetadata : {};
  const row = {
    id,
    object: "model",
    owned_by: provider,
    provider,
    vendor: provider,
    name,
    api: "native",
    native: true,
    group: String(raw?.group || ""),
  };
  const context = Number(meta.CONTEXT || 0);
  if (context > 0) row.context_window = context;
  return row;
}

// --------------------------------------------------------------------------- //
// model catalogue
// --------------------------------------------------------------------------- //
let catalogCache = { at: 0, rows: [] };
let catalogInflight = null;

function loadCatalogCache() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CATALOG_CACHE, "utf8"));
    if (parsed?.v === CATALOG_VERSION && Array.isArray(parsed.rows) && parsed.rows.length) {
      catalogCache = { at: Number(parsed.at) || 0, rows: parsed.rows };
    }
  } catch {
    /* no cache yet */
  }
}

function saveCatalogCache() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(
      CATALOG_CACHE,
      JSON.stringify({ v: CATALOG_VERSION, at: catalogCache.at, rows: catalogCache.rows }),
      "utf8",
    );
  } catch {
    /* cache is best effort */
  }
}

async function fetchNativeModels(entry) {
  const auth = nativeAuth(entry);
  if (!auth) return [];
  const url = `${API_BASE}/models?feature=${NATIVE_CHAT_FEATURE}&teamId=${encodeURIComponent(auth.teamId)}`;
  const response = await fetch(url, {
    headers: { ...ORIGIN_HEADERS, "API-KEY": entry.key },
    signal: AbortSignal.timeout(20000),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`native models HTTP ${response.status}: ${errorText(raw, "failed")}`.slice(0, 240));
  }
  const parsed = JSON.parse(raw);
  const rows = Array.isArray(parsed?.models) ? parsed.models : Array.isArray(parsed?.data) ? parsed.data : [];
  return rows
    .filter((row) => String(row?.status || "ACTIVE").toUpperCase() === "ACTIVE")
    .map(mapNativeModel)
    .filter(Boolean);
}

function mergeCatalogRows(openAiRows, nativeRows) {
  const out = [];
  const seen = new Set();
  for (const row of openAiRows) {
    const id = String(row?.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ ...row, api: row.api || "openai" });
  }
  for (const row of nativeRows) {
    if (!row?.id || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

async function fetchModels() {
  refreshPool();
  if (catalogCache.rows.length && Date.now() - catalogCache.at < 10 * 60 * 1000) {
    return catalogCache.rows;
  }
  if (catalogInflight) return catalogInflight;
  catalogInflight = (async () => {
    const attempted = new Set();
    let lastError = null;
    for (let round = 0; round < 6; round += 1) {
      const candidates = rotatedCandidates(attempted);
      if (!candidates.length) break;
      const entry = candidates[0];
      attempted.add(entry.email);
      try {
        const response = await fetch(`${API_BASE}/openai/v1/models`, {
          headers: { ...ORIGIN_HEADERS, Authorization: `Bearer ${entry.key}` },
          signal: AbortSignal.timeout(20000),
        });
        const raw = await response.text();
        if (!response.ok) {
          noteFailure(entry, response.status, errorText(raw, `models HTTP ${response.status}`));
          lastError = new Error(errorText(raw, `models HTTP ${response.status}`));
          continue;
        }
        const parsed = JSON.parse(raw);
        const rows = Array.isArray(parsed?.data) ? parsed.data : Array.isArray(parsed) ? parsed : [];
        if (!rows.length) {
          lastError = new Error("empty model catalogue");
          continue;
        }
        // The native chat page catalogue adds the Anthropic / Bedrock family.
        // A failure here only drops those extras; the OpenAI models still load.
        let nativeRows = [];
        const triedNative = new Set();
        for (let nround = 0; nround < 4; nround += 1) {
          const ncandidates = rotatedCandidates(triedNative).filter((row) => nativeAuth(row));
          if (!ncandidates.length) break;
          const nentry = ncandidates[0];
          triedNative.add(nentry.email);
          try {
            nativeRows = await fetchNativeModels(nentry);
            if (nativeRows.length) break;
          } catch (error) {
            log("native model catalogue failed:", error?.message || String(error));
          }
        }
        const mergedRows = mergeCatalogRows(rows, nativeRows);
        noteSuccess(entry, "", null);
        catalogCache = { at: Date.now(), rows: mergedRows };
        saveCatalogCache();
        return mergedRows;
      } catch (error) {
        noteFailure(entry, 0, error?.message || String(error));
        lastError = error;
      }
    }
    if (catalogCache.rows.length) return catalogCache.rows;
    throw lastError || new Error("no 1min.ai API key is available");
  })();
  try {
    return await catalogInflight;
  } finally {
    catalogInflight = null;
  }
}

// --------------------------------------------------------------------------- //
// chat completions
// --------------------------------------------------------------------------- //
function sseChunk(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function isStreamRequest(body) {
  return body && (body.stream === true || body.stream === "true");
}

function inspectSseLine(line, state) {
  const text = line.trim();
  if (!text.startsWith("data:")) return;
  const data = text.slice(5).trim();
  if (!data || data === "[DONE]") return;
  try {
    const parsed = JSON.parse(data);
    if (parsed?.usage) state.usage = parsed.usage;
    if (parsed?.model) state.model = parsed.model;
    if (parsed?.error) {
      state.error = parsed.error?.message || JSON.stringify(parsed.error);
      state.errorCode = parsed.error?.code || "";
    }
  } catch {
    /* partial or non-JSON keepalive */
  }
}


function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          if (typeof part.text === "string") return part.text;
          if (part.type === "image_url" || part.image_url) return "[image attached]";
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object" && typeof content.text === "string") return content.text;
  return content == null ? "" : String(content);
}

function nativePromptFromMessages(messages) {
  const parts = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== "object") continue;
    const role = String(message.role || "user").toLowerCase();
    const text = contentToText(message.content).trim();
    if (!text) continue;
    if (role === "system" || role === "developer") parts.push({ role: "system", text });
    else if (role === "assistant") parts.push({ role: "assistant", text });
    else if (role === "tool" || role === "function") parts.push({ role: "tool", text });
    else parts.push({ role: "user", text });
  }
  if (!parts.length) return "";
  if (parts.length === 1) return parts[0].text;
  const systems = [];
  let index = 0;
  while (index < parts.length && parts[index].role === "system") {
    systems.push(parts[index].text);
    index += 1;
  }
  const convo = parts.slice(index);
  if (!convo.length) return systems.join("\n\n");
  if (convo.length === 1 && convo[0].role === "user") {
    return systems.length ? `${systems.join("\n\n")}\n\n${convo[0].text}` : convo[0].text;
  }
  const lines = [];
  if (systems.length) lines.push(`[System instructions]\n${systems.join("\n\n")}`, "");
  for (const part of convo) {
    const label = part.role === "assistant" ? "Assistant" : part.role === "tool" ? "Tool result" : "User";
    lines.push(`${label}: ${part.text}`, "");
  }
  lines.push("Assistant:");
  return lines.join("\n").trim();
}

function nativeFailureText(record) {
  const meta = record?.metadata && typeof record.metadata === "object" ? record.metadata : {};
  const detail = record?.aiRecordDetail && typeof record.aiRecordDetail === "object" ? record.aiRecordDetail : {};
  const values = [meta.error, meta.errorMessage, meta.message, meta.failMsg, meta.reason];
  const result = detail.resultObject;
  if (typeof result === "string" && result.trim()) values.push(result);
  if (Array.isArray(result)) {
    for (const item of result) {
      if (typeof item === "string" && item.trim()) values.push(item);
      else if (item && typeof item === "object") values.push(item.message || item.error || JSON.stringify(item));
    }
  }
  values.push(detail.responseObject?.message, detail.responseObject?.error);
  const hit = values.find((value) => typeof value === "string" && value.trim());
  return (hit || "1min.ai native chat returned FAILURE").toString().slice(0, 400);
}

function nativeUsage(meta) {
  const input = Number(meta?.inputToken || 0);
  const output = Number(meta?.outputToken || 0);
  const total = Number(meta?.totalToken || input + output);
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: total,
  };
}

function nativeFinishReason(value) {
  const text = String(value || "").toLowerCase();
  return text.includes("length") || text.includes("max_token") ? "length" : "stop";
}

function nativeResultText(record) {
  const detail = record?.aiRecordDetail && typeof record.aiRecordDetail === "object" ? record.aiRecordDetail : {};
  const result = detail.resultObject;
  if (typeof result === "string") return result;
  if (Array.isArray(result)) {
    return result
      .map((item) => (typeof item === "string" ? item : item && typeof item === "object" ? item.text || item.content || "" : ""))
      .join("");
  }
  return "";
}

async function nativeChatCompletions(body, req, res, wantedModel) {
  const stream = isStreamRequest(body);
  if (Array.isArray(body?.tools) && body.tools.length) {
    const message = "This 1min.ai model uses the native chat endpoint, which does not accept tools. Retry without tools.";
    res.writeHead(400, { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ error: { message, code: "tools_unsupported", upstreamStatus: 400 } }));
    return;
  }
  const prompt = nativePromptFromMessages(body?.messages);
  if (!prompt.trim()) {
    res.writeHead(400, { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ error: { message: "No message text to send to 1min.ai.", code: "empty_prompt", upstreamStatus: 400 } }));
    return;
  }
  const attempted = new Set();
  let lastError = {
    status: 503,
    message: "No 1min.ai account with a login token is available. Refresh API keys in the 1min.ai lane.",
    code: "onemin_native_auth",
  };
  let tried = false;

  for (let round = 0; round < 8; round += 1) {
    const candidates = nativeCandidates(attempted);
    if (!candidates.length) break;
    const entry = candidates[0];
    attempted.add(entry.email);
    tried = true;
    const auth = nativeAuth(entry);
    const payload = {
      type: NATIVE_CHAT_FEATURE,
      model: wantedModel,
      promptObject: {
        prompt,
        settings: {
          historySettings: { historyMessageLimit: 10, isMixed: false },
          webSearchSettings: { webSearch: false },
          parallelModelCount: 1,
        },
        attachments: { images: [], files: [] },
      },
      metadata: { messageGroup: `${Date.now()}_freeclaude` },
    };
    const url = `${API_BASE}/teams/${encodeURIComponent(auth.teamId)}/features/v2/unified-chat?isStreaming=true`;
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          ...ORIGIN_HEADERS,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          "X-Auth-Token": `Bearer ${auth.token}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(stream ? 300000 : 180000),
      });
    } catch (error) {
      const message = error?.message || String(error);
      noteFailure(entry, 0, message);
      lastError = { status: 502, message: `1min.ai native chat failed: ${message}`, code: "onemin_native" };
      continue;
    }

    if (!response.ok) {
      const raw = await response.text().catch(() => "");
      const message = errorText(raw, `1min.ai native chat answered HTTP ${response.status}`);
      if (retryable(response.status)) {
        noteFailure(entry, response.status, message);
        lastError = {
          status: response.status,
          message,
          code: response.status === 402 ? "insufficient_credits" : response.status === 429 ? "rate_limited" : response.status === 401 || response.status === 403 ? "auth" : "upstream_error",
        };
        continue;
      }
      noteFailure(entry, response.status, message);
      res.writeHead(response.status, { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: { message, code: String(response.status), upstreamStatus: response.status } }));
      return;
    }

    const id = `chatcmpl-${Date.now().toString(36)}`;
    const created = Math.floor(Date.now() / 1000);
    let headersSent = false;
    const ensureStreamHeaders = () => {
      if (headersSent) return;
      headersSent = true;
      res.writeHead(200, {
        ...CORS,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      if (typeof res.flushHeaders === "function") res.flushHeaders();
    };
    const emitDelta = (delta, finishReason = null, usage = null) => {
      if (!stream) return;
      ensureStreamHeaders();
      const chunk = {
        id,
        object: "chat.completion.chunk",
        created,
        model: wantedModel,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      };
      if (usage) chunk.usage = usage;
      sseChunk(res, chunk);
    };

    const state = {
      model: wantedModel,
      usage: null,
      credit: 0,
      finishReason: "stop",
      recordUuid: "",
      error: "",
      errorCode: "",
      content: "",
      reasoning: "",
      resultContent: "",
      resultReasoning: "",
      resultObjectSeen: false,
    };
    let clientGone = false;
    const onClose = () => {
      clientGone = true;
    };
    req.on("close", onClose);

    try {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      const handleBlock = (block) => {
        let event = "";
        const dataLines = [];
        for (const rawLine of block.split("\n")) {
          const line = rawLine.replace(/\r$/, "");
          if (!line || line.startsWith(":")) continue;
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
        const dataText = dataLines.join("\n").trim();
        if (!event && !dataText) return;
        let parsed = null;
        if (dataText && dataText !== "[DONE]") {
          try {
            parsed = JSON.parse(dataText);
          } catch {
            parsed = null;
          }
        }
        const lower = event.toLowerCase();
        if (lower === "content" || (!lower && parsed && typeof parsed.content === "string")) {
          const piece = typeof parsed === "string" ? parsed : parsed?.content ?? parsed?.delta ?? parsed?.text ?? "";
          if (typeof piece === "string" && piece) {
            state.content += piece;
            emitDelta({ content: piece });
          }
          return;
        }
        if (lower === "reasoning" || lower === "thinking" || lower === "reasoning_content") {
          const piece = typeof parsed === "string" ? parsed : parsed?.reasoning ?? parsed?.reasoning_content ?? parsed?.content ?? parsed?.delta ?? "";
          if (typeof piece === "string" && piece) {
            state.reasoning += piece;
            emitDelta({ reasoning_content: piece });
          }
          return;
        }
        if (lower === "error" || parsed?.error) {
          const err = parsed?.error ?? parsed;
          state.error = typeof err === "string" ? err : err?.message || JSON.stringify(err);
          state.errorCode = typeof err === "object" ? String(err?.code || "") : "";
          return;
        }
        if (lower === "result") {
          const rec = parsed?.aiRecord && typeof parsed.aiRecord === "object" ? parsed.aiRecord : parsed || {};
          if (rec?.status === "FAILURE") state.error = nativeFailureText(rec);
          const meta = rec?.metadata && typeof rec.metadata === "object" ? rec.metadata : {};
          if (meta.credit != null || meta.creditReservation) state.credit = Number(meta.credit || meta?.creditReservation?.usedCredit || 0);
          if (meta.inputToken != null || meta.outputToken != null || meta.totalToken != null) state.usage = nativeUsage(meta);
          if (meta.finishReason) state.finishReason = nativeFinishReason(meta.finishReason);
          if (typeof meta.reasoningContent === "string" && meta.reasoningContent) state.resultReasoning = meta.reasoningContent;
          if (rec?.uuid) state.recordUuid = String(rec.uuid);
          const resultText = nativeResultText(rec);
          if (resultText) {
            state.resultContent = resultText;
            state.resultObjectSeen = true;
          }
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (clientGone) {
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
          break;
        }
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let splitAt;
        while ((splitAt = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, splitAt);
          buffer = buffer.slice(splitAt + 2);
          handleBlock(block);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) handleBlock(buffer.replace(/\r\n/g, "\n"));
    } catch (error) {
      state.error = state.error || `1min.ai native stream interrupted: ${error?.message || String(error)}`;
    } finally {
      req.off("close", onClose);
    }

    const reasoningText = state.reasoning || state.resultReasoning || "";
    if (!state.content && state.resultObjectSeen && state.resultContent) {
      state.content = state.resultContent;
      emitDelta({ content: state.resultContent });
    }
    if (!state.reasoning && state.resultReasoning) {
      state.reasoning = state.resultReasoning;
      emitDelta({ reasoning_content: state.resultReasoning });
    }

    if (state.error) {
      const failMessage = state.error;
      const statusGuess = /insufficient credit|not enough credit|out of credit|quota/i.test(failMessage) ? 429 : 502;
      noteFailure(entry, statusGuess, failMessage);
      if (stream && headersSent) {
        if (!clientGone) {
          sseChunk(res, { error: { message: failMessage, code: state.errorCode || "onemin_native" } });
          res.write("data: [DONE]\n\n");
          res.end();
        }
        return;
      }
      if (!stream) {
        lastError = { status: statusGuess, message: failMessage, code: statusGuess === 429 ? "insufficient_credits" : "onemin_native" };
        continue;
      }
      // stream=true but nothing was streamed yet: safe to try the next key.
      lastError = { status: statusGuess, message: failMessage, code: "onemin_native" };
      continue;
    }

    const usage = state.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    noteSuccess(entry, wantedModel, usage);

    if (!stream) {
      const message = { role: "assistant", content: state.content };
      if (reasoningText) message.reasoning_content = reasoningText;
      res.writeHead(200, { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          id: state.recordUuid ? `chatcmpl-${state.recordUuid}` : id,
          object: "chat.completion",
          created,
          model: wantedModel,
          choices: [{ index: 0, message, finish_reason: state.finishReason || "stop" }],
          usage,
        }),
      );
      return;
    }

    ensureStreamHeaders();
    if (!clientGone) {
      emitDelta({}, state.finishReason || "stop", usage);
      res.write("data: [DONE]\n\n");
      res.end();
    }
    return;
  }

  if (!res.headersSent) {
    res.writeHead(lastError.status || 503, { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ error: { message: lastError.message, code: lastError.code || "onemin_native", upstreamStatus: lastError.status || 503 } }));
  } else if (!res.writableEnded) {
    try {
      res.write("data: [DONE]\n\n");
      res.end();
    } catch {
      /* ignore */
    }
  }
}

async function chatCompletions(body, req, res) {
  const stream = isStreamRequest(body);
  const wantedModel = String(body?.model || "");
  try {
    const catalog = await fetchModels();
    const row = catalog.find((item) => String(item?.id || "") === wantedModel);
    if (row?.native === true || row?.api === "native") {
      await nativeChatCompletions(body, req, res, wantedModel);
      return;
    }
  } catch {
    /* catalogue unavailable; fall through to the OpenAI-compatible route */
  }
  const attempted = new Set();
  let lastError = { status: 503, message: "No 1min.ai API key is available. Create an account in the 1min.ai lane." };

  for (let round = 0; round < 8; round += 1) {
    const candidates = rotatedCandidates(attempted);
    if (!candidates.length) break;
    const entry = candidates[0];
    attempted.add(entry.email);

    let response;
    try {
      response = await fetch(`${API_BASE}/openai/v1/chat/completions`, {
        method: "POST",
        headers: upstreamHeaders(entry, stream),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(stream ? 300000 : 180000),
      });
    } catch (error) {
      const message = error?.message || String(error);
      noteFailure(entry, 0, message);
      lastError = { status: 502, message: `1min.ai request failed: ${message}` };
      continue;
    }

    if (!response.ok) {
      const raw = await response.text().catch(() => "");
      const message = errorText(raw, `1min.ai answered HTTP ${response.status}`);
      if (retryable(response.status)) {
        noteFailure(entry, response.status, message);
        lastError = { status: response.status, message, code: response.status === 402 ? "insufficient_credits" : response.status === 429 ? "rate_limited" : response.status === 401 || response.status === 403 ? "auth" : "upstream_error" };
        continue;
      }
      // Request-shaped refusal (bad model, invalid parameter, tools refused):
      // hand it straight back so chat_server's tool-retry logic sees it.
      noteFailure(entry, response.status, message);
      res.writeHead(response.status, { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: { message, code: String(response.status), upstreamStatus: response.status } }));
      return;
    }

    if (!stream) {
      const raw = await response.text();
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
      if (!parsed) {
        noteFailure(entry, 502, "1min.ai returned a non-JSON completion");
        lastError = { status: 502, message: "1min.ai returned a non-JSON completion." };
        continue;
      }
      if (parsed?.error) {
        const message = parsed.error?.message || JSON.stringify(parsed.error);
        noteFailure(entry, 500, message);
        lastError = { status: 502, message };
        continue;
      }
      noteSuccess(entry, parsed.model || wantedModel, parsed.usage || null);
      res.writeHead(200, { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(parsed));
      return;
    }

    // Streaming: upstream accepted the request, start the SSE response now.
    res.writeHead(200, {
      ...CORS,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();

    const state = { usage: null, model: wantedModel, error: "", errorCode: "" };
    let buffer = "";
    let clientGone = false;
    req.on("close", () => {
      clientGone = true;
    });
    try {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (clientGone) {
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
          break;
        }
        const text = decoder.decode(value, { stream: true });
        buffer += text;
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          inspectSseLine(line, state);
        }
        res.write(text);
      }
      if (buffer.trim()) inspectSseLine(buffer, state);
      if (!clientGone) {
        if (state.error) {
          noteFailure(entry, 502, state.error);
          sseChunk(res, { error: { message: state.error, code: state.errorCode || "onemin_upstream" } });
        } else {
          noteSuccess(entry, state.model, state.usage);
        }
        res.write("data: [DONE]\n\n");
        res.end();
      } else {
        noteSuccess(entry, state.model, state.usage);
      }
    } catch (error) {
      const message = error?.message || String(error);
      noteFailure(entry, 502, message);
      if (!clientGone) {
        try {
          sseChunk(res, { error: { message: `1min.ai stream interrupted: ${message}`, code: "onemin_stream" } });
          res.write("data: [DONE]\n\n");
          res.end();
        } catch {
          /* client gone */
        }
      }
    }
    return;
  }

  if (!res.headersSent) {
    res.writeHead(lastError.status || 503, { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ error: { message: lastError.message, code: lastError.code || "onemin_unavailable" } }));
  } else {
    try {
      sseChunk(res, { error: { message: lastError.message, code: lastError.code || "onemin_unavailable" } });
      res.write("data: [DONE]\n\n");
      res.end();
    } catch {
      /* client gone */
    }
  }
}

// --------------------------------------------------------------------------- //
// HTTP helpers
// --------------------------------------------------------------------------- //
function sendJson(res, status, payload) {
  const raw = JSON.stringify(payload);
  res.writeHead(status, {
    ...CORS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(raw),
    "Cache-Control": "no-store",
  });
  res.end(raw);
}

function readBody(req, limit = 24 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("Request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(Object.assign(new Error(`Invalid JSON: ${error.message}`), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function healthPayload() {
  const entries = poolEntries();
  const now = Date.now();
  const accounts = entries.map(entryView);
  const healthy = entries.filter((entry) => entry.cooldownUntil <= now || entry.cooldownUntil - now < 45000).length;
  return {
    ok: true,
    lane: "onemin",
    label: "1min.ai",
    version: 1,
    accounts: accounts.length,
    healthy,
    keys: accounts.length,
    readyKeys: entries.filter((entry) => entry.cooldownUntil <= now).length,
    status: accounts.length ? "ready" : "needs-key",
    note: accounts.length ? "" : "No 1min.ai API key yet. Create an account in the 1min.ai tab.",
    accountRows: accounts,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const route = url.pathname;
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS);
      res.end();
      return;
    }

    if (req.method === "GET" && (route === "/" || route === "/health")) {
      sendJson(res, 200, healthPayload());
      return;
    }

    if (req.method === "GET" && route === "/__bridge/state") {
      const entries = poolEntries();
      sendJson(res, 200, {
        ok: true,
        lane: "onemin",
        accounts: entries.map(entryView),
        usage: { recent: usageRecent },
        autoDeleteDead: false,
      });
      return;
    }

    if (req.method === "POST" && route === "/__bridge/config") {
      const body = await readBody(req);
      sendJson(res, 200, { ok: true, autoDeleteDead: Boolean(body.autoDeleteDead) });
      return;
    }

    if (req.method === "POST" && route === "/__bridge/prefer") {
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const entries = poolEntries();
      const target = entries.find((entry) => entry.email === email);
      if (!target) {
        sendJson(res, 404, { ok: false, error: { message: "No such 1min.ai account key.", code: "not_found" } });
        return;
      }
      target.cooldownUntil = 0;
      target.lastStatus = null;
      target.lastError = "";
      target.errorLevel = null;
      preferredEmail = email;
      cursor = 0;
      sendJson(res, 200, { ok: true, account: entryView(target) });
      return;
    }

    if (req.method === "GET" && route === "/v1/models") {
      try {
        const entries = await fetchModels();
        const normalized = entries
          .filter((row) => row && row.id)
          .map((row) => ({
            ...row,
            object: "model",
            owned_by: row.owned_by || row.provider || "1min.ai",
            provider: row.provider || row.owned_by || "1min.ai",
            name: row.name || row.id,
            native: row.native === true,
            api: row.native === true || row.api === "native" ? "native" : "openai",
          }));
        sendJson(res, 200, { object: "list", data: normalized });
      } catch (error) {
        const rows = catalogCache.rows.length
          ? catalogCache.rows
          : [
              ...FALLBACK_MODELS.map((id) => ({ id, object: "model", owned_by: "1min.ai", provider: "1min.ai", name: id, api: "openai", native: false })),
              ...NATIVE_FALLBACK_MODELS.map((id) => ({ id, object: "model", owned_by: "aws-bedrock", provider: "aws-bedrock", name: id, api: "native", native: true })),
            ];
        // Even with no key yet, list the fallback catalogue so the model
        // picker can be inspected; the chat call itself explains the missing
        // key.
        sendJson(res, 200, { object: "list", data: rows });
      }
      return;
    }

    if (req.method === "GET" && route === "/account") {
      const entries = poolEntries();
      const active = entries.find((entry) => entry.cooldownUntil <= Date.now()) || entries[0] || null;
      if (!active) {
        sendJson(res, 200, { ok: false, account: null, accounts: entries.length });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        account: {
          email: active.email,
          teamId: String(active.row.teamId || ""),
          status: active.row.status || "ACTIVE",
          credit: active.row.credit ?? null,
          keyTail: active.key.slice(-4),
        },
        accounts: entries.length,
      });
      return;
    }

    if (req.method === "POST" && route === "/v1/chat/completions") {
      const body = await readBody(req);
      await chatCompletions(body, req, res);
      return;
    }

    sendJson(res, 404, { error: { message: `Unknown route: ${route}`, code: "not_found" } });
  } catch (error) {
    const message = error?.message || String(error);
    log("request failed:", message);
    if (!res.headersSent) {
      sendJson(res, Number(error?.status) || 500, { error: { message, code: "onemin_bridge" } });
    } else {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
  }
});

loadCatalogCache();
refreshPool();
server.listen(PORT, HOST, () => {
  const entries = poolEntries();
  log(`listening on ${HOST}:${PORT} - ${entries.length} account key(s) in ${ACCOUNTS}`);
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
