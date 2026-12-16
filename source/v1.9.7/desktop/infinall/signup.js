#!/usr/bin/env node
/**
 * Infinall.ai signup automation — zero dependencies, Node 18+.
 *
 * Temp mail: temp-mail.io (free HTTP API, rotating domains).
 * Optional proxy: HTTP CONNECT tunnel (rotates the identify IP bucket).
 *
 * Flow:
 *   1. create disposable inbox -> address (rejected domains auto-rotate)
 *   2. POST /auth/identify { email }           -> sessionId
 *   3. poll inbox for the 6-digit code
 *   4. POST /auth/verify  { sessionId, code }  -> accessToken, userId, isNewUser
 *
 * Run:
 *   node signup.js
 *   node signup.js --count 5 --proxy "http://user:pass@host:port"
 *
 * Every email prints one explicit outcome line. Failures name the cause.
 */

"use strict";

const https = require("https");
const net = require("net");
const tls = require("tls");
const fs = require("fs");
const path = require("path");

// --------------------------------------------------------------------------- //
// config
// --------------------------------------------------------------------------- //
const CONFIG = {
  apiBase: process.env.INFINALL_API || "https://api.infinall.ai/api/v1",
  appOrigin: "https://app.infinall.ai",
  mailApi: process.env.MAIL_API || "https://api.internal.temp-mail.io/api/v3",
  count: 1,
  timeoutSec: 180,
  // The temp-mail API is not rate limited by Infinall and does not need the
  // paid proxy. Poll slowly and directly: every poll through the proxy is
  // billed bandwidth for a request the proxy cannot help.
  pollSec: 8,
  accountGapSec: 10,
  maxDomainRotations: 8,
  referral: process.env.INFINALL_REFERRAL || null,
  out: ".",
  dryRun: false,
  jsonOut: false,
  proxy: process.env.HTTPS_PROXY || process.env.INFINALL_PROXY || null,
};

const APP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/plain, */*",
  Origin: CONFIG.appOrigin,
  Referer: CONFIG.appOrigin + "/",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

const OTP_RE = /\b(\d{6})\b/g;
const HINT_RE = /(code|otp|verification|verify|passcode)/i;
const MAX_RATE_WAIT_MS = 15 * 60 * 1000;

// --------------------------------------------------------------------------- //
// cookie jar — /auth/verify hands back the refresh cookie, not a refresh token
// --------------------------------------------------------------------------- //
const JAR = new Map();

function absorbCookies(headers) {
  const raw = headers && headers["set-cookie"];
  if (!raw) return;
  for (const line of [].concat(raw)) {
    const pair = String(line).split(";")[0];
    const at = pair.indexOf("=");
    if (at <= 0) continue;
    JAR.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
}

function cookieHeader() {
  return [...JAR].map(([k, v]) => `${k}=${v}`).join("; ");
}

// --------------------------------------------------------------------------- //
// tiny utils
// --------------------------------------------------------------------------- //
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (n) => Math.random().toString(36).slice(2, 2 + n);
const log = (tag, msg) =>
  (CONFIG.jsonOut ? process.stderr : process.stdout).write(`${tag} ${msg}\n`);

function stripHtml(html) {
  return String(html || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&[a-z]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function pickCode(text) {
  const matches = [...String(text).matchAll(OTP_RE)].map((m) => m[1]);
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];

  let best = matches[0];
  let bestScore = -1;
  const lower = text.toLowerCase();
  for (const code of matches) {
    const at = lower.indexOf(code);
    let score = 0;
    const re = new RegExp(HINT_RE.source, "gi");
    let m;
    while ((m = re.exec(lower))) if (Math.abs(m.index - at) < 80) score++;
    if (score > bestScore) {
      best = code;
      bestScore = score;
    }
  }
  return best;
}

class ApiError extends Error {
  constructor(status, code, message, retryAfter) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

// --------------------------------------------------------------------------- //
// HTTP — https.request, optional HTTP CONNECT proxy (zero-dep)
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
        const statusLine = head.slice(0, idx).split("\r\n")[0];
        if (!/^HTTP\/1\.[01] 200/.test(statusLine)) {
          sock.destroy();
          return cb(new Error(`proxy CONNECT failed: ${statusLine}`));
        }
        const secure = tls.connect(
          { socket: sock, servername: opts.host },
          () => cb(null, secure)
        );
        secure.once("error", cb);
      };

      sock.once("error", cb);
      sock.on("data", onData);
    },
  });
}

let _agent = null;
function getAgent() {
  if (!_agent) _agent = CONFIG.proxy ? proxyAgent(CONFIG.proxy) : new https.Agent({ keepAlive: true });
  return _agent;
}

/** Temp mail never needs the paid exit; use this for anything non-Infinall. */
const directAgent = new https.Agent({ keepAlive: true });

