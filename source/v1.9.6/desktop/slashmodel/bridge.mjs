#!/usr/bin/env node
/**
 * slashmodel bridge — loopback only, zero dependencies, Node 20+.
 *
 * Why a bridge instead of calling slashmodel from the page: their API sends no
 * CORS headers, and the account key must never sit in the renderer's JS heap
 * where any page script could read it. The page talks to 127.0.0.1:8796 with no
 * credentials; the bridge holds the key and the signup process.
 *
 * Routes (all CORS *):
 *   GET    /health                     { ok, keys, signingUp, baseUrl, version }
 *   GET    /keys                       [{ id, label, email, balance, keyMasked, key?: when ?reveal=1 }]
 *   POST   /keys                       { label, key }             manual add
 *   DELETE /keys/<id>                  remove
 *   GET    /v1/models                  slashmodel catalogue, annotated for the picker
 *   POST   /v1/chat/completions        proxied, streamed straight through
 *   POST   /signup                     { headful? } -> { jobId }
 *   GET    /jobs/<id>                  { status, logs[], result, error }
 *
 * The signup process is signup.js in this folder; its JSONL output is read back
 * so the key, email and balance land here without the page parsing stdout.
 */

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.SLASH_BRIDGE_PORT || 8796);
const UPSTREAM = process.env.SLASH_API_BASE || "https://api.slashmodel.com";
const VERSION = "1.0.0";

const DATA_DIR =
  process.env.SLASH_DATA_DIR ||
  path.join(process.env.LOCALAPPDATA || os.homedir(), "freeclaude", "slashmodel");
const KEYS_FILE = path.join(DATA_DIR, "keys.json");
const ACCOUNTS_FILE = path.join(DATA_DIR, "slashmodel_accounts.jsonl");
const FAILURES_FILE = path.join(DATA_DIR, "slashmodel_failures.jsonl");
const SIGNUP_SCRIPT = path.join(HERE, "signup.js");

fs.mkdirSync(DATA_DIR, { recursive: true });

/* ------------------------------------------------------------------ state */

