/**
 * Edge launcher and page-target discovery for the CodeByAI signup flow.
 *
 * Headless first: `--headless=new` is the same renderer as a visible window
 * and, with a desktop user-agent, Turnstile clears it the way it clears GPTree's
 * headless mint. When Cloudflare does refuse the headless renderer the caller
 * falls back to an off-screen headful window, then to a visible one - see the
 * mode ladder in `signup.mjs`. Edge keeps one browser per user-data-dir: a
 * second launch hands off to the first and exits without writing
 * DevToolsActivePort. So the launcher adopts a live browser when the port file
 * answers, and only spawns when the profile is genuinely free.
 */

import { spawn, spawnSync, execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Cdp } from "./cdp.mjs";

const CANDIDATES = [
  process.env.CBAI_EDGE,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge Beta\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge Beta\\Application\\msedge.exe",
].filter(Boolean);

export function findEdge() {
  for (const path of CANDIDATES) {
    if (existsSync(path)) return path;
  }
  throw new Error("msedge.exe not found; set CBAI_EDGE to its full path");
}

async function waitFor(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(120);
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms`);
}

function run(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 15000 }, () => resolve());
  });
}

function killTree(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return run("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
}

/**
 * Last resort for a browser whose port file is gone: kill only processes that
 * name this exact profile. Never the user's own Edge.
 */
function killProfileHolders(profileDir) {
  if (process.platform !== "win32") return Promise.resolve();
  const escaped = profileDir.replace(/'/g, "''");
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | " +
    `Where-Object { $_.CommandLine -like '*${escaped}*' } | ` +
    "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
  return run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script]);
}

/** The port file can outlive the browser; only a live /json/version counts. */
async function livePort(devtoolsFile) {
  if (!existsSync(devtoolsFile)) return 0;
  const port = Number(readFileSync(devtoolsFile, "utf8").split(/\r?\n/)[0].trim());
  if (!Number.isInteger(port) || port <= 0) return 0;
  const res = await fetch(`http://127.0.0.1:${port}/json/version`).catch(() => null);
  return res?.ok ? port : 0;
}

/**
 * Headless builds advertise "HeadlessChrome/<v>" / "HeadlessEdg/<v>" in the
 * user agent and Cloudflare reads it. Ask the binary for its real major version
 * once and pass a matching normal desktop UA to a headless launch.
 */
const uaCache = new Map();

function browserMajor(exe) {
  try {
    const out = spawnSync(
      "powershell",
      ["-NoProfile", "-Command", `(Get-Item '${exe.replace(/'/g, "''")}').VersionInfo.ProductVersion`],
      { encoding: "utf8", timeout: 8000 },
    );
    const m = String(out.stdout ?? "").match(/(\d+)\./);
    if (m) return m[1];
  } catch {
    /* fall through */
  }
  return "158";
}

function desktopUserAgent(exe) {
  if (!uaCache.has(exe)) {
    const major = browserMajor(exe);
    uaCache.set(
      exe,
      `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36 Edg/${major}.0.0.0`,
    );
  }
  return uaCache.get(exe);
}