function request({ url, method = "GET", headers = {}, body, direct = false }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body ? Buffer.from(typeof body === "string" ? body : JSON.stringify(body)) : null;
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method,
        headers: {
          ...headers,
          ...(payload ? { "Content-Length": payload.length } : {}),
        },
        agent: direct ? directAgent : getAgent(),
        timeout: 30000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, json, text, headers: res.headers });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("request timeout")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function fetchJson(opts, tries = 4) {
  for (let n = 1; n <= tries; n++) {
    let res;
    try {
      res = await request(opts);
    } catch (err) {
      if (n < tries) {
        await sleep(Math.min(15000, 2 ** n * 1000));
        continue;
      }
      throw new ApiError(0, "NETWORK", `network error: ${err.message}`);
    }

    if (res.status === 429) {
      const retryAfter =
        Number(res.json?.retryAfter) ||
        Number(res.headers["retry-after"]) ||
        Math.min(60, 2 ** n);
      if (n < tries) {
        const waitMs = Math.min(MAX_RATE_WAIT_MS, retryAfter * 1000);
        log("[~]", `rate limited — waiting ${Math.ceil(waitMs / 1000)}s`);
        await sleep(waitMs + 1000);
        continue;
      }
      throw new ApiError(429, "RATE_LIMIT", `rate limited (retryAfter=${retryAfter}s)`, retryAfter);
    }

    if (res.status === 403) {
      throw new ApiError(403, "DOMAIN_BLOCKED", "403 forbidden — domain rejected at edge");
    }

    absorbCookies(res.headers);
    return res;
  }
}

// --------------------------------------------------------------------------- //
// temp-mail.io provider
// --------------------------------------------------------------------------- //
const mail = {
  async createInbox() {
    const r = await fetchJson({
      url: `${CONFIG.mailApi}/email/new`,
      method: "POST",
      direct: true,
      headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": "Mozilla/5.0" },
      body: {},
    });
    if (r.status !== 200 || !r.json?.email) {
      throw new ApiError(r.status, "MAILBOX", `mailbox create ${r.status}: ${(r.text || "").slice(0, 100)}`);
    }
    return { address: r.json.email, token: r.json.token };
  },

  async waitForCode(inbox, timeoutSec) {
    const deadline = Date.now() + timeoutSec * 1000;
    const seen = new Set();
    const url = `${CONFIG.mailApi}/email/${inbox.address}/messages`;

    while (Date.now() < deadline) {
      const r = await fetchJson({
        url,
        direct: true,
        headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
      });
      const list = Array.isArray(r.json) ? r.json : [];
      for (const m of list) {
        const id = String(m.id ?? m._id ?? m.created_at);
        if (seen.has(id)) continue;
        const body = `${m.subject || ""}\n${m.body_text || ""}\n${stripHtml(m.body_html)}`;
        seen.add(id);
        const code = pickCode(body);
        if (code) return code;
      }
      await sleep(CONFIG.pollSec * 1000 + Math.random() * 1500);
    }
    return null;
  },
};

// --------------------------------------------------------------------------- //
// infinall
// --------------------------------------------------------------------------- //
function appHeaders() {
  const jar = cookieHeader();
  return jar ? { ...APP_HEADERS, Cookie: jar } : { ...APP_HEADERS };
}