function readKeys() {
  try {
    const rows = JSON.parse(fs.readFileSync(KEYS_FILE, "utf8"));
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function writeKeys(rows) {
  const tmp = `${KEYS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rows, null, 2), "utf8");
  fs.renameSync(tmp, KEYS_FILE);
}

function maskKey(key) {
  const text = String(key || "");
  if (text.length <= 12) return text ? "••••" : "";
  return `${text.slice(0, 7)}…${text.slice(-4)}`;
}

function publicKey(row) {
  return {
    id: row.id,
    label: row.label || "",
    email: row.email || "",
    balance: row.balance ?? null,
    keyMasked: maskKey(row.key),
    createdAt: row.createdAt || 0,
  };
}

/* ------------------------------------------------------------------- jobs */

const jobs = new Map();
let signupJob = null;

function newJob(kind) {
  const id = `j${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const job = {
    id,
    kind,
    status: "running",
    startedAt: Date.now(),
    endedAt: 0,
    logs: [],
    result: null,
    error: "",
  };
  jobs.set(id, job);
  return job;
}

function pushLog(job, line) {
  const text = String(line || "").replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
  if (!text) return;
  job.logs.push(text);
  if (job.logs.length > 400) job.logs.splice(0, job.logs.length - 400);
}

function tailJsonl(file) {
  try {
    const text = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
    const last = text.pop();
    return last ? JSON.parse(last) : null;
  } catch {
    return null;
  }
}

function startSignup({ headful = true } = {}) {
  if (signupJob && signupJob.status === "running") {
    return { error: "a signup is already running", jobId: signupJob.id };
  }
  if (!fs.existsSync(SIGNUP_SCRIPT)) {
    return { error: `signup.js missing at ${SIGNUP_SCRIPT}` };
  }

  const job = newJob("signup");
  signupJob = job;

  const args = [SIGNUP_SCRIPT, "--out", DATA_DIR, ...(headful ? ["--headful"] : [])];
  const child = spawn(process.execPath, args, {
    cwd: HERE,
    windowsHide: !headful,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "" },
  });

  job.pid = child.pid;

  const onLine = (line) => {
    pushLog(job, line);
    if (/turnstile ok|form filled|account created|verify|signed in|balance|api key|CREATED|FAILED/i.test(line)) {
      job.stage = line.replace(/^\[\d+\/\d+\]\s*/, "").replace(/^\s+/, "").slice(0, 160);
    }
  };

  let buffer = "";
  const consume = (chunk) => {
    buffer += chunk.toString("utf8");
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      onLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
    }
  };
  child.stdout.on("data", consume);
  child.stderr.on("data", consume);

  child.on("error", (err) => {
    job.status = "failed";
    job.error = err.message;
    job.endedAt = Date.now();
  });

  child.on("exit", (code) => {
    if (buffer) onLine(buffer);
    job.endedAt = Date.now();
    job.exitCode = code;

    const row = tailJsonl(ACCOUNTS_FILE);
    if (row && row.status === "ok") {
      const keys = readKeys();
      keys.unshift({
        id: `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        label: row.email || "slashmodel",
        email: row.email || "",
        balance: row.balance ?? null,
        key: row.apiKey || "",
        createdAt: Date.now(),
        source: "signup",
      });
      writeKeys(keys);
      job.status = "done";
      job.result = {
        email: row.email,
        balance: row.balance,
        hasKey: Boolean(row.apiKey),
        elapsed: row.elapsed,
      };
      if (!row.apiKey) {
        job.error = "account created and credit claimed, but no API key came back — open /keys and mint one";
      }
    } else {
      const fail = tailJsonl(FAILURES_FILE);
      job.status = "failed";
      job.error = fail?.error || `signup exited ${code}`;
      job.result = fail ? { email: fail.email, code: fail.code } : null;
    }
    if (signupJob === job) signupJob = job.status === "running" ? job : null;
  });

  return { jobId: job.id };
}

/* ----------------------------------------------------------------- upstream */

async function upstream(pathname, init = {}) {
  const key = pickKey(init.keyHint);
  if (!key) throw Object.assign(new Error("no slashmodel key saved"), { status: 409 });
  const headers = {
    authorization: `Bearer ${key}`,
    accept: init.accept || "application/json",
    ...(init.contentType ? { "content-type": init.contentType } : {}),
    "user-agent": "freeclaude/slashmodel-bridge",
  };
  return fetch(`${UPSTREAM}${pathname}`, {
    method: init.method || "GET",
    headers,
    body: init.body,
    duplex: init.body ? "half" : undefined,
  });
}

function pickKey(hint) {
  const keys = readKeys().filter((row) => row.key);
  if (!keys.length) return "";
  if (hint) {
    const hit = keys.find((row) => row.id === hint || row.key === hint);
    if (hit) return hit.key;
  }
  return keys[0].key;
}

/* ------------------------------------------------------------------ server */

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
  "access-control-allow-headers": "content-type,x-slash-key",
  "access-control-max-age": "86400",
};

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...CORS,
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error("invalid json"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const route = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS);
    res.end();
    return;
  }

  try {
    if (route === "/health") {
      return json(res, 200, {
        ok: true,
        version: VERSION,
        baseUrl: UPSTREAM,
        dataDir: DATA_DIR,
        keys: readKeys().filter((row) => row.key).length,
        signingUp: Boolean(signupJob && signupJob.status === "running"),
        signupScript: fs.existsSync(SIGNUP_SCRIPT),
      });
    }

    if (route === "/keys" && req.method === "GET") {
      const reveal = url.searchParams.get("reveal") === "1";
      const rows = readKeys().map((row) => (reveal ? { ...publicKey(row), key: row.key } : publicKey(row)));
      return json(res, 200, rows);
    }

    if (route === "/keys" && req.method === "POST") {
      const body = await readBody(req);
      const key = String(body.key || "").trim();
      if (!key) return json(res, 400, { error: "key required" });
      const rows = readKeys();
      rows.unshift({
        id: `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        label: String(body.label || "manual").slice(0, 80),
        email: String(body.email || "").slice(0, 120),
        balance: null,
        key,
        createdAt: Date.now(),
        source: "manual",
      });
      writeKeys(rows);
      return json(res, 200, { ok: true, count: rows.length });
    }

    const keyMatch = route.match(/^\/keys\/([\w-]+)$/);
    if (keyMatch && req.method === "DELETE") {
      const rows = readKeys();
      const next = rows.filter((row) => row.id !== keyMatch[1]);
      writeKeys(next);
      return json(res, 200, { ok: true, removed: rows.length - next.length });
    }

    if (route === "/signup" && req.method === "POST") {
      const body = await readBody(req).catch(() => ({}));
      const started = startSignup({ headful: body.headful !== false });
      if (started.error) return json(res, 409, started);
      return json(res, 200, started);
    }

    const jobMatch = route.match(/^\/jobs\/([\w-]+)$/);
    if (jobMatch && req.method === "GET") {
      const job = jobs.get(jobMatch[1]);
      if (!job) return json(res, 404, { error: "unknown job" });
      return json(res, 200, {
        id: job.id,
        status: job.status,
        stage: job.stage || "",
        logs: job.logs.slice(-120),
        result: job.result,
        error: job.error,
        startedAt: job.startedAt,
        endedAt: job.endedAt,
      });
    }

    if (route === "/v1/models" && req.method === "GET") {
      const upstreamRes = await upstream("/v1/models");
      const text = await upstreamRes.text();
      if (!upstreamRes.ok) return json(res, upstreamRes.status, { error: text.slice(0, 300) });
      const data = JSON.parse(text);
      const rows = (data.data || [])
        .filter((model) => (model.kind || "chat") === "chat" && model.status !== "inactive")
        .map((model) => ({
          id: model.id,
          name: model.display_name || model.name || model.id,
          provider: model.owned_by || "",
          context: model.context_length || 0,
          capabilities: model.capabilities || {},
          pricing: model.pricing || null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return json(res, 200, { object: "list", data: rows });
    }

    if (route === "/v1/chat/completions" && req.method === "POST") {
      const body = await readBody(req, 8 * 1024 * 1024);
      const upstreamRes = await upstream("/v1/chat/completions", {
        method: "POST",
        contentType: "application/json",
        accept: body.stream === false ? "application/json" : "text/event-stream",
        body: JSON.stringify(body),
        keyHint: req.headers["x-slash-key"],
      });
      res.writeHead(upstreamRes.status, {
        ...CORS,
        "content-type": upstreamRes.headers.get("content-type") || "text/event-stream",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      });
      if (!upstreamRes.body) {
        res.end();
        return;
      }
      const reader = upstreamRes.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
      return;
    }

    return json(res, 404, { error: "not found" });
  } catch (err) {
    const status = err?.status || 500;
    return json(res, status, { error: err?.message || "bridge error" });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`slashmodel bridge ${VERSION} on http://127.0.0.1:${PORT}`);
  console.log(`data: ${DATA_DIR}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
