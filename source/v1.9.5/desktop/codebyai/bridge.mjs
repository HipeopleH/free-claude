#!/usr/bin/env node
/**
 * CodeByAI bridge: the local face of the signup automation and the model lane.
 *
 * Loopback only. Two jobs:
 *   1. Run signups on demand and keep the account/key rows in JSONL.
 *   2. Proxy /v1/models and /v1/chat/completions to codebyai.net with a stored
 *      key, so cbai.js and chat.html never hold the secret themselves.
 *
 * A signup presses the site's own "Create key & claim $0.50" button, then
 * forwards that request through a free exit when the route has one, so the
 * one-time bonus is not capped by this PC's address.
 *
 * Contract consumed by cbai.js: /health, /keys, /v1/models,
 * /v1/chat/completions, /signup, /jobs/:id.
 *
 * Usage:
 *   node bridge.mjs                 start the server (default 127.0.0.1:8797)
 *   node bridge.mjs --signup 3      run three signups, print JSON, exit
 *   node bridge.mjs --signup 1 --free   register through a scanned free exit
 *   node bridge.mjs --until-key     run one signup, stop at the key dialog
 *   node bridge.mjs --port 8800
 */

import http from "node:http";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { signupAccount } from "./signup.mjs";
import { scanProxies, rememberProxy } from "./proxies.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// The desktop app passes CBAI_HOME so accounts and the Edge profile live in
// %LOCALAPPDATA%\freeclaude\codebyai instead of inside the install folder.
const HOME = process.env.CBAI_HOME ? join(process.env.CBAI_HOME) : HERE;
const ACCOUNTS_FILE = join(HOME, "codebyai_accounts.jsonl");
const FAILURES_FILE = join(HOME, "codebyai_failures.jsonl");
const PROFILE_DIR = process.env.CBAI_PROFILE || join(HOME, "profiles", "edge");
const MAX_PROXY_TRIES = 5;
// One-token probe used to prove a freshly minted key actually has balance.
const PROBE_MODEL = process.env.CBAI_PROBE_MODEL || "qwen3.8-flash";

const DEFAULT_PORT = Number(process.env.CBAI_PORT || 8797);
const UPSTREAM = "https://www.codebyai.net";
const CHAT_URL = `${UPSTREAM}/api/agent/v1/chat/completions`;
const MODELS_URL = `${UPSTREAM}/api/model-prices`;

mkdirSync(HOME, { recursive: true });
mkdirSync(PROFILE_DIR, { recursive: true });

/* --------------------------------------------------------------- accounts */

function readJsonl(file) {
  if (!existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      /* a torn last line from a crash is not a reason to fail the read */
    }
  }
  return rows;
}

function loadAccounts() {
  return readJsonl(ACCOUNTS_FILE);
}

function appendRow(file, row) {
  appendFileSync(file, `${JSON.stringify(row)}\n`, "utf8");
}

// CodeByAI can expire or revoke a key without warning. Remember rejected keys
// for a while so every chat turn does not re-probe all of them and surface a
// raw upstream JSON body. A new signup adds a fresh key that is not in here.
const deadKeys = new Map();
const DEAD_KEY_TTL_MS = 30 * 60 * 1000;

function isKeyDead(key) {
  if (!key) return true;
  const row = deadKeys.get(key);
  if (!row) return false;
  if (Date.now() - row.at > DEAD_KEY_TTL_MS) {
    deadKeys.delete(key);
    return false;
  }
  return true;
}

function markKeyDead(key, status, reason) {
  if (key) deadKeys.set(key, { status, reason: String(reason || "").slice(0, 200), at: Date.now() });
}

function publicKeys() {
  return loadAccounts()
    .filter((row) => row.status === "ok")
    .map((row, index) => ({
      id: index + 1,
      email: row.email,
      username: row.username,
      hasKey: Boolean(row.apiKey),
      apiKey: row.apiKey ? `${row.apiKey.slice(0, 8)}...${row.apiKey.slice(-4)}` : null,
      created: row.ts,
      invalid: Boolean(row.apiKey) && isKeyDead(row.apiKey),
    }));
}

/* ----------------------------------------------------------------- models */

const PROVIDER_NAMES = {
  claude: "Anthropic",
  anthropic: "Anthropic",
  gpt: "OpenAI",
  openai: "OpenAI",
  o: "OpenAI",
  gemini: "Google",
  google: "Google",
  grok: "xAI",
  xai: "xAI",
  deepseek: "DeepSeek",
  qwen: "Alibaba",
  alibaba: "Alibaba",
  mimo: "Mimo",
};