async function identify(email) {
  const r = await fetchJson({
    url: `${CONFIG.apiBase}/auth/identify`,
    method: "POST",
    headers: appHeaders(),
    body: { email },
  });

  if (r.status === 200 && r.json?.data?.sessionId) return r.json.data.sessionId;

  if (r.status === 400 && /permanent email/i.test(r.text || "")) {
    throw new ApiError(400, "DISPOSABLE", "domain rejected — disposable email");
  }
  throw new ApiError(r.status, "IDENTIFY", `identify ${r.status}: ${(r.text || "").slice(0, 110)}`);
}

async function verify(sessionId, code, referral) {
  const payload = { sessionId, code };
  if (referral) payload.referralCode = referral;
  const r = await fetchJson({
    url: `${CONFIG.apiBase}/auth/verify`,
    method: "POST",
    headers: appHeaders(),
    body: payload,
  });
  if (r.status !== 200 || !r.json?.data?.accessToken) {
    throw new ApiError(r.status, "VERIFY", `verify ${r.status}: ${(r.text || "").slice(0, 110)}`);
  }
  return r.json.data;
}

// --------------------------------------------------------------------------- //
// one account — rotates inbox while the domain is rejected
// --------------------------------------------------------------------------- //
async function signupOne(index, total) {
  const tag = `[${index + 1}/${total}]`;
  const started = Date.now();

  for (let attempt = 1; attempt <= CONFIG.maxDomainRotations; attempt++) {
    let inbox;
    try {
      inbox = await mail.createInbox();
    } catch (err) {
      return fail(tag, null, err, started);
    }
    const email = inbox.address;

    let sessionId;
    try {
      sessionId = await identify(email);
      log(tag, `${email}  identify ok`);
    } catch (err) {
      if (err.code === "DISPOSABLE" || err.code === "DOMAIN_BLOCKED") {
        log(tag, `${email}  domain rejected — rotating inbox`);
        continue;
      }
      return fail(tag, email, err, started);
    }

    if (CONFIG.dryRun) return { status: "identified", email, sessionId, elapsed: 0 };

    try {
      const code = await mail.waitForCode(inbox, CONFIG.timeoutSec);
      if (!code) throw new ApiError(0, "NO_CODE", `no OTP arrived within ${CONFIG.timeoutSec}s`);
      log(tag, `${email}  code received`);

      const data = await verify(sessionId, code, CONFIG.referral);
      return {
        status: "ok",
        email,
        userId: data.userId,
        isNewUser: data.isNewUser,
        accessToken: data.accessToken,
        refreshToken: data.refreshToken ?? null,
        cookies: Object.fromEntries(JAR),
        elapsed: ((Date.now() - started) / 1000).toFixed(1),
        ts: new Date().toISOString(),
      };
    } catch (err) {
      return fail(tag, email, err, started);
    }
  }

  return fail(tag, null, new ApiError(0, "NO_DOMAIN", `${CONFIG.maxDomainRotations} domains rejected`), started);
}

function fail(tag, email, err, started) {
  return {
    status: "fail",
    email,
    code: err?.code || "ERROR",
    error: err?.message || String(err),
    elapsed: ((Date.now() - started) / 1000).toFixed(1),
    ts: new Date().toISOString(),
  };
}

// --------------------------------------------------------------------------- //
// reporting + persistence
// --------------------------------------------------------------------------- //
function appendJsonl(file, row) {
  fs.appendFileSync(file, JSON.stringify(row) + "\n", "utf8");
}

function shortReason(row) {
  switch (row.code) {
    case "DOMAIN_BLOCKED":
      return "domain blocked (403)";
    case "DISPOSABLE":
      return "domain flagged as disposable (400)";
    case "RATE_LIMIT":
      return "identify rate limit — proxy/rotate IP";
    case "NO_CODE":
      return row.error;
    case "NO_DOMAIN":
      return row.error;
    default:
      return row.error || "unknown error";
  }
}

