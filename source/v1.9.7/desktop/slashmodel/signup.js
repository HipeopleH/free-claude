#!/usr/bin/env node
/**
 * slashmodel.com signup automation — zero dependencies, Node 22+.
 *
 * Browser: Microsoft Edge, driven over raw CDP (no playwright, no selenium,
 * no puppeteer). Edge is launched headless with its own ephemeral profile,
 * and every network call in the flow is executed *inside the page origin*
 * via Runtime.evaluate — so the better-auth session cookie, the Cloudflare
 * Turnstile token, and the origin-bound CSRF checks all behave exactly as
 * they do for a human.
 *
 * Mail: temp.tf — shared outlook.com / hotmail.com / gmail.com pools, read
 * through plus-aliases. GET /api/account mints an address, POST /api/check
 * long-polls the inbox. No API key, no Cloudflare interstitial.
 *
 * Flow (start to finish):
 *   1. mint a temp.tf plus-address on the shared outlook/hotmail pool
 *   2. open /register, wait for Turnstile to mint a token
 *   3. POST /api/auth/sign-up/email  { email, password, name }
 *   4. poll inbox -> verification link -> navigate -> email verified
 *   5. sign in, open /dashboard
 *   6. claim the $0.25 welcome credit
 *   7. mint an API key and print it
 *
 * Run:
 *   node signup.js
 *   node signup.js --count 3 --trace
 *   node signup.js --headful --solver https://peak.fo/...
 *
 * Every account prints one outcome line. Failures name the cause.
 */

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// --------------------------------------------------------------------------- //
// config
// --------------------------------------------------------------------------- //
const CFG = {
  origin: "https://slashmodel.com",
  apiBase: "/api/auth",

  edgePath:
    process.env.EDGE_PATH ||
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  port: 0, // 0 = claim a free port per run; a fixed port collides with zombies
  headful: false,
  keepProfile: false,

  // temp.tf — plus-aliases over a shared mailbox pool. Outlook first: the
  // pool is the largest and Gmail's dot/plus rules make alias collisions
  // likelier. Override with --providers.
  mailBase: process.env.MAIL_BASE || "https://temp.tf",
  providers: "outlook,hotmail",
  usePlus: true,

  count: 1,
  gapSec: 15,
  otpTtlSec: 240,
  mailPollMs: 3000,
  inboxAttempts: 4,
  turnstileTtlSec: 180,

  password: null, // generated per account when null
  name: "Alex Moreau",
  out: ".",
  trace: false,
  probe: false,
  inspectEmail: null,
  inspectPassword: null,
  solver: null, // optional Turnstile token API, see resolveTurnstile()

  // Dashboard surface discovered from the live app. Filled in at first run.
  routes: {
    signup: "/api/auth/sign-up/email",
    signin: "/api/auth/sign-in/email",
    session: "/api/auth/get-session",
    dashboard: "/dashboard",
  },
};

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (tag, msg) => process.stdout.write(`${tag} ${msg}\n`);
const rand = (n) =>
  Array.from({ length: n }, () =>
    "abcdefghijkmnopqrstuvwxyz23456789"[Math.floor(Math.random() * 32)]
  ).join("");

