// Headful browser token harvester. Launches a real Chrome/Edge with a fresh
// profile and a CDP port, walks the register page, and reads the Turnstile token
// out of the DOM once the widget settles. Pure Node: HTTP for discovery, raw
// WebSocket for Runtime.evaluate. No Puppeteer, no Playwright.
//
// The token is minted by the browser the person is actually using, which is the
// point: it separates "browser fingerprint is flagged" from "synthetic input is
// flagged" without changing either variable.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request, sleep } from "../lib/http.js";

const WINDOWS_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  `${process.env.LOCALAPPDATA ?? ""}\\Google\\Chrome\\Application\\chrome.exe`,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
];

const POSIX_CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

export function findBrowser() {
  const candidates = process.platform === "win32" ? WINDOWS_CANDIDATES : POSIX_CANDIDATES;
  const found = candidates.find((path) => path && existsSync(path));
  if (!found) throw new Error("no Chrome/Edge binary found; pass --browser <path>");
  return found;
}

// Headless Chrome advertises "HeadlessChrome/<v>" in the UA and Turnstile reads
// it. Ask the binary for its major version so we can pass a matching normal UA.
export function browserMajor(binary) {
  try {
    const out = process.platform === "win32"
      ? spawnSync("powershell", ["-NoProfile", "-Command", `(Get-Item '${binary}').VersionInfo.ProductVersion`], { encoding: "utf8", timeout: 8000 })
      : spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 8000 });
    const m = String(out.stdout ?? "").match(/(\d+)\./);
    if (m) return m[1];
  } catch { /* fall through */ }
  return "158";
}

export function desktopUserAgent(binary) {
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browserMajor(binary)}.0.0.0 Safari/537.36`;
}

async function cdp(port, path, method = "GET") {
  const res = await request(`http://127.0.0.1:${port}${path}`, { method, expectJson: true, timeoutMs: 4000, retries: 0 });
  if (res.status >= 400) throw new Error(`CDP ${path} HTTP ${res.status}`);
  return res.json ?? res.text;
}

async function waitForEndpoint(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const version = await cdp(port, "/json/version");
      if (version?.webSocketDebuggerUrl) return version;
    } catch { /* browser still starting */ }
    await sleep(400);
  }
  throw new Error(`CDP endpoint on :${port} did not come up in ${timeoutMs}ms`);
}

/** A debug port the OS just handed out, so a sibling lane cannot own it. */
function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(0));
    server.listen(0, "127.0.0.1", () => {
      const assigned = server.address()?.port ?? 0;
      server.close(() => resolve(assigned));
    });
  });
}

/** A detached Chrome survives its parent, so taskkill the whole tree. */
function killChrome(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 8000,
        windowsHide: true,
      });
    } else {
      process.kill(child.pid, "SIGKILL");
    }
  } catch { /* already exited */ }
}

async function pageTarget(port, url) {
  const list = await cdp(port, "/json/list");
  const existing = (Array.isArray(list) ? list : []).find((t) => t.type === "page" && t.url?.includes("gp-tree.com"));
  if (existing) return existing;
  const created = await cdp(port, `/json/new?${encodeURIComponent(url)}`, "PUT");
  if (!created?.webSocketDebuggerUrl) throw new Error("could not create a page target over CDP");
  return created;
}

class Session {
  #ws;
  #next = 1;
  #pending = new Map();

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      const slot = this.#pending.get(msg.id);
      if (!slot) return;
      this.#pending.delete(msg.id);
      if (msg.error) slot.reject(new Error(msg.error.message));
      else slot.resolve(msg.result);
    });
  }

  static async open(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP websocket failed")), { once: true });
    });
    return new Session(ws);
  }

  send(method, params = {}) {
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (!this.#pending.has(id)) return;
        this.#pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, 20_000);
    });
  }

  close() {
    try { this.#ws.close(); } catch { /* already gone */ }
  }
}

async function evaluate(session, expression) {
  const result = await session.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text ?? "evaluate threw");
  return result.result?.value;
}

/**
 * Launch a visible browser at the register page and poll for the Turnstile token.
 * Calls onTick({ state, tokenLength }) roughly once a second so a caller can
 * narrate what the widget is doing (rendered / interactive / verifying / stuck).
 */