function parseArgs(argv) {
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case "--count": CONFIG.count = Math.max(1, parseInt(next(), 10) || 1); break;
      case "--timeout": CONFIG.timeoutSec = Math.max(30, parseInt(next(), 10) || 180); break;
      case "--poll": CONFIG.pollSec = Math.max(1, parseInt(next(), 10) || 4); break;
      case "--gap": CONFIG.accountGapSec = Math.max(0, parseInt(next(), 10) || 0); break;
      case "--proxy": CONFIG.proxy = next(); break;
      case "--referral": CONFIG.referral = next(); break;
      case "--out": CONFIG.out = next(); break;
      case "--json": CONFIG.jsonOut = true; break;
      case "--dry-run": CONFIG.dryRun = true; break;
      case "-h":
      case "--help":
        console.log(
          [
            "usage: node signup.js [options]",
            "  --count N       accounts to create (default 1)",
            "  --proxy URL     HTTP proxy, e.g. http://user:pass@host:port",
            "  --timeout S     seconds to wait per OTP (default 180)",
            "  --gap S         seconds between accounts (default 10)",
            "  --referral CODE optional referral code",
            "  --out DIR       output directory (default .)",
            "  --json          print the result as one JSON line on stdout",
            "  --dry-run       inbox + identify only",
          ].join("\n")
        );
        process.exit(0);
        break;
      default:
        console.error(`unknown flag: ${a}`);
        process.exit(2);
    }
  }
}

async function main() {
  if (typeof fetch !== "function") {
    console.error("Node 18+ required.");
    process.exit(2);
  }
  parseArgs(process.argv);

  const outDir = path.resolve(CONFIG.out);
  fs.mkdirSync(outDir, { recursive: true });
  const accountsFile = path.join(outDir, "infinall_accounts.jsonl");
  const failuresFile = path.join(outDir, "infinall_failures.jsonl");

  log("[*]", `infinall signup — ${CONFIG.count} account(s)` +
    (CONFIG.proxy ? " via proxy" : "") + (CONFIG.dryRun ? " [dry-run]" : ""));

  const outcomes = [];
  for (let i = 0; i < CONFIG.count; i++) {
    const row = await signupOne(i, CONFIG.count);
    outcomes.push(row);

    if (row.status === "ok" || row.status === "identified") {
      appendJsonl(accountsFile, row);
      const token = row.accessToken ? row.accessToken.slice(0, 14) + "..." : "—";
      log("[+]", `${row.email}  CREATED  user=${row.userId ?? "—"}  token=${token}`);
    } else {
      appendJsonl(failuresFile, row);
      log("[-]", `${row.email ?? "no-inbox"}  FAILED  ${shortReason(row)}`);
    }

    if (i < CONFIG.count - 1 && CONFIG.accountGapSec > 0) {
      await sleep(CONFIG.accountGapSec * 1000);
    }
  }

  const ok = outcomes.filter((r) => r.status === "ok" || r.status === "identified").length;
  const bad = outcomes.length - ok;

  if (CONFIG.jsonOut) {
    process.stdout.write(JSON.stringify(outcomes[0] || { status: "fail", error: "no outcome" }) + "\n");
    process.exitCode = bad === 0 ? 0 : 1;
    return;
  }

  console.log("");
  console.log("── summary ─────────────────────────────────────────────");
  for (const row of outcomes) {
    const mark = row.status === "ok" ? "OK  " : row.status === "identified" ? "DRY " : "FAIL";
    const detail = row.status === "fail" ? shortReason(row) : `user=${row.userId ?? "—"}`;
    console.log(` ${mark}  ${(row.email || "(no inbox)").padEnd(34)}  ${detail}`);
  }
  console.log("────────────────────────────────────────────────────────");
  console.log(` total ${outcomes.length}   ok ${ok}   failed ${bad}`);
  console.log(` accounts -> ${accountsFile}`);
  if (bad) console.log(` failures -> ${failuresFile}`);
  process.exitCode = bad === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error("fatal:", err?.message || err);
  process.exit(1);
});