class StepError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// --------------------------------------------------------------------------- //
// CDP client — Node 22 global WebSocket, no deps
// --------------------------------------------------------------------------- //
class CDP {
  constructor(ws, trace) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.trace = trace;
    this.closed = false;

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error
          ? reject(new StepError("CDP", msg.error.message))
          : resolve(msg.result);
        return;
      }
      const subs = this.handlers.get(msg.method);
      if (subs) for (const fn of subs) fn(msg.params);
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) {
        reject(new StepError("CDP_CLOSED", "browser connection closed"));
      }
      this.pending.clear();
    });
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }

  send(method, params = {}, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new StepError("CDP_CLOSED", "socket closed"));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new StepError("CDP_TIMEOUT", `${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Evaluate an async-capable expression in the page and return its JSON value. */
  async eval(expr, timeoutMs = 60000) {
    const res = await this.send(
      "Runtime.evaluate",
      {
        expression: `(async()=>{${expr}})()`,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      },
      timeoutMs
    );
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      const text = d.exception?.description || d.text || "eval failed";
      throw new StepError("PAGE_SCRIPT", text.split("\n")[0]);
    }
    return res.result?.value;
  }

  static async connect(wsUrl, trace) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new StepError("CDP", "ws open timeout")), 10000);
      ws.addEventListener("open", () => (clearTimeout(t), resolve()));
      ws.addEventListener("error", () => (clearTimeout(t), reject(new StepError("CDP", "ws error"))));
    });
    return new CDP(ws, trace);
  }
}

// --------------------------------------------------------------------------- //
// Edge lifecycle
// --------------------------------------------------------------------------- //
async function httpJson(url, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch {
      /* debugger not up yet */
    }
    await sleep(250);
  }
  throw new StepError("BROWSER", "edge debug endpoint never answered");
}

const net = require("node:net");

/** Windows kills the launcher but not the renderer tree — use taskkill /T. */
async function hardKill(pid) {
  if (!pid) return;
  await new Promise((resolve) => {
    const p = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    p.on("exit", resolve);
    p.on("error", resolve);
  });
}

/** Stray browsers from a crashed run hold the port; sweep our own profiles only. */
async function sweepZombies() {
  const ps = spawn(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process -Filter \"name='msedge.exe'\" | " +
        "Where-Object { $_.CommandLine -match 'slm-edge' } | " +
        "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
    ],
    { stdio: "ignore", windowsHide: true }
  );
  await new Promise((r) => {
    ps.on("exit", r);
    ps.on("error", r);
  });
  await sleep(600);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function launchEdge(profileDir) {
  if (!CFG.port) CFG.port = await freePort();

  const args = [
    `--remote-debugging-port=${CFG.port}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    // Edge blocks third-party storage for challenges.cloudflare.com by default
    // ("Tracking Prevention blocked access to storage") and Turnstile never
    // mints a token. Every one of these has to be off for the widget to pass.
    "--disable-features=msSmartScreenProtection,Translate,OptimizationHints," +
      "msEnhancedTrackingPreventionEnabled,msTrackingPrevention," +
      "ThirdPartyStoragePartitioning,StorageAccessAPI,PrivacySandboxSettings4," +
      "PasswordManagerOnboarding,AutofillServerCommunication,msEdgePasswordManager",
    "--disable-third-party-cookie-blocking",
    // Throwaway profile, nothing persisted, nothing offered to save.
    "--disable-save-password-bubble",
    "--password-store=basic",
    "--disable-autofill-keyboard-accessory-view",
    "--disable-component-update",
    "--no-service-autorun",
    "--disable-client-side-phishing-detection",
    "--disable-blink-features=AutomationControlled",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--window-size=1366,900",
    "--lang=en-US",
    ...(CFG.headful ? [] : ["--headless=new"]),
    "about:blank",
  ];
  const child = spawn(CFG.edgePath, args, { stdio: "ignore", windowsHide: true });
  child.on("error", () => {});

  // A fresh tab we own beats whatever the startup window left behind.
  const openTarget = async () => {
    for (const method of ["PUT", "POST"]) {
      try {
        const r = await fetch(`http://127.0.0.1:${CFG.port}/json/new?about:blank`, { method });
        if (r.ok) return await r.json();
      } catch {
        /* debugger still coming up */
      }
    }
    return null;
  };

  await httpJson(`http://127.0.0.1:${CFG.port}/json/version`);
  let page = null;
  for (let i = 0; i < 20 && !page; i++) {
    page = await openTarget();
    if (!page) {
      const list = await httpJson(`http://127.0.0.1:${CFG.port}/json/list`).catch(() => []);
      page = list.find((t) => t.type === "page") || null;
      if (!page) await sleep(300);
    }
  }
  if (!page?.webSocketDebuggerUrl) throw new StepError("BROWSER", "no page target after launch");

  const cdp = await CDP.connect(page.webSocketDebuggerUrl, CFG.trace);
  // A dead socket answers the open handshake and then never replies; probe it.
  await cdp.send("Browser.getVersion", {}, 8000);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Network.enable");
  // Spoofing a version the binary isn't breaks Client Hints and slows the
  // Turnstile challenge to a stall. Headful: leave it alone. Headless: only
  // strip the "Headless" marker from the real UA.
  const real = await cdp.send("Browser.getVersion", {}, 8000).catch(() => null);
  const realUa = real?.userAgent || UA;
  const ua = CFG.headful ? realUa : realUa.replace("HeadlessChrome", "Chrome");
  await cdp.send("Network.setUserAgentOverride", { userAgent: ua, acceptLanguage: "en-US,en;q=0.9" });
  if (CFG.trace) log("  [ua]", ua);

  if (CFG.trace || CFG.probe) {
    await cdp.send("Log.enable", {}).catch(() => {});
    cdp.on("Runtime.consoleAPICalled", (p) => {
      const text = (p.args || []).map((a) => a.value ?? a.description ?? a.type).join(" ");
      if (text) log("  [console]", `${p.type}: ${String(text).slice(0, 200)}`);
    });
    cdp.on("Log.entryAdded", (p) => {
      const e = p.entry || {};
      log("  [log]", `${e.level}: ${String(e.text).slice(0, 200)}`);
    });
    cdp.on("Network.loadingFailed", (p) => {
      log("  [netfail]", `${p.type} ${p.errorText} ${p.blockedReason || ""}`.trim());
    });
    cdp.on("Network.responseReceived", (p) => {
      const u = p.response?.url || "";
      if (u.includes("challenges.cloudflare.com")) {
        log("  [cf]", `${p.response.status} ${u.slice(0, 140)}`);
      }
    });
    cdp.on("Network.requestWillBeSent", (p) => {
      if (p.request.url.startsWith(CFG.origin) || p.request.url.includes("api.") || p.request.url.includes("challenges.cloudflare")) {
        log("  [net]", `${p.request.method} ${p.request.url.replace(CFG.origin, "")}`);
      }
    });
  }
  return { cdp, child };
}

async function killEdge(child) {
  if (!child) return;
  await hardKill(child.pid);
  await sleep(500);
}

/** Edge releases its profile handles a beat after SIGKILL; EBUSY is normal. */
async function rmRetry(dir, tries = 6) {
  for (let i = 0; i < tries; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      return;
    } catch {
      await sleep(500);
    }
  }
}

// --------------------------------------------------------------------------- //
// temp.tf provider — shared pool, plus-alias per signup
// --------------------------------------------------------------------------- //
const mail = {
  /** GET /api/account?providers=outlook,hotmail&dot=0&plus=1 -> { email } */
  async createInbox() {
    const qs = new URLSearchParams({
      providers: CFG.providers,
      dot: "0",
      plus: CFG.usePlus ? "1" : "0",
    });
    const r = await fetch(`${CFG.mailBase}/api/account?${qs}`, {
      headers: { accept: "application/json", "user-agent": UA },
    });
    if (r.status === 429) {
      const wait = Number(r.headers.get("retry-after") || 20);
      throw new StepError("MAIL_RATE", `temp.tf rate limited, retry in ${wait}s`);
    }
    if (!r.ok) throw new StepError("MAIL", `account ${r.status}`);
    const j = await r.json().catch(() => ({}));
    const address = String(j.email || "").trim().toLowerCase();
    if (!address.includes("@")) throw new StepError("MAIL", `account returned no address: ${JSON.stringify(j).slice(0, 120)}`);
    return { address };
  },

  /**
   * POST /api/check { email, wait } — long-polls until a message lands.
   * Message shape: { id, from, subject, date, content, isHtml, attachments }.
   */
  async waitForLink(address, match, timeoutSec) {
    const deadline = Date.now() + timeoutSec * 1000;
    const seen = new Set();
    while (Date.now() < deadline) {
      let r;
      try {
        r = await fetch(`${CFG.mailBase}/api/check`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json", "user-agent": UA },
          body: JSON.stringify({ email: address, wait: true }),
          signal: AbortSignal.timeout(Math.max(20000, deadline - Date.now())),
        });
      } catch {
        await sleep(CFG.mailPollMs);
        continue;
      }

      if (r.status === 429) {
        const wait = Number(r.headers.get("retry-after") || 15);
        log("  [mail]", `rate limited, ${wait}s`);
        await sleep(Math.min(wait, 60) * 1000);
        continue;
      }
      if (!r.ok) {
        await sleep(CFG.mailPollMs);
        continue;
      }

      const j = await r.json().catch(() => ({}));
      const list = Array.isArray(j) ? j : Array.isArray(j.data) ? j.data : [];
      for (const m of list) {
        const id = String(m.id ?? m.date);
        if (seen.has(id)) continue;
        seen.add(id);
        // list payload uses `body` + `bodyContentType`; older builds used
        // `content`/`isHtml`. Accept either, strip only when it's markup.
        const raw = String(m.body ?? m.content ?? "");
        const isHtml = m.bodyContentType ? m.bodyContentType === "html" : /<[a-z][\s\S]*>/i.test(raw);
        // Search the raw markup too: the verify URL lives in an <a href>, and
        // stripHtml deletes the tag (and the URL with it). Anchor text is just
        // "Verify email", so the stripped copy has nothing to match.
        const text = [m.subject || "", raw, isHtml ? stripHtml(raw) : ""].join("\n");
        const link = text.match(match);
        if (link) return { url: link[0], subject: m.subject, from: m.from };
      }
      await sleep(CFG.mailPollMs);
    }
    return null;
  },
};