export async function harvestToken({
  url,
  port = 9222,
  headless = false,
  offscreen = false,
  stealth = true,
  timeoutMs = 300_000,
  failFastMs = 15_000,
  profileDir = join(tmpdir(), `gp-signup-profile-${Date.now()}`),
  browserPath,
  proxy,
  onTick,
  keepOpen = true,
  autoClick = false,
  autoReload = false,
}) {
  const binary = browserPath ?? findBrowser();
  mkdirSync(profileDir, { recursive: true });

  // A previous harvest may already own the port and a live window: reuse it
  // instead of spawning a second browser that would fail to bind the debug port.
  let alreadyRunning = false;
  try {
    const probe = await cdp(port, "/json/version");
    alreadyRunning = Boolean(probe?.webSocketDebuggerUrl);
  } catch { /* nothing listening */ }

  const buildArgs = (debugPort, profile) => [
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-blink-features=AutomationControlled",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-features=Translate,OptimizationHints",
    // A loaded machine plus a fresh profile can spend half a minute before the
    // first paint; keep Chrome from doing housekeeping nobody asked for.
    "--disable-component-update",
    "--disable-sync",
    "--no-pings",
    "--metrics-recording-only",
    ...(offscreen ? ["--window-position=-32000,-32000", "--window-size=1280,900"] : ["--start-maximized"]),
    "--new-window",
    ...(headless ? ["--headless=new", "--window-size=1920,1200"] : []),
    ...(headless && stealth ? [`--user-agent=${desktopUserAgent(binary)}`] : []),
    ...(proxy ? [`--proxy-server=${proxy}`] : []),
    ...(process.env.GP_CHROME_FLAGS ? process.env.GP_CHROME_FLAGS.split(/\s+/).filter(Boolean) : []),
    url,
  ];

  // Several lanes race mints at once, and a port that was free when the caller
  // picked it can be taken by a sibling before Chrome binds it. The symptom is
  // "CDP endpoint did not come up" after 25s of nothing. Ask the OS for a fresh
  // port and relaunch instead of failing the whole exit.
  let child = null;
  let activePort = port;
  let activeProfile = profileDir;
  let version = null;
  let launchError = null;
  const launches = alreadyRunning ? 3 : 4;
  for (let attempt = 0; attempt < launches; attempt += 1) {
    const reuse = alreadyRunning && attempt === 0;
    if (!reuse) {
      if (attempt > 0) {
        activePort = (await freePort()) || port + attempt;
        activeProfile = `${profileDir}-${attempt}`;
        mkdirSync(activeProfile, { recursive: true });
      }
      child = spawn(binary, buildArgs(activePort, activeProfile), { detached: true, stdio: "ignore" });
      child.unref();
    }
    try {
      version = await waitForEndpoint(activePort, reuse ? 5000 : 40_000);
      break;
    } catch (error) {
      launchError = error;
      version = null;
      killChrome(child);
      child = null;
    }
  }
  if (!version) {
    throw launchError ?? new Error(`CDP endpoint on :${activePort} did not come up`);
  }
  let target = await pageTarget(activePort, url);
  let session = await Session.open(target.webSocketDebuggerUrl);
  try { await session.send("Runtime.enable"); } catch { /* evaluate still works on most pages */ }
  try { await session.send("Page.enable"); } catch { /* optional */ }
  try { await session.send("Page.bringToFront"); } catch { /* window may be occluded */ }

  const attach = async () => {
    try { session.close(); } catch { /* gone */ }
    target = await pageTarget(activePort, url);
    session = await Session.open(target.webSocketDebuggerUrl);
    try { await session.send("Runtime.enable"); await session.send("Page.bringToFront"); } catch { /* best effort */ }
  };

  // Turnstile renders into a cross-origin OOPIF whose host lives in a closed
  // shadow root, so page-level input can miss it. Connect to the widget's own
  // CDP target, wait until the checkbox is actually hittable (the widget shows a
  // spinner first), then click it in frame-local coordinates immediately.
  const clickWidget = async () => {
    try {
      const targets = await cdp(activePort, "/json/list");
      const frame = (Array.isArray(targets) ? targets : []).find(
        (t) => t.webSocketDebuggerUrl && t.url?.includes("challenges.cloudflare.com"),
      );
      if (!frame) return false;
      const widget = await Session.open(frame.webSocketDebuggerUrl);
      try {
        await widget.send("DOM.enable");
        const points = [[30, 32], [24, 30], [40, 32], [22, 40]];
        let ready = false;
        for (const [x, y] of points) {
          try {
            const loc = await widget.send("DOM.getNodeForLocation", { x, y, includeUserAgentShadowDOM: true });
            const ref = loc.nodeId ? { nodeId: loc.nodeId } : { backendNodeId: loc.backendNodeId };
            if (!ref.nodeId && !ref.backendNodeId) continue;
            const desc = await widget.send("DOM.describeNode", { ...ref, depth: 0 });
            if (desc.node?.nodeName === "INPUT") { ready = true; break; }
          } catch { /* widget mid-render */ }
        }
        if (!ready) return false;
        await widget.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 24, y: 28 });
        await widget.send("Input.dispatchMouseEvent", {
          type: "mousePressed", x: 30, y: 32, button: "left", buttons: 1, clickCount: 1,
        });
        await widget.send("Input.dispatchMouseEvent", {
          type: "mouseReleased", x: 30, y: 32, button: "left", buttons: 0, clickCount: 1,
        });
      } finally {
        widget.close();
      }
      return true;
    } catch {
      return false;
    }
  };

  const deadline = Date.now() + timeoutMs;
  const startedAt = Date.now();
  let last = { state: "starting", tokenLength: 0 };
  let misses = 0;
  let ticks = 0;
  let failedTicks = 0;
  let lastClickAt = 0;
  let lastReloadAt = Date.now();
  try {
    while (Date.now() < deadline) {
      let snapshot = null;
      try {
        snapshot = await evaluate(
          session,
          `(() => {
            const input = document.querySelector('input[name="cf-turnstile-response"]');
            const holder = document.querySelector('.cf-turnstile-holder');
            return {
              url: location.href,
              tokenLength: input?.value?.length ?? 0,
              token: input?.value ?? "",
              holderText: holder?.innerText?.slice(0, 80) ?? "",
              holder: Boolean(holder),
              frames: [...document.querySelectorAll('iframe')].length,
            };
          })()`,
        );
        misses = 0;
      } catch (error) {
        misses += 1;
        const tick = { state: "unresponsive", tokenLength: 0, holderText: error.message.slice(0, 60), url: last.url };
        if (JSON.stringify(tick) !== JSON.stringify(last)) {
          last = tick;
          onTick?.(tick);
        }
        if (misses === 2) {
          try { await session.send("Page.reload", { ignoreCache: false }); } catch { /* renderer may be wedged */ }
        }
        if (misses >= 3) {
          try { await attach(); misses = 0; } catch { /* endpoint may be restarting */ }
        }
        await sleep(1500);
        continue;
      }

      const state = snapshot.tokenLength > 0 ? "solved" : snapshot.holder ? "widget" : "no-widget";
      const tick = { state, tokenLength: snapshot.tokenLength, holderText: snapshot.holderText, url: snapshot.url };
      if (JSON.stringify(tick) !== JSON.stringify(last)) {
        last = tick;
        onTick?.(tick);
      }
      ticks += 1;
      // A dead or rejecting proxy lands on chrome-error:// or stays on
      // about:blank. Bail in seconds instead of burning the token window.
      if (failFastMs > 0 && snapshot.tokenLength === 0) {
        const url = String(snapshot.url || "");
        const errorPage = url.startsWith("chrome-error://");
        const blank = url === "about:blank" || url === "";
        failedTicks = errorPage || blank ? failedTicks + 1 : 0;
        if ((errorPage && failedTicks >= 2) || (blank && Date.now() - startedAt > failFastMs)) {
          throw new Error(
            `page did not load through this route (${url || "no url"}). ` +
              "The exit is offline, or it intercepts TLS and Chrome refused its certificate.",
          );
        }
      }
      if (autoReload && snapshot.tokenLength === 0 && Date.now() - lastReloadAt > 20_000) {
        try {
          await session.send("Page.reload", { ignoreCache: true });
          lastReloadAt = Date.now();
          onTick?.({ state: "reload", tokenLength: 0, holderText: "", url: snapshot.url });
        } catch { /* renderer busy */ }
      }
      if (autoClick && snapshot.tokenLength === 0 && Date.now() - lastClickAt > 15_000) {
        try {
          if (await clickWidget()) {
            lastClickAt = Date.now();
            onTick?.({ state: "click", tokenLength: 0, holderText: "", url: snapshot.url });
          }
        } catch { /* widget may be mid-render */ }
      }
      if (snapshot.tokenLength > 0) {
        return { token: snapshot.token, browserVersion: version.Browser, profileDir: activeProfile, port: activePort, keptOpen: keepOpen };
      }
      await sleep(1000);
    }
    throw new Error(`no token after ${timeoutMs}ms — widget state: ${last.state} ${last.holderText || ""}`.trim());
  } finally {
    session.close();
    if (!keepOpen) {
      try { await cdp(activePort, `/json/close/${target.id}`); } catch { /* page already closed */ }
    }
  }
}