function providerOf(type) {
  const key = String(type || "").toLowerCase();
  return PROVIDER_NAMES[key] || (key ? key[0].toUpperCase() + key.slice(1) : "CodeByAI");
}

let modelsCache = { at: 0, rows: [] };

async function loadModels(force = false) {
  if (!force && modelsCache.rows.length && Date.now() - modelsCache.at < 10 * 60 * 1000) {
    return modelsCache.rows;
  }

  const res = await fetch(MODELS_URL, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`model catalog -> HTTP ${res.status}`);
  const body = await res.json();

  const seen = new Set();
  const rows = [];
  for (const row of body.modelPrices || []) {
    const id = String(row.modelName || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rows.push({
      id,
      name: id,
      provider: providerOf(row.modelType),
      // The catalog does not publish context windows; 200k is the floor for
      // the Claude/GPT families this lane fronts and is only a display value.
      context: 200000,
      available: true,
    });
  }

  rows.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
  modelsCache = { at: Date.now(), rows };
  return rows;
}

/* ------------------------------------------------------------------- jobs */

const jobs = new Map();
let signingUp = false;

/**
 * A key can be minted fine and still be useless: when the $0.50 onboarding
 * bonus was already claimed at the exit address, chat answers 403 "reach the
 * limit of user's quota". Probe once so the job never reports such a key as a
 * success, then let the caller move to another exit.
 */
async function ensureBalance(account, log) {
  if (!account.apiKey) return account;
  let status = 0;
  let reason = "";
  try {
    const res = await fetch(CHAT_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${account.apiKey}`,
      },
      body: JSON.stringify({
        model: PROBE_MODEL,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
        stream: false,
      }),
      signal: AbortSignal.timeout(45000),
    });
    await res.text().catch(() => "");
    if (res.ok) {
      log("key verified: upstream accepted a chat request");
      return account;
    }
    status = res.status;
    reason = res.statusText;
  } catch (err) {
    reason = String(err?.message || err);
  }

  if (status === 401 || status === 402 || status === 403 || status === 429) {
    log(`key unusable (HTTP ${status}): retrying with another exit`);
    return { ...account, rewardLimited: true };
  }
  // 400/404 (model name), 5xx or a network hiccup is not proof the key is
  // dead; keep it rather than throwing away a fresh account.
  log(`key not verified (${status || "network"}): ${String(reason).slice(0, 120)}; keeping it`);
  return account;
}

/**
 * One signup, either direct or through free exits. The free route keeps the
 * page, both Turnstile widgets and the mailbox on this PC (Cloudflare clears
 * them reliably there) and sends the two per-address calls - registration and
 * key creation - through scanned exits. The batch means a dead create exit
 * does not throw away the account that was just registered.
 */
async function attemptSignup({
  mode = "direct",
  proxy = "",
  proxies = [],
  provider,
  log,
  stopAtKey = false,
  keepOpen = false,
}) {
  if (proxy) {
    let account = await signupAccount({
      profileDir: PROFILE_DIR,
      provider,
      log,
      registerProxy: proxy,
      keyProxies: [proxy],
      stopAtKey,
      keepOpen,
    });
    account = await ensureBalance(account, log);
    if (account.rewardLimited) {
      throw new Error(`REWARD_RATE_LIMITED: exit ${proxy} already claimed the $0.50 bonus`);
    }
    rememberProxy(HOME, account.keyProxy || proxy);
    return { ...account, registerProxy: proxy };
  }
  // The desktop app hands us the Proxy page route as a list of exits. This
  // lane does not pick proxies of its own any more: an empty list means the
  // user chose Direct.
  const candidates = proxies.map((row) => String(row || "").trim()).filter(Boolean);
  if (candidates.length) {
    const tried = new Set();
    for (const candidate of candidates) {
      if (tried.has(candidate)) continue;
      tried.add(candidate);
      log(`trying route exit ${candidate}`);
      try {
        let account = await signupAccount({
          profileDir: PROFILE_DIR,
          provider,
          log,
          registerProxy: candidate,
          keyProxies: candidates,
          stopAtKey,
          keepOpen,
        });
        if (!stopAtKey) account = await ensureBalance(account, log);
        if (account.rewardLimited) {
          log(`key from ${candidate} has no balance; trying another route exit`);
          continue;
        }
        rememberProxy(HOME, account.keyProxy || candidate);
        log(`key used exit ${account.keyProxy || candidate}`);
        return { ...account, registerProxy: candidate };
      } catch (err) {
        const message = String(err?.message || err);
        log(`exit ${candidate} failed: ${message.slice(0, 180)}`);
      }
    }
    throw new Error("no exit from the saved proxy route could complete a signup with the $0.50 bonus");
  }

  if (mode !== "free") {
    let account = await signupAccount({ profileDir: PROFILE_DIR, provider, log, stopAtKey, keepOpen });
    if (!stopAtKey) account = await ensureBalance(account, log);
    // The key is real but this address already claimed the onboarding bonus,
    // so it has no balance and every chat call returns 403 quota. Report it
    // instead of shipping a dead key; the fix is a proxy route on the Proxy page.
    if (account.rewardLimited && !stopAtKey) {
      throw new Error(
        "REWARD_RATE_LIMITED: this PC's IP already claimed the $0.50 bonus; choose a proxy route on the Proxy page",
      );
    }
    return account;
  }

  const tried = new Set();
  for (let round = 1; round <= 2; round += 1) {
    log(`--- free route, scan ${round}/2 ---`);
    const live = (await scanProxies({ home: HOME, need: MAX_PROXY_TRIES, log })).filter((row) => !tried.has(row));
    if (!live.length) {
      log("no live free proxy answered");
      break;
    }
    for (const candidate of live) {
      tried.add(candidate);
      log(`trying free exit ${candidate}`);
      try {
        let account = await signupAccount({
          profileDir: PROFILE_DIR,
          provider,
          log,
          registerProxy: candidate,
          keyProxies: live,
          stopAtKey,
          keepOpen,
        });
        if (!stopAtKey) account = await ensureBalance(account, log);
        if (account.rewardLimited) {
          log(`key from ${candidate} has no balance; retrying with another exit`);
          continue;
        }
        rememberProxy(HOME, account.keyProxy || candidate);
        log(`key used exit ${account.keyProxy || candidate}`);
        return { ...account, registerProxy: candidate };
      } catch (err) {
        const message = String(err?.message || err);
        log(`exit ${candidate} failed: ${message.slice(0, 180)}`);
      }
    }
  }
  throw new Error("no free proxy could complete a signup with the $0.50 bonus");
}

function startJob({ count = 1, provider, mode = "direct", proxy = "", proxies = [] } = {}) {
  const job = {
    id: `job_${Date.now().toString(36)}`,
    status: "running",
    logs: [],
    error: null,
    accounts: [],
    createdAt: new Date().toISOString(),
  };
  jobs.set(job.id, job);

  const log = (line) => {
    const stamped = `${new Date().toISOString().slice(11, 19)} ${line}`;
    job.logs.push(stamped);
    if (job.logs.length > 500) job.logs.splice(0, 250);
    console.log(stamped);
  };

  signingUp = true;
  (async () => {
    for (let index = 0; index < count; index += 1) {
      log(`--- signup ${index + 1}/${count} ---`);
      try {
        const account = await attemptSignup({ mode, proxy, proxies, provider, log });
        appendRow(ACCOUNTS_FILE, account);
        job.accounts.push({ email: account.email, hasKey: Boolean(account.apiKey), proxy: account.keyProxy || account.registerProxy || null });
        log(`ok ${account.email} in ${account.elapsed}s${account.apiKey ? " with key" : ""}${account.keyProxy || account.registerProxy ? ` via ${account.keyProxy || account.registerProxy}` : ""}`);
      } catch (err) {
        const message = String(err?.message || err);
        appendRow(FAILURES_FILE, {
          status: "fail",
          error: message,
          ts: new Date().toISOString(),
        });
        job.error = message;
        log(`fail: ${message}`);
      }
    }

    job.status = job.accounts.length > 0 ? "done" : "fail";
    if (job.status === "done") job.error = job.accounts.length < count ? job.error : null;
    signingUp = false;
    log("job finished");
  })();

  return job;
}

/* ------------------------------------------------------------------ proxy */

function keyRing() {
  return loadAccounts().filter((row) => row.status === "ok" && row.apiKey);
}

function upstreamErrorText(text, status) {
  let detail = String(text || "").trim();
  try {
    let parsed = JSON.parse(detail);
    for (let depth = 0; depth < 3 && parsed && typeof parsed === "object"; depth += 1) {
      const nested = parsed.error ?? parsed.message;
      if (nested && typeof nested === "object") {
        parsed = nested;
        continue;
      }
      if (typeof nested === "string" && nested.trim()) {
        parsed = nested.trim();
        if (!/^[{[]/.test(parsed)) break;
        try {
          parsed = JSON.parse(parsed);
        } catch {
          break;
        }
        continue;
      }
      break;
    }
    if (typeof parsed === "string" && parsed.trim()) detail = parsed.trim();
    else if (parsed && typeof parsed === "object") {
      detail = String(parsed.message || parsed.code || "").trim() || detail;
    }
  } catch {
    /* plain text upstream error */
  }
  return (detail || `HTTP ${status}`).slice(0, 400);
}

function looksLikeDeadKey(status, message) {
  if (status === 401) return true;
  if (status !== 403) return false;
  return /invalid key|api[-_ ]?key.*(?:invalid|expired)|unauthorized|invalid token|expired/i.test(message);
}

async function proxyChat(req, res, payload) {
  const all = keyRing();
  if (!all.length) {
    return sendJson(res, 503, {
      error: { message: "No CodeByAI API key yet. Open the control center, CodeByAI, and press Create account." },
    });
  }
  const keys = all.filter((account) => !isKeyDead(account.apiKey));
  if (!keys.length) {
    const example = deadKeys.values().next().value?.reason || "Invalid key! Your api-key is invalid or expired";
    return sendJson(res, 401, {
      error: {
        code: "auth",
        message: `All ${all.length} saved CodeByAI key(s) were rejected by CodeByAI: ${example}. Create a fresh account on the CodeByAI tab, or pick a model on another lane.`,
        hint: "CodeByAI keys can expire or be revoked. Open the control center, CodeByAI, and press Create account to mint a new key.",
      },
    });
  }

  const body = JSON.stringify(payload);
  let last = { status: 502, message: "no upstream attempt" };
  let authRejected = 0;

  for (const account of keys) {
    let upstream;
    try {
      upstream = await fetch(CHAT_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${account.apiKey}`,
        },
        body,
      });
    } catch (err) {
      last = { status: 502, message: err.message };
      continue;
    }

    if (!upstream.ok) {
      const raw = await upstream.text().catch(() => "");
      const message = upstreamErrorText(raw, upstream.status);
      last = { status: upstream.status, message };
      if (looksLikeDeadKey(upstream.status, message)) {
        markKeyDead(account.apiKey, upstream.status, message);
        authRejected += 1;
      }
      // Bad key or exhausted balance: try the next account, not the same one.
      if ([401, 402, 403, 429].includes(upstream.status)) continue;
      break;
    }

    res.writeHead(200, {
      "content-type": upstream.headers.get("content-type") || "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });

    try {
      for await (const chunk of upstream.body) res.write(chunk);
      res.end();
    } catch {
      res.destroy();
    }
    return;
  }

  // Every usable key was rejected for auth: say that once, plainly, instead
  // of echoing the upstream JSON or making the user decode a 403.
  const live = all.filter((account) => !isKeyDead(account.apiKey));
  if (!live.length && authRejected > 0) {
    return sendJson(res, 401, {
      error: {
        code: "auth",
        message: `All ${all.length} saved CodeByAI key(s) were rejected by CodeByAI: ${last.message}. Create a fresh account on the CodeByAI tab, or pick a model on another lane.`,
        hint: "CodeByAI keys can expire or be revoked. Open the control center, CodeByAI, and press Create account to mint a new key.",
      },
    });
  }

  return sendJson(res, last.status >= 400 ? last.status : 502, {
    error: { message: last.message },
  });
}