function stripHtml(s) {
  return String(s || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x2F;/g, "/")
    .replace(/&#x3D;/g, "=")
    .replace(/&[a-z]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// --------------------------------------------------------------------------- //
// turnstile
// --------------------------------------------------------------------------- //
/**
 * Wait for the real widget on /register to mint a token. Turnstile renders
 * into a div the React app owns; window.turnstile.getResponse() with no
 * widget id returns the first rendered widget, which is that div.
 */
async function waitTurnstileToken(cdp, timeoutSec) {
  if (CFG.solver) return resolveTurnstile();

  const sitekey = await fetchSitekey();
  const deadline = Date.now() + timeoutSec * 1000;
  let lastErr = null;
  let beat = 0;
  let rendered = false;

  while (Date.now() < deadline) {
    try {
      // The React form renders its own widget into a ref'd div. On a cold
      // profile the api.js loads after the ref callback fires, so the widget
      // can never mount. If it is missing, mount our own on the same origin
      // with the same sitekey — a token from it is identical to theirs.
      // The site's own widget mounts before api.js finishes loading, so it
      // sits on "Verifying…" forever on a cold profile. A widget rendered
      // after the API is up passes in ~10s. Ignore theirs, drive ours.
      const probe = await cdp.eval(`
        const w = window.turnstile;
        let own = window.__ttWidget;
        let token = window.__ttToken || "";
        if (!token && w && own) {
          try { token = w.getResponse(own) || ""; } catch (e) {}
        }
        // Turnstile hangs (300030) maybe one run in three; a hung widget never
        // recovers, so tear it down and mount a fresh one instead of clicking
        // a corpse for three minutes.
        if (window.__ttHung && window.__ttHostRect) {
          const old = document.getElementById("__ttHost");
          if (old) old.remove();
          window.__ttWidget = null;
          window.__ttHung = false;
          own = null;
        }
        if (!token && w && !own) {
          const host = document.createElement("div");
          host.id = "__ttHost";
          host.style.cssText =
            "position:fixed;left:8px;top:80px;z-index:2147483647;background:#fff;padding:6px;border:1px solid #888";
          document.body.appendChild(host);
          window.__ttHostRect = () => host.getBoundingClientRect();
          window.__ttWidget = w.render(host, {
            sitekey: ${JSON.stringify(sitekey)},
            theme: "light",
            callback: (t) => { window.__ttToken = t; window.__ttAt = Date.now(); },
            "error-callback": (code) => { window.__ttErr = String(code); window.__ttHung = true; },
            "timeout-callback": () => { window.__ttHung = true; },
            "expired-callback": () => { window.__ttToken = ""; }
          });
        }
        return {
          token, api: !!w, own: !!own, err: window.__ttErr || null,
          hostH: window.__ttHostRect ? Math.round(window.__ttHostRect().height) : 0
        };
      `, 15000);

      if (probe.token && probe.token.length > 40) return probe.token;

      if (probe.api && probe.own) {
        // Rendered: press the checkbox like a hand would. A failed challenge
        // after a real click still tells us what we're dealing with; a widget
        // that is never clicked tells us nothing.
        const clicked = await clickTurnstile(cdp);
        if (clicked && ++beat % 2 === 0) log("  [ts]", `clicked checkbox (${clicked})`);
      }

      if (++beat % 6 === 0) {
        log("  [ts]", `waiting — api=${probe.api} widget=${probe.own || probe.theirs} frames=${probe.iframes} err=${probe.err}`);
      }
    } catch (err) {
      lastErr = err;
    }
    await sleep(2500);
  }
  throw new StepError(
    "TURNSTILE",
    `no turnstile token in ${timeoutSec}s${lastErr ? ` (${lastErr.message})` : ""} — pass --solver`
  );
}

/** One-shot DOM dump around the widget — used to answer "why no frame". */
async function probeTurnstile(cdp) {
  const out = { steps: [] };
  // api.js loads after hydration on a cold profile; render before it lands
  // throws "Cannot read properties of undefined (reading 'render')".
  let waited = 0;
  while (waited < 25000) {
    const ready = await cdp.eval(`return !!window.turnstile;`, 10000);
    if (ready) break;
    await sleep(500);
    waited += 500;
  }
  out.steps.push(await cdp.eval(`
    const w = window.turnstile;
    return {
      api: !!w, waitedMs: ${waited},
      ready: !!(w && w.getResponse),
      theirs: document.querySelectorAll(".cf-turnstile").length,
      siteFrames: [...document.querySelectorAll("iframe")].filter(i => (i.src||"").includes("challenges.cloudflare")).length
    };
  `, 15000));

  out.steps.push(await cdp.eval(`
    const w = window.turnstile;
    const host = document.createElement("div");
    host.id = "__ttProbe";
    host.style.cssText = "position:fixed;left:20px;top:20px;z-index:2147483647;background:#fff";
    document.body.appendChild(host);
    try {
      window.__ttProbeId = w.render(host, {
        sitekey: ${JSON.stringify(await fetchSitekey())},
        theme: "light",
        callback: t => (window.__ttToken = t),
        "error-callback": e => (window.__ttErr = String(e)),
      });
      return { widgetId: window.__ttProbeId, ok: true };
    } catch (e) { return { ok: false, err: String(e) }; }
  `, 20000));

  for (const wait of [2000, 4000, 6000]) {
    await sleep(wait);
    out.steps.push(await cdp.eval(`
      const host = document.getElementById("__ttProbe");
      return {
        t: ${wait},
        html: (host ? host.innerHTML : "(no host)").slice(0, 900),
        frames: [...document.querySelectorAll("iframe")].map(i => ({
          src: (i.src || "").slice(0, 120), sandbox: i.getAttribute("sandbox"), title: i.title
        })),
        token: (window.__ttToken || "").slice(0, 20),
        err: window.__ttErr || null,
        shadow: host && host.shadowRoot ? host.shadowRoot.innerHTML.slice(0, 400) : null
      };
    `, 15000));
  }
  return out;
}

/**
 * Turnstile v0 mounts its challenge iframe inside a *closed* shadow root, so
 * document.querySelectorAll never sees it. The DOM domain with pierce:true
 * does, closed roots included — that is the only way to find the checkbox
 * box without guessing pixel offsets.
 */
async function findChallengeNodes(cdp) {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }, 20000);
  const hits = [];
  const walk = (node) => {
    if (node.nodeName === "IFRAME") {
      const attrs = Object.fromEntries(
        (node.attributes || []).reduce((acc, v, i, arr) => (i % 2 ? acc : acc.concat([[v, arr[i + 1]]])), [])
      );
      const src = attrs.src || node.frameId || "";
      hits.push({ nodeId: node.nodeId, src: String(src).slice(0, 160) });
    }
    for (const child of node.children || []) walk(child);
    if (node.shadowRoots) for (const sr of node.shadowRoots) walk(sr);
    if (node.contentDocument) walk(node.contentDocument);
  };
  walk(root);
  return hits;
}

/** Real trusted click on the widget's checkbox, via CDP Input events. */
async function clickTurnstile(cdp) {
  let rect = null;

  // 1. our own host div — its rect is readable, the shadow inside is not.
  //    Turnstile puts the checkbox ~30px in, vertically centred.
  rect = await cdp.eval(`
    const host = document.getElementById("__ttHost");
    if (!host) return null;
    const r = host.getBoundingClientRect();
    if (!r.width || r.height < 40) return null;
    return { x: r.left + 38, y: r.top + r.height / 2, w: r.width, h: r.height, via: "host" };
  `, 10000).catch(() => null);

  // 1b. the site's own widget, if it ever wakes up — a widget left unclicked
  //     keeps retrying forever, and two live widgets fight over the challenge.
  //     Its hidden input lives in light DOM, so its rect is readable even
  //     though the iframe isn't.
  const theirs = await cdp.eval(`
    const inputs = [...document.querySelectorAll('input[name="cf-turnstile-response"]')];
    const site = inputs.find(i => !i.closest("#__ttHost"));
    let box = null;
    if (site) {
      box = site.parentElement.getBoundingClientRect();
    } else {
      // Some builds keep the token input inside the closed shadow root; fall
      // back to the form's own widget container.
      const holder = document.querySelector('[data-turnstile], .cf-turnstile');
      if (holder) box = holder.getBoundingClientRect();
    }
    if (!box || !box.width || box.height < 40) return null;
    if (box.top < 0 || box.bottom > window.innerHeight) {
      site && site.parentElement.scrollIntoView({ block: "center", behavior: "instant" });
      await new Promise(r => setTimeout(r, 150));
      box = site.parentElement.getBoundingClientRect();
    }
    return { x: box.left + 20, y: box.top + box.height / 2, w: box.width, h: box.height };
  `, 10000).catch(() => null);

  if (theirs) {
    // Checkbox sits ~20px in on a normal-size widget; the label is further
    // right and does not toggle reliably.
    await pressAt(cdp, theirs.x, theirs.y);
  }

  // 2. pierced DOM — closed shadow roots
  if (!rect) {
    const nodes = await findChallengeNodes(cdp).catch(() => []);
    const cf = nodes.find((n) => n.src.includes("challenges.cloudflare"));
    if (cf) {
      const box = await cdp.send("DOM.getBoxModel", { nodeId: cf.nodeId }, 15000).catch(() => null);
      const q = box?.model?.border;
      if (q) {
        const xs = [q[0], q[2], q[4], q[6]];
        const ys = [q[1], q[3], q[5], q[7]];
        const left = Math.min(...xs);
        const top = Math.min(...ys);
        rect = {
          x: left + 30,
          y: top + (Math.max(...ys) - top) / 2,
          w: Math.max(...xs) - left,
          h: Math.max(...ys) - top,
          via: `shadow:${cf.src.slice(0, 60)}`,
        };
      }
    }
  }

  if (!rect) {
    const nodes = await findChallengeNodes(cdp).catch(() => []);
    if (CFG.trace) {
      log("  [ts]", `no clickable box — ${nodes.length} iframe(s) in pierced DOM`);
      for (const n of nodes.slice(0, 4)) log("  [ts]", `  ${n.nodeId} ${n.src.slice(0, 90)}`);
    }
    return null;
  }
  rect.x += (Math.random() - 0.5) * 4;
  rect.y += (Math.random() - 0.5) * 4;

  await pressAt(cdp, rect.x, rect.y);
  return `${Math.round(rect.x)},${Math.round(rect.y)} ${rect.via}`;
}

/** One trusted pointer press: approach, down, up. */
async function pressAt(cdp, x, y) {
  const seq = [
    { type: "mouseMoved", x: x - 40, y: y - 25, buttons: 0 },
    { type: "mouseMoved", x, y, buttons: 0 },
    { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 },
    { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 },
  ];
  for (const p of seq) {
    await cdp.send("Input.dispatchMouseEvent", p, 10000);
    await sleep(90);
  }
}

/** Optional hosted solver (peak.fo or compatible). Only used when asked. */
async function resolveTurnstile() {
  const sitekey = await fetchSitekey();
  const r = await fetch(CFG.solver, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sitekey, url: `${CFG.origin}/register` }),
  });
  const j = await r.json().catch(() => ({}));
  const token = j.token || j.solution || j.data?.token;
  if (!token) throw new StepError("TURNSTILE", `solver returned no token: ${JSON.stringify(j).slice(0, 120)}`);
  return token;
}

