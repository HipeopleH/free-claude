// Minimal DevTools-protocol client for the freeclaude side browser.
//
// This is deliberately dependency-free: the desktop build ships one node.exe
// and the bridge already relies on Node built-ins. Node 22+ has a global
// WebSocket, which is all a CDP client needs.

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const LAUNCH_FLAGS = [
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-blink-features=AutomationControlled",
  "--disable-session-crashed-bubble",
  "--hide-crash-restore-bubble",
  "--no-service-autorun",
  "--disable-component-update",
  "--disable-sync",
  "--disable-background-networking",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
  "--disable-breakpad",
  "--disable-crash-reporter",
  "--disable-domain-reliability",
  "--disable-client-side-phishing-detection",
  "--disable-default-apps",
  "--disable-features=CalculateNativeWinOcclusion,Translate,MediaRouter,OptimizationHints",
  "--metrics-recording-only",
  "--no-pings",
  "--disable-dev-shm-usage",
  "--renderer-process-limit=2",
  "--js-flags=--max-old-space-size=384",
  "--disk-cache-size=67108864",
  // Headless: the page is rendered for the panel mirror only, so no separate
  // browser window ever appears on or beside the desktop.
  "--headless=new",
  "--window-size=390,844",
];

const BROWSER_CANDIDATES = [
  process.env.FREECLAUDE_BROWSER_BIN || "",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "Microsoft", "Edge", "Application", "msedge.exe")
    : "",
];

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function findBrowser() {
  for (const candidate of BROWSER_CANDIDATES) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* unreadable path */
    }
  }
  throw new Error(
    "No Edge or Chrome was found. Install Microsoft Edge, or set FREECLAUDE_BROWSER_BIN to a Chromium binary.",
  );
}

function patchProfilePrefs(profileDir) {
  const prefsPath = path.join(profileDir, "Default", "Preferences");
  try {
    fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
    let prefs = {};
    if (fs.existsSync(prefsPath)) {
      try {
        prefs = JSON.parse(fs.readFileSync(prefsPath, "utf8")) || {};
      } catch {
        prefs = {};
      }
    }
    prefs.profile = prefs.profile || {};
    prefs.profile.exit_type = "Normal";
    prefs.profile.exited_cleanly = true;
    prefs.session = prefs.session || {};
    prefs.session.restore_on_startup = 4;
    prefs.session.startup_urls = [];
    prefs.browser = prefs.browser || {};
    prefs.browser.show_home_button = false;
    prefs.credentials_enable_service = false;
    prefs.credentials_enable_autosignin = false;
    if (prefs.edge) prefs.edge = { ...prefs.edge, first_run_completed: true };
    fs.writeFileSync(prefsPath, JSON.stringify(prefs), "utf8");
  } catch {
    /* profile may be locked; launch flags still cover most of it */
  }
}

/** Kill a browser left attached to our profile (crashed previous run). */
export function clearStaleProfile(profileDir) {
  if (process.platform !== "win32") return;
  const needle = profileDir.replace(/'/g, "''");
  const script = [
    `$n='${needle}';`,
    `Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" |`,
    `Where-Object { $_.CommandLine -and $_.CommandLine.Contains($n) } |`,
    `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
  ].join(" ");
  try {
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      stdio: "ignore",
      timeout: 10000,
    });
  } catch {
    /* nothing to clear */
  }
}

/** Returns a port that is bindable right now. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.once("listening", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.listen(0, "127.0.0.1");
  });
}

export async function httpJson(url, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`GET ${url} -> ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;

    ws.addEventListener("message", (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
        else resolve(message.result);
        return;
      }
      if (message.method && this.listeners.has(message.method)) {
        for (const fn of this.listeners.get(message.method)) {
          try {
            fn(message.params || {});
          } catch {
            /* listener errors must not break the socket */
          }
        }
      }
    });

    const failAll = (reason) => {
      this.closed = true;
      for (const [, { reject }] of this.pending) reject(new Error(reason));
      this.pending.clear();
    };
    ws.addEventListener("close", () => failAll("CDP socket closed"));
    ws.addEventListener("error", () => failAll("CDP socket error"));
  }

  static async connect(wsUrl) {
    if (typeof WebSocket === "undefined") {
      throw new Error(
        "This Node.js is too old for the side browser (it needs the built-in WebSocket, Node 22+). The app ships its own node.exe when built on a machine that has one.",
      );
    }
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP websocket timed out")), 10000);
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("CDP websocket failed"));
        },
        { once: true },
      );
    });
    return new CDP(ws);
  }

  send(method, params = {}, timeoutMs = 30000, sessionId) {
    if (this.closed) return Promise.reject(new Error(`CDP closed; dropped ${method}`));
    const id = this.nextId++;
    const packet = { id, method, params };
    if (sessionId) packet.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        this.ws.send(JSON.stringify(packet));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }

  close() {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

/**
 * Launch (or attach to) a headless Chromium with an isolated profile. The
 * page has no window of its own; server.mjs mirrors it into the chat panel.
 * Returns { cdp, session, proc, port, profileDir, close }.
 */
export async function launchBrowser({
  profileDir,
  port = 0,
  startUrl = "about:blank",
  extraArgs = [],
} = {}) {
  const binary = findBrowser();
  const home = profileDir || path.join(os.homedir(), ".freeclaude-browser");
  fs.mkdirSync(home, { recursive: true });

  let version = null;
  if (port) {
    try {
      version = await httpJson(`http://127.0.0.1:${port}/json/version`);
    } catch {
      /* nothing there */
    }
  }
  if (!version) port = await freePort();

  let proc = null;
  if (!version) {
    clearStaleProfile(home);
    patchProfilePrefs(home);
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${home}`,
      ...LAUNCH_FLAGS,
      ...extraArgs,
      startUrl,
    ];
    proc = spawn(binary, args, { detached: false, stdio: "ignore", windowsHide: false });
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        version = await httpJson(`http://127.0.0.1:${port}/json/version`, 800);
        break;
      } catch {
        await sleep(100);
      }
    }
    if (!version) {
      try {
        proc.kill();
      } catch {
        /* gone */
      }
      throw new Error(
        `The browser's debugging endpoint never came up on port ${port}. A stale Edge may be holding the profile.`,
      );
    }
  }

  const cdp = await CDP.connect(version.webSocketDebuggerUrl);
  let target = (await cdp.send("Target.getTargets")).targetInfos.find((row) => row.type === "page");
  if (!target) {
    const created = await cdp.send("Target.createTarget", { url: startUrl || "about:blank" });
    target = { targetId: created.targetId };
  }
  const { sessionId } = await cdp.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });

  const send = (method, params = {}, timeoutMs) => cdp.send(method, params, timeoutMs, sessionId);

  const close = async ({ graceful = true } = {}) => {
    if (graceful) {
      try {
        await cdp.send("Browser.close", {}, 5000);
      } catch {
        /* already gone */
      }
      await sleep(900);
    }
    cdp.close();
    if (proc && proc.exitCode === null) {
      try {
        proc.kill();
      } catch {
        /* gone */
      }
    }
    patchProfilePrefs(home);
  };

  return { cdp, send, targetId: target.targetId, proc, port, profileDir: home, close };
}