/* ------------------------------------------------------------------- http */

function cors(res) {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type, authorization");
  res.setHeader("access-control-max-age", "86400");
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
    if (chunks.reduce((sum, part) => sum + part.length, 0) > 8 * 1024 * 1024) {
      throw new Error("request body over 8 MiB");
    }
  }
  if (!chunks.length) return null;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function createServer() {
  return http.createServer(async (req, res) => {
    cors(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;

    try {
      if (req.method === "GET" && path === "/health") {
        const ring = keyRing();
        const usable = ring.filter((row) => !isKeyDead(row.apiKey)).length;
        return sendJson(res, 200, {
          ok: true,
          signingUp,
          accounts: loadAccounts().filter((row) => row.status === "ok").length,
          keys: ring.length,
          usable,
          rejected: ring.length - usable,
        });
      }

      if (req.method === "GET" && path === "/keys") {
        return sendJson(res, 200, publicKeys());
      }

      if (req.method === "GET" && path === "/v1/models") {
        const rows = await loadModels();
        return sendJson(res, 200, { object: "list", data: rows });
      }

      if (req.method === "POST" && path === "/v1/chat/completions") {
        const body = await readBody(req);
        if (!body || !Array.isArray(body.messages)) {
          return sendJson(res, 400, { error: { message: "messages[] is required" } });
        }
        const model = String(body.model || "").replace(/^cbai:/, "");
        if (!model) return sendJson(res, 400, { error: { message: "model is required" } });
        return proxyChat(req, res, { ...body, model });
      }

      if (req.method === "POST" && path === "/signup") {
        if (signingUp) {
          return sendJson(res, 409, { error: { message: "a signup is already running" } });
        }
        const body = (await readBody(req)) || {};
        const count = Math.max(1, Math.min(Number(body.count) || 1, 10));
        const mode = String(body.mode || "").trim().toLowerCase() === "free" ? "free" : "direct";
        const proxy = typeof body.proxy === "string" ? body.proxy.trim() : "";
        const proxies = Array.isArray(body.proxies)
          ? body.proxies.map((row) => String(row || "").trim()).filter(Boolean)
          : [];
        const job = startJob({ count, provider: body.provider, mode, proxy, proxies });
        return sendJson(res, 202, { jobId: job.id });
      }

      const jobMatch = path.match(/^\/jobs\/([a-z0-9_]+)$/i);
      if (req.method === "GET" && jobMatch) {
        const job = jobs.get(jobMatch[1]);
        if (!job) return sendJson(res, 404, { error: { message: "unknown job" } });
        return sendJson(res, 200, {
          id: job.id,
          status: job.status,
          error: job.error,
          accounts: job.accounts,
          logs: job.logs.slice(-60),
        });
      }

      return sendJson(res, 404, { error: { message: "not found" } });
    } catch (err) {
      return sendJson(res, 500, { error: { message: String(err?.message || err) } });
    }
  });
}

/* -------------------------------------------------------------------- cli */

function parseArgs(argv) {
  const out = { signup: 0, port: DEFAULT_PORT, provider: undefined, untilKey: false, mode: "direct", proxy: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--signup") {
      const value = Number(argv[index + 1]);
      out.signup = Number.isFinite(value) && value > 0 ? value : 1;
      if (Number.isFinite(value) && value > 0) index += 1;
    } else if (arg === "--port") {
      const value = Number(argv[index + 1]);
      if (Number.isFinite(value) && value > 0) {
        out.port = value;
        index += 1;
      }
    } else if (arg === "--mail") {
      out.provider = argv[index + 1];
      index += 1;
    } else if (arg === "--free") {
      out.mode = "free";
    } else if (arg === "--proxy") {
      out.proxy = String(argv[index + 1] || "").trim();
      index += 1;
    } else if (arg === "--until-key") {
      out.untilKey = true;
      out.signup = Math.max(out.signup, 1);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.signup > 0) {
  (async () => {
    const results = [];
    for (let index = 0; index < args.signup; index += 1) {
      console.log(`--- signup ${index + 1}/${args.signup} ---`);
      try {
        const account = await attemptSignup({
          mode: args.mode,
          proxy: args.proxy,
          provider: args.provider,
          log: (line) => console.log(line),
          stopAtKey: args.untilKey,
          keepOpen: args.untilKey,
        });
        if (account.status === "paused") {
          console.log("paused: Edge is left open on the Create New API Key dialog");
          console.log(`login: ${account.email} / ${account.password}`);
          if (account.registerProxy) console.log(`register exit: ${account.registerProxy}`);
          results.push(account);
          console.log(JSON.stringify(results, null, 2));
          return;
        }
        appendRow(ACCOUNTS_FILE, account);
        results.push(account);
        console.log(`ok ${account.email}${account.apiKey ? " key captured" : " no key returned"}${account.keyProxy || account.registerProxy ? ` via ${account.keyProxy || account.registerProxy}` : ""}`);
      } catch (err) {
        const message = String(err?.message || err);
        appendRow(FAILURES_FILE, { status: "fail", error: message, ts: new Date().toISOString() });
        results.push({ status: "fail", error: message });
        console.error(`fail ${message}`);
      }
    }
    console.log(JSON.stringify(results, null, 2));
    process.exit(results.some((row) => row.status === "ok" || row.status === "paused") ? 0 : 1);
  })();
} else {
  const server = createServer();
  server.listen(args.port, "127.0.0.1", () => {
    console.log(`codebyai bridge on http://127.0.0.1:${args.port}`);
    console.log(`accounts: ${ACCOUNTS_FILE}`);
    console.log(`profile:  ${PROFILE_DIR}`);
  });
  server.on("error", (err) => {
    console.error(`bridge failed: ${err.message}`);
    process.exit(1);
  });
}