let _sitekey = null;
/**
 * The sitekey lives in the client bundle, not the server HTML:
 * turbopack chunks are rewritten every deploy, so scan the chunks the
 * page actually references instead of pinning a filename.
 */
async function fetchSitekey() {
  if (_sitekey) return _sitekey;
  const headers = { "user-agent": UA };
  const html = await (await fetch(`${CFG.origin}/register`, { headers })).text();

  const direct = html.match(/0x4AAAAA[A-Za-z0-9_-]{10,}/);
  if (direct) return (_sitekey = direct[0]);

  const srcs = [...new Set([...html.matchAll(/src="(\/_next\/static\/[^"]+\.js)"/g)].map((m) => m[1]))];
  for (const src of srcs) {
    const body = await fetch(CFG.origin + src, { headers }).then((r) => r.text()).catch(() => "");
    const hit = body.match(/0x4AAAAA[A-Za-z0-9_-]{10,}/);
    if (hit) return (_sitekey = hit[0]);
  }
  throw new StepError("TURNSTILE", "sitekey not found in /register bundle");
}

// --------------------------------------------------------------------------- //
// page-side helpers
// --------------------------------------------------------------------------- //
const PAGE_NAV = (url) => `
  window.location.href = ${JSON.stringify(url)};
  await new Promise(r => {
    const t0 = Date.now();
    const tick = () => {
      if (document.readyState === "complete" || Date.now() - t0 > 30000) return r();
      setTimeout(tick, 200);
    };
    tick();
  });
  return { url: location.href, title: document.title };
`;

async function goto(cdp, url, waitMs = 1500) {
  await cdp.eval(PAGE_NAV(url), 45000);
  await sleep(waitMs);
}

/** Execute a same-origin JSON fetch from inside the page. */
const PAGE_POST = (url, body) => `
  const r = await fetch(${JSON.stringify(url)}, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json", "x-turnstile-token": window.__tt || "" },
    body: JSON.stringify(${JSON.stringify(body)})
  });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, json, text: text.slice(0, 400) };
`;

const PAGE_GET = (url) => `
  const r = await fetch(${JSON.stringify(url)}, { credentials: "include" });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, json, text: text.slice(0, 400) };
`;

// --------------------------------------------------------------------------- //
// inspect — log in to an existing account and dump the dashboard surface
// --------------------------------------------------------------------------- //
async function inspectSession() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "slm-edge-"));
  const launched = await launchEdge(profile);
  const { cdp, child } = launched;
  try {
    await goto(cdp, `${CFG.origin}/login`, 2500);
    const token = await waitTurnstileToken(cdp, CFG.turnstileTtlSec);
    const login = await cdp.eval(`
      const r = await fetch(${JSON.stringify(CFG.routes.signin)}, {
        method: "POST", credentials: "include",
        headers: { "content-type": "application/json", "x-turnstile-token": ${JSON.stringify(token)} },
        body: JSON.stringify({ email: ${JSON.stringify(CFG.inspectEmail)}, password: ${JSON.stringify(CFG.inspectPassword)} })
      });
      const text = await r.text();
      let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
      return { status: r.status, json, text: text.slice(0, 200) };
    `, 30000);
    log("[inspect]", `signin ${login.status} ${login.json?.user?.id || login.text.slice(0, 80)}`);

    await goto(cdp, `${CFG.origin}/dashboard`, 6000);

    const dump = await cdp.eval(`
      const btns = [...document.querySelectorAll("button")].map(b => ({
        text: (b.textContent || "").trim().slice(0, 60), disabled: b.disabled,
        r: (() => { const x = b.getBoundingClientRect(); return { x: Math.round(x.left), y: Math.round(x.top), w: Math.round(x.width), h: Math.round(x.height) }; })()
      })).filter(b => b.text);
      return {
        url: location.href,
        text: document.body.innerText.slice(0, 900),
        buttons: btns.slice(0, 25),
        turnstile: !!window.turnstile,
        ttInputs: document.querySelectorAll('input[name="cf-turnstile-response"]').length,
        ttIframes: [...document.querySelectorAll("iframe")].filter(i => (i.src||"").includes("challenges.cloudflare")).length
      };
    `, 25000);

    log("[inspect]", JSON.stringify(dump, null, 2));
    await sleep(6000); // let any late fetches hit the trace
    return { status: "inspect" };
  } finally {
    await killEdge(child);
    await rmRetry(profile);
  }
}