function spawnEdge(exe, profileDir, startUrl, windowSize, proxy, mode = "visible") {
  const headless = mode === "headless";
  const child = spawn(
    exe,
    [
      "--remote-debugging-port=0",
      "--remote-allow-origins=*",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-blink-features=AutomationControlled",
      "--disable-features=Translate,msEdgeSidebarV2",
      "--disable-background-networking",
      // Headless and off-screen windows can be throttled as "occluded"; the
      // Turnstile widget needs the page painting to issue a token.
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      // A signup through a free exit must send the page, cookies and the
      // Turnstile frames through that same exit.
      ...(proxy ? [`--proxy-server=${/^[a-z]+:\/\//i.test(proxy) ? proxy : `http://${proxy}`}`] : []),
      ...(headless
        ? ["--headless=new", "--window-size=1920,1200", `--user-agent=${desktopUserAgent(exe)}`]
        : [
            `--window-size=${windowSize}`,
            mode === "offscreen" ? "--window-position=-32000,-32000" : "--window-position=60,60",
          ]),
      startUrl,
    ],
    { stdio: "ignore" },
  );
  child.on("error", () => {});
  return child;
}

async function closeBrowser(port) {
  const version = await fetch(`http://127.0.0.1:${port}/json/version`).catch(() => null);
  if (!version?.ok) return false;
  const info = await version.json().catch(() => null);
  if (!info?.webSocketDebuggerUrl) return false;
  const cdp = await Cdp.open(info.webSocketDebuggerUrl, { timeoutMs: 5000 }).catch(() => null);
  if (!cdp) return false;
  await cdp.send("Browser.close", {}, { timeoutMs: 4000 }).catch(() => {});
  cdp.close();
  return true;
}

/**
 * Launch or adopt Edge with a profile directory. Returns a handle whose close()
 * shuts the browser down and waits for the profile to be free.
 *
 * With a proxy, adoption is deliberately disabled: an Edge that is already
 * running for this profile was launched without (or with another) exit, and
 * hand-off would ignore the new --proxy-server. Only processes naming this
 * exact profile are stopped.
 */
export async function launchEdge({
  profileDir,
  startUrl = "about:blank",
  windowSize = "1280,900",
  proxy = "",
  mode = process.env.CBAI_EDGE_MODE || "headless",
} = {}) {
  const exe = findEdge();
  profileDir = resolve(profileDir);
  mkdirSync(profileDir, { recursive: true });
  const devtoolsFile = join(profileDir, "DevToolsActivePort");

  let adopted = 0;
  let child = null;

  if (proxy) {
    await killProfileHolders(profileDir);
    await sleep(500);
    rmSync(devtoolsFile, { force: true });
  } else {
    adopted = await livePort(devtoolsFile);
  }

  if (!adopted) {
    rmSync(devtoolsFile, { force: true });
    child = spawnEdge(exe, profileDir, startUrl, windowSize, proxy, mode);

    try {
      await waitFor(async () => {
        const port = await livePort(devtoolsFile);
        if (port) adopted = port;
        return Boolean(adopted);
      }, 20000, "Edge DevTools endpoint");
    } catch {
      // The launch may have handed off to a hidden owner of this profile.
      await killTree(child);
      await killProfileHolders(profileDir);
      await sleep(800);
      rmSync(devtoolsFile, { force: true });
      child = spawnEdge(exe, profileDir, startUrl, windowSize, proxy, mode);
      await waitFor(async () => {
        const port = await livePort(devtoolsFile);
        if (port) adopted = port;
        return Boolean(adopted);
      }, 20000, "Edge DevTools endpoint (second attempt)");
    }
  }

  return {
    exe,
    port: adopted,
    url: `http://127.0.0.1:${adopted}`,
    acquired: !child,
    async close() {
      await closeBrowser(adopted);
      await sleep(600);
      if (await livePort(devtoolsFile)) {
        await killTree(child);
        await killProfileHolders(profileDir);
        await sleep(400);
      }
      await killTree(child);
    },
  };
}

/**
 * Pick the first real page target, or open one when Edge came up without any.
 * The about:blank the launcher names is normally enough.
 */
export async function getPageTarget(base, { preferUrl } = {}) {
  const list = async () => {
    const res = await fetch(`${base}/json/list`);
    if (!res.ok) throw new Error(`CDP target list failed: HTTP ${res.status}`);
    return res.json();
  };

  const pages = (rows) =>
    rows.filter((row) => row.type === "page" && !String(row.url).startsWith("devtools://") && row.webSocketDebuggerUrl);

  const rows = pages(await list());
  if (preferUrl) {
    const hit = rows.find((row) => String(row.url).includes(preferUrl));
    if (hit) return hit;
  }
  if (rows.length) return rows[0];

  const created = await fetch(`${base}/json/new?${encodeURIComponent("about:blank")}`, { method: "PUT" });
  if (!created.ok) throw new Error(`Could not open a page target: HTTP ${created.status}`);
  const row = await created.json();
  if (!row.webSocketDebuggerUrl) throw new Error("New page target has no websocket URL");
  return row;
}