// --------------------------------------------------------------------------- //
// slashmodel flow
// --------------------------------------------------------------------------- //
async function signupOne(index, total) {
  const tag = `[${index + 1}/${total}]`;
  const started = Date.now();
  const password = CFG.password || `${rand(14)}Aa9!`;
  let profileDir = null;
  let child = null;
  let cdp = null;
  let email = null;

  try {
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "slm-edge-"));

    // 1. inbox ---------------------------------------------------------------
    const inbox = await mail.createInbox();
    email = inbox.address;
    log(tag, `${email}  inbox up`);

    // 2. browser -------------------------------------------------------------
    const launched = await launchEdge(profileDir);
    child = launched.child;
    cdp = launched.cdp;

    await goto(cdp, `${CFG.origin}/register`);
    if (CFG.probe) {
      const dump = await probeTurnstile(cdp);
      log("[probe]", JSON.stringify(dump, null, 2));
      return { status: "probe", email };
    }
    const token = await waitTurnstileToken(cdp, CFG.turnstileTtlSec);
    log(tag, `${email}  turnstile ok (${token.length}b)`);

    // 3. account — fill the real form and press the real button, so the page
    //    and the server agree on state. API path stays as a fallback for when
    //    the site's own widget never hands React a token.
    await fillRegisterForm(cdp, { name: CFG.name, email, password });
    log(tag, `${email}  form filled`);

    const ui = await submitRegister(cdp);
    let userId = ui.userId || null;

    if (ui.state !== "ok") {
      if (CFG.trace) log("  [ui]", `submit fell through (${ui.state}: ${ui.error || "no error text"})`);
      const created = await cdp.eval(`
        const r = await fetch(${JSON.stringify(CFG.routes.signup)}, {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json", "x-turnstile-token": ${JSON.stringify(token)} },
          body: JSON.stringify(${JSON.stringify({ email, password, name: CFG.name, callbackURL: "/dashboard" })})
        });
        const text = await r.text();
        let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
        return { status: r.status, json, text: text.slice(0, 300) };
      `, 45000);

      if (created.status !== 200 || created.json?.error) {
        const msg = created.json?.message || created.json?.error || created.text;
        throw new StepError(
          /domain|disposable|invalid/i.test(String(msg)) ? "DISPOSABLE" : "SIGNUP",
          `sign-up ${created.status}: ${String(msg).slice(0, 140)}`
        );
      }
      userId = created.json?.user?.id || null;
    }
    log(tag, `${email}  account created (user=${(userId || "—").slice(0, 8)})`);

    // 4. verify email --------------------------------------------------------
    // slashmodel sends through SES click tracking, so the real target arrives
    // percent-encoded inside an awstrack.me redirect:
    //   https://tq08zsxm.r.us-east-1.awstrack.me/L0/https:%2F%2Fslashmodel.com
    //     %2Fapi%2Fauth%2Fverify-email%3Ftoken=...%26callbackURL=%252Fdashboard/1/...
    // Match on "verify-email" appearing anywhere in the URL, encoded or not,
    // and let the browser walk the redirect chain.
    const link = await mail.waitForLink(
      inbox.address,
      /https:\/\/[^\s"'<>]*verify-email[^\s"'<>]*/i,
      CFG.otpTtlSec
    );
    if (!link) throw new StepError("NO_LINK", `no verification mail in ${CFG.otpTtlSec}s`);

    await goto(cdp, link.url.replace(/&amp;/g, "&"), 2500);
    log(tag, `${email}  verify link opened`);

    // 5. session -------------------------------------------------------------
    let session = await cdp.eval(PAGE_GET(CFG.routes.session), 20000);
    if (!session.json?.user) {
      const login = await cdp.eval(`
        const r = await fetch(${JSON.stringify(CFG.routes.signin)}, {
          method: "POST", credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, password })
        });
        const text = await r.text();
        let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
        return { status: r.status, json, text: text.slice(0, 300) };
      `, 30000);
      if (login.status !== 200 || login.json?.error) {
        throw new StepError("SIGNIN", `sign-in ${login.status}: ${(login.json?.message || login.text).slice(0, 140)}`);
      }
      session = await cdp.eval(PAGE_GET(CFG.routes.session), 20000);
    }
    if (!session.json?.user) throw new StepError("SESSION", "no session after verify + sign-in");
    log(tag, `${email}  signed in`);

    // 6. credits + key -------------------------------------------------------
    await goto(cdp, `${CFG.origin}/dashboard`, 5000);
    if (CFG.trace) {
      const dash = await cdp.eval(`
        return {
          url: location.href,
          buttons: [...document.querySelectorAll("button")].map(b => (b.textContent || "").trim()).filter(Boolean).slice(0, 20),
          text: document.body.innerText.slice(0, 500)
        };
      `, 20000);
      log("  [dash]", JSON.stringify(dash).slice(0, 700));
    }

    const claim = await claimCredit(cdp, tag);
    if (claim.state !== "ok" && CFG.trace) log("  [claim]", JSON.stringify(claim).slice(0, 300));

    await sleep(2500);
    const balance = await readBalance(cdp);
    if (balance != null) log(tag, `${email}  balance $${balance}`);

    const key = await mintKey(cdp);
    if (key) log(tag, `${email}  api key ${key.slice(0, 10)}...`);

    return {
      status: "ok",
      email,
      password,
      userId: session.json.user.id,
      balance,
      apiKey: key,
      elapsed: ((Date.now() - started) / 1000).toFixed(1),
      ts: new Date().toISOString(),
    };
  } catch (err) {
    return {
      status: "fail",
      email,
      password,
      code: err?.code || "ERROR",
      error: err?.message || String(err),
      elapsed: ((Date.now() - started) / 1000).toFixed(1),
      ts: new Date().toISOString(),
    };
  } finally {
    await killEdge(child);
    if (profileDir && !CFG.keepProfile) await rmRetry(profileDir);
  }
}

/**
 * The dashboard gates its welcome credit behind a second Turnstile. Same
 * recipe as the register page: press the site's checkbox while it lives, mint
 * our own if it doesn't, then press the claim button once a token exists.
 */
async function claimCredit(cdp, tag) {
  const button = await cdp.eval(`
    const b = [...document.querySelectorAll("button")]
      .find(el => /claim/i.test(el.textContent || "") && /credit/i.test(el.textContent || ""));
    if (!b) return null;
    b.scrollIntoView({ block: "center", behavior: "instant" });
    await new Promise(r => setTimeout(r, 150));
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, disabled: b.disabled, label: b.textContent.trim() };
  `, 20000);

  if (!button) return { state: "no_button" };

  const deadline = Date.now() + 120000;
  let pressed = false;
  while (Date.now() < deadline) {
    const tok = await cdp.eval(`
      const w = window.turnstile;
      let v = "";
      try { v = w ? (w.getResponse() || "") : ""; } catch (e) {}
      if (!v) { const i = document.querySelector('input[name="cf-turnstile-response"]'); if (i) v = i.value || ""; }
      return v;
    `, 15000).catch(() => "");

    if (tok && tok.length > 40) {
      const now = await cdp.eval(`
        const b = [...document.querySelectorAll("button")]
          .find(el => /claim/i.test(el.textContent || "") && /credit/i.test(el.textContent || ""));
        if (!b) return { gone: true };
        b.scrollIntoView({ block: "center", behavior: "instant" });
        await new Promise(r => setTimeout(r, 120));
        const r = b.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, disabled: b.disabled };
      `, 20000);
      if (now?.gone) return { state: "gone" };
      if (!now?.disabled) {
        await pressAt(cdp, now.x, now.y);
        pressed = true;
        await sleep(4000);
        const after = await cdp.eval(`
          const t = document.body.innerText;
          const b = [...document.querySelectorAll("button")]
            .find(el => /claim/i.test(el.textContent || "") && /credit/i.test(el.textContent || ""));
          return { text: /claim|credit/i.test(t), btn: b ? b.textContent.trim() : null };
        `, 15000);
        if (!after.btn || !/claim free credit/i.test(after.btn)) return { state: "ok" };
        if (pressed) return { state: "pressed", after };
      }
    }

    // No token yet: press the widget, mint our own if the site's never fires.
    await waitTurnstileToken(cdp, 15).catch(() => null);
    await sleep(1500);
  }
  return { state: "timeout", pressed };
}

/**
 * Type into the four visible fields the way a person does: click the box, then
 * send the characters. Input.insertText fires a trusted `input` event, which
 * is what React's value tracker listens for — setting .value directly does
 * not update the component state.
 */
async function fillRegisterForm(cdp, { name, email, password }) {
  const count = await cdp.eval(`
    return [...document.querySelectorAll("input")]
      .filter(i => ["text", "email", "password"].includes(i.type) && i.offsetParent !== null).length;
  `, 20000);
  if (count < 4) throw new StepError("FORM", `expected 4 inputs, found ${count}`);

  const values = [name, email, password, password];
  for (let i = 0; i < 4; i++) {
    // Field 4 lives under the fold; a viewport-relative rect for an
    // off-screen element is a click into nothing. Scroll it into the middle
    // first, re-measure, then press.
    const rect = await cdp.eval(`
      const el = [...document.querySelectorAll("input")]
        .filter(i => ["text", "email", "password"].includes(i.type) && i.offsetParent !== null)[${i}];
      if (!el) return null;
      el.scrollIntoView({ block: "center", behavior: "instant" });
      await new Promise(r => setTimeout(r, 120));
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    `, 20000);
    if (!rect) throw new StepError("FORM", `input ${i} vanished`);

    await pressAt(cdp, rect.x, rect.y);
    await sleep(120);
    await cdp.send("Input.insertText", { text: values[i] }, 15000);
    await sleep(160);
  }
}

/** Tick the ToS box, then press Create your account and wait for the panel. */
async function submitRegister(cdp) {
  await cdp.eval(`
    const box = [...document.querySelectorAll('input[type="checkbox"]')]
      .find(i => !i.name || i.name !== "cf-turnstile-response");
    if (box && !box.checked) box.click();
    return true;
  `, 15000);

  // The button sits below the site's own widget — scroll it under the cursor
  // and re-measure, or the press lands on whatever was at that pixel.
  await cdp.eval(`
    const b = [...document.querySelectorAll("button")]
      .find(el => /create your account/i.test(el.textContent || ""));
    if (b) { b.scrollIntoView({ block: "center", behavior: "instant" }); }
    await new Promise(r => setTimeout(r, 200));
    return true;
  `, 15000);

  const btn = await cdp.eval(`
    const b = [...document.querySelectorAll("button")]
      .find(el => /create your account/i.test(el.textContent || ""));
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, disabled: b.disabled };
  `, 15000);

  if (!btn) throw new StepError("FORM", "create-account button not found");

  // Disabled means the page never got a token from its own widget; pressing
  // it does nothing, so don't burn 40s pretending.
  if (btn.disabled) return { state: "disabled", error: "submit disabled — no widget token in React" };

  await pressAt(cdp, btn.x, btn.y);

  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    const state = await cdp.eval(`
      const text = document.body.innerText;
      if (/verify your email|check your email/i.test(text)) return { state: "ok" };
      const err = [...document.querySelectorAll(".text-destructive, [role=alert]")]
        .map(e => e.textContent.trim()).filter(Boolean)[0] || "";
      return { state: "pending", error: err };
    `, 20000);
    if (state.state === "ok") {
      const s = await cdp.eval(PAGE_GET(CFG.routes.session), 15000);
      return { state: "ok", userId: s.json?.user?.id || null };
    }
    if (state.error) return { state: "error", error: state.error };
    await sleep(1200);
  }
  return { state: "timeout", error: "no verify panel in 40s" };
}

/**
 * The dashboard renders balance client-side from an endpoint the app calls on
 * mount. We read the rendered text first (cheap, no guess), then fall back to
 * scraping the DOM value.
 */
async function readBalance(cdp) {
  try {
    const v = await cdp.eval(`
      const m = document.body.innerText.match(/\\$\\s?([0-9]+\\.[0-9]{2})/);
      return m ? Number(m[1]) : null;
    `, 20000);
    return v ?? null;
  } catch {
    return null;
  }
}

/** Create a key from the /keys page, then read it back from the UI. */
async function mintKey(cdp) {
  try {
    await goto(cdp, `${CFG.origin}/keys`, 4500);

    const surface = await cdp.eval(`
      return {
        url: location.href,
        buttons: [...document.querySelectorAll("button")].map(b => (b.textContent || "").trim()).filter(Boolean).slice(0, 15),
        text: document.body.innerText.slice(0, 600)
      };
    `, 20000);
    if (CFG.trace) log("  [keys]", JSON.stringify(surface).slice(0, 700));

    const clicked = await cdp.eval(`
      const norm = (s) => (s || "").replace(/\\s+/g, " ").trim().toLowerCase();
      // Two CTAs carry the same label: the nav one and the page one. Take the
      // rightmost/lower one — that's the one inside the content column.
      const cands = [...document.querySelectorAll("button")]
        .filter(el => /^(create|new) key$/.test(norm(el.textContent)) ||
                      /(create|generate)\s+(an?\s+)?(api\s+)?key/.test(norm(el.textContent)));
      const btn = cands.sort((a, b) => {
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        return (rb.left + rb.top) - (ra.left + ra.top);
      })[0];
      if (!btn) return { ok: false, why: "no create button" };
      btn.scrollIntoView({ block: "center", behavior: "instant" });
      await new Promise(r => setTimeout(r, 150));
      const r = btn.getBoundingClientRect();
      btn.click();
      await new Promise(r => setTimeout(r, 1800));
      return { ok: true, label: norm(btn.textContent), x: r.left + r.width / 2, y: r.top + r.height / 2 };
    `, 30000);

    if (!clicked.ok) return null;

    // The dialog wants a name before the key exists. React only sees a value
    // set through the native setter followed by a bubbling input event.
    const dialog = await cdp.eval(`
      const norm = (s) => (s || "").replace(/\\s+/g, " ").trim().toLowerCase();
      await new Promise(r => setTimeout(r, 1200));

      const scope = document.querySelector('[role="dialog"], dialog, [aria-modal="true"]') || document;
      const nameInput = [...scope.querySelectorAll("input")]
        .find(i => !i.readOnly && !i.disabled && ["text", "search", ""].includes(i.type));
      if (nameInput) {
        nameInput.focus();
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(nameInput, "freeclaude");
        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
        nameInput.dispatchEvent(new Event("change", { bubbles: true }));
      }

      const buttons = [...document.querySelectorAll("button")]
        .map(el => ({ el, label: norm(el.textContent) }))
        .filter(row => /create|generate|confirm|add/.test(row.label) && /key/.test(row.label));

      return {
        scope: scope === document ? "page" : "dialog",
        named: !!nameInput,
        buttons: buttons.map(row => row.label),
        text: (scope.innerText || "").slice(0, 300)
      };
    `, 30000);

    if (CFG.trace) log("  [keys]", `dialog ${JSON.stringify(dialog).slice(0, 400)}`);

    await cdp.eval(`
      const norm = (s) => (s || "").replace(/\\s+/g, " ").trim().toLowerCase();
      const btn = [...document.querySelectorAll("button")]
        .find(el => /^(create api key|create key|generate api key|generate key)$/.test(norm(el.textContent)) ||
                    (/create/.test(norm(el.textContent)) && /api key/.test(norm(el.textContent))));
      if (btn) btn.click();
      await new Promise(r => setTimeout(r, 3000));
      return true;
    `, 30000);

    const key = await cdp.eval(`
      const text = document.body.innerText;
      const m = text.match(/sk-[A-Za-z0-9_-]{16,}/) || text.match(/\\b[A-Za-z0-9_-]{40,}\\b/);
      return m ? m[0] : null;
    `, 20000);

    return key || null;
  } catch {
    return null;
  }
}

// --------------------------------------------------------------------------- //
// cli
// --------------------------------------------------------------------------- //
function parseArgs(argv) {
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case "--count": CFG.count = Math.max(1, parseInt(next(), 10) || 1); break;
      case "--gap": CFG.gapSec = Math.max(0, parseInt(next(), 10) || 0); break;
      case "--timeout": CFG.otpTtlSec = Math.max(60, parseInt(next(), 10) || 240); break;
      case "--port": CFG.port = parseInt(next(), 10) || 0; break;
      case "--password": CFG.password = next(); break;
      case "--name": CFG.name = next(); break;
      case "--out": CFG.out = next(); break;
      case "--solver": CFG.solver = next(); break;
      case "--providers": CFG.providers = next(); break;
      case "--no-plus": CFG.usePlus = false; break;
      case "--edge": CFG.edgePath = next(); break;
      case "--headful": CFG.headful = true; break;
      case "--keep-profile": CFG.keepProfile = true; break;
      case "--trace": CFG.trace = true; break;
      case "--probe": CFG.probe = true; break;
      case "--login": CFG.inspectEmail = next(); break;
      case "--login-password": CFG.inspectPassword = next(); break;
      case "-h":
      case "--help":
        console.log(
          [
            "usage: node signup.js [options]",
            "  --count N        accounts to create (default 1)",
            "  --gap S          seconds between accounts (default 15)",
            "  --timeout S      seconds to wait for the verification mail (default 240)",
            "  --password P     reuse one password (default: generated per account)",
            "  --name N         display name (default: Alex Moreau)",
            "  --port N         Edge debug port (default 9333)",
            "  --providers P    temp.tf pool, comma list (default outlook,hotmail)",
            "  --no-plus        generate plain pool addresses instead of plus-aliases",
            "  --solver URL     turnstile token API, used only if the real widget fails",
            "  --headful        run a visible Edge window",
            "  --trace          log every request the page makes",
            "  --out DIR        output directory (default .)",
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
  if (typeof fetch !== "function" || typeof WebSocket !== "function") {
    console.error("Node 22+ required (global fetch + WebSocket).");
    process.exit(2);
  }
  if (!fs.existsSync(CFG.edgePath)) {
    console.error(`edge not found at ${CFG.edgePath} — pass --edge <path>`);
    process.exit(2);
  }
  parseArgs(process.argv);
  await sweepZombies();

  if (CFG.inspectEmail) {
    CFG.trace = CFG.trace || true;
    await inspectSession();
    process.exit(0);
  }

  const outDir = path.resolve(CFG.out);
  fs.mkdirSync(outDir, { recursive: true });
  const accountsFile = path.join(outDir, "slashmodel_accounts.jsonl");
  const failuresFile = path.join(outDir, "slashmodel_failures.jsonl");

  log("[*]", `slashmodel signup — ${CFG.count} account(s)${CFG.headful ? " [headful]" : ""}`);

  const outcomes = [];
  for (let i = 0; i < CFG.count; i++) {
    const row = await signupOne(i, CFG.count);
    outcomes.push(row);

    if (row.status === "ok") {
      fs.appendFileSync(accountsFile, JSON.stringify(row) + "\n", "utf8");
      log("[+]", `${row.email}  CREATED  $${row.balance ?? "?"}  key=${row.apiKey ? "yes" : "no"}`);
    } else {
      fs.appendFileSync(failuresFile, JSON.stringify(row) + "\n", "utf8");
      log("[-]", `${row.email ?? "no-inbox"}  FAILED  ${row.code}: ${row.error}`);
    }

    if (i < CFG.count - 1 && CFG.gapSec > 0) await sleep(CFG.gapSec * 1000);
  }

  const ok = outcomes.filter((r) => r.status === "ok").length;
  console.log("");
  console.log("── summary ─────────────────────────────────────────────");
  for (const row of outcomes) {
    const mark = row.status === "ok" ? "OK  " : "FAIL";
    console.log(
      ` ${mark}  ${(row.email || "(no inbox)").padEnd(38)}  ` +
        (row.status === "ok" ? `$${row.balance ?? "?"}` : `${row.code}`)
    );
  }
  console.log("────────────────────────────────────────────────────────");
  console.log(` total ${outcomes.length}   ok ${ok}   failed ${outcomes.length - ok}`);
  console.log(` accounts -> ${accountsFile}`);
  process.exitCode = ok === outcomes.length ? 0 : 1;
}

main().catch((err) => {
  console.error("fatal:", err?.message || err);
  process.exit(1);
});
