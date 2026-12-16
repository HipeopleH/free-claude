'use strict';

const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');

const LAUNCH_DEFAULTS = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-blink-features=AutomationControlled',
  // Kills the "Edge closed unexpectedly / Restore pages" bubble at the source.
  '--disable-session-crashed-bubble',
  '--hide-crash-restore-bubble',
  '--no-service-autorun',
  '--disable-component-update',
  '--disable-sync',
  '--disable-background-networking',
  '--disable-breakpad',
  '--disable-crash-reporter',
  '--disable-domain-reliability',
  '--disable-client-side-phishing-detection',
  '--disable-default-apps',
  '--disable-features=Translate,MediaRouter,OptimizationHints',
  '--metrics-recording-only',
  '--no-pings',
  '--disable-dev-shm-usage',
  '--renderer-process-limit=2',
  '--js-flags=--max-old-space-size=256',
  '--disk-cache-size=33554432',
];

/**
 * Rewrites the profile's Preferences so Chromium never offers to restore a
 * session, even after a hard kill. The launch flags alone are not enough on
 * Edge, which reads exit state from this file.
 */
function patchProfilePrefs(profileDir) {
  const prefsPath = path.join(profileDir, 'Default', 'Preferences');
  try {
    fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
    let prefs = {};
    if (fs.existsSync(prefsPath)) {
      try { prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8')) || {}; } catch { prefs = {}; }
    }
    prefs.profile = prefs.profile || {};
    prefs.profile.exit_type = 'Normal';
    prefs.profile.exited_cleanly = true;
    prefs.session = prefs.session || {};
    prefs.session.restore_on_startup = 4;      // 4 = open the New Tab Page
    prefs.session.startup_urls = [];
    prefs.browser = prefs.browser || {};
    prefs.browser.show_home_button = false;
    prefs.credentials_enable_service = false;
    prefs.credentials_enable_autosignin = false;
    if (prefs.edge) {
      prefs.edge = { ...prefs.edge, first_run_completed: true };
    }
    fs.writeFileSync(prefsPath, JSON.stringify(prefs), 'utf8');
  } catch { /* profile may be locked; flags still cover most cases */ }
}

const EDGE_CANDIDATES = [  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

function findBrowser() {
  for (const p of EDGE_CANDIDATES) if (fs.existsSync(p)) return p;
  throw new Error('No Edge/Chrome binary found. Set BROWSER_PATH env var.');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Returns a port that is currently bindable, so two runs never collide. */
function freePort(preferred) {
  return new Promise((resolve) => {
    const tryBind = (port, done) => {
      const srv = net.createServer();
      srv.once('error', () => done(false));
      srv.once('listening', () => srv.close(() => done(true)));
      srv.listen(port, '127.0.0.1');
    };
    if (preferred) {
      tryBind(preferred, (ok) => (ok ? resolve(preferred) : tryBind(0, (ok2) => {
        if (!ok2) throw new Error('no bindable port');
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
          const p = srv.address().port;
          srv.close(() => resolve(p));
        });
      })));
      return;
    }
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function httpJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
        return;
      }
      if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of this.listeners.get(msg.method)) fn(msg.params);
      }
    });

    const failAll = (reason) => {
      for (const [, { reject }] of this.pending) reject(new Error(reason));
      this.pending.clear();
      this.closed = true;
    };
    ws.addEventListener('close', () => failAll('CDP socket closed'));
    ws.addEventListener('error', () => failAll('CDP socket error'));
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP websocket failed')), { once: true });
    });
    return new CDP(ws);
  }

  send(method, params = {}, timeoutMs = 45000, sessionId) {
    if (this.closed) return Promise.reject(new Error(`CDP closed; dropped ${method}`));
    const id = this.nextId++;
    const packet = { id, method, params };
    if (sessionId) packet.sessionId = sessionId;
    const payload = JSON.stringify(packet);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(payload);
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method).delete(fn);
  }

  once(method, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      let off;
      const timer = setTimeout(() => {
        if (off) off();
        reject(new Error(`Event timeout: ${method}`));
      }, timeoutMs);
      off = this.on(method, (params) => {
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

/**
 * Launches a persistent-profile browser with a debugging port and attaches
 * to the first page target. Returns { cdp, proc, profileDir }.
 */
/**
 * Chromium silently hands a new launch off to an existing process on the same
 * profile, and that process has no debugging port of ours. Kill any stale
 * browser bound to this profile before spawning. No-op on non-Windows.
 */
function clearStaleProfile(profileDir) {
  if (process.platform !== 'win32') return;
  const needle = profileDir.replace(/'/g, "''");
  const script = [
    `$n='${needle}';`,
    `Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" |`,
    `Where-Object { $_.CommandLine -and $_.CommandLine.Contains($n) } |`,
    `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
  ].join(' ');
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'ignore',
      timeout: 8000,
    });
  } catch { /* nothing to clear, or no permission */ }
}

/**
 * Keeps a headed run out of sight without killing the compositor.
 *
 * SW_HIDE stops frame production, which breaks Page.captureScreenshot and
 * throttles rAF enough that Turnstile starts failing. Off-screen positioning
 * keeps the window fully rendered and fully invisible.
 */
function hideWindowByTitle(profileDir) {
  if (process.platform !== 'win32') return;
  const needle = profileDir.replace(/'/g, "''");
  const script = [
    `$n='${needle}';`,
    `Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);';`,
    `Start-Sleep -Milliseconds 1200;`,
    `Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" |`,
    `Where-Object { $_.CommandLine -and $_.CommandLine.Contains($n) } |`,
    `ForEach-Object { $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; if ($p -and $p.MainWindowHandle -ne 0) { [void][W.U]::SetWindowPos($p.MainWindowHandle, [IntPtr]::Zero, -32000, -32000, 0, 0, 0x0001) } }`,
  ].join(' ');
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'ignore',
      timeout: 15000,
    });
  } catch { /* window already gone */ }
}

async function launch({ userDataDir, port, headless = false, startUrl = 'about:blank', extraArgs = [], proxyServer = null, hide = false }) {
  const binary = process.env.BROWSER_PATH || findBrowser();
  const profileDir = userDataDir || path.join(os.homedir(), '.wan-profile');
  fs.mkdirSync(profileDir, { recursive: true });

  // Never fight another browser for a port: reuse ours if alive, else take a free one.
  let version = null;
  if (port) {
    try { version = await httpJson(`http://127.0.0.1:${port}/json/version`); }
    catch { /* nothing listening */ }
  }
  if (!version) port = await freePort(0);

  let proc = null;
  if (!version) {
    clearStaleProfile(profileDir);
    patchProfilePrefs(profileDir);
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      ...LAUNCH_DEFAULTS,
      ...extraArgs,
      startUrl,
    ];
    if (proxyServer) args.unshift(`--proxy-server=${proxyServer}`);
    if (headless) args.unshift('--headless=new');

    proc = spawn(binary, args, { detached: false, stdio: 'ignore' });

    for (let i = 0; i < 150; i++) {
      try {
        version = await httpJson(`http://127.0.0.1:${port}/json/version`);
        break;
      } catch {
        await sleep(100);
      }
    }
    if (!version) {
      proc.kill();
      throw new Error(`Browser debugging endpoint never came up on port ${port}. `
        + 'Stale browser holding the profile? Close it, or pass --port with a free port.');
    }
    if (hide && !headless) hideWindowByTitle(profileDir);
  }

  const cdp = await CDP.connect(version.webSocketDebuggerUrl);
  // Attach to the page target (browser-level ws needs Target.attachToTarget).
  const { targetInfos } = await cdp.send('Target.getTargets');
  const page = targetInfos.find((t) => t.type === 'page');
  if (!page) throw new Error('No page target available.');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });

  // Wrap a session-scoped client so callers do not deal with sessionId.
  // Graceful close matters: a killed browser is what writes "closed unexpectedly"
  // into the profile and triggers the restore bubble next launch.
  const gracefulClose = async () => {
    try {
      await cdp.send('Browser.close', {}, 5000);
    } catch { /* already gone */ }
    await new Promise((r) => setTimeout(r, 1200));
    if (proc && proc.exitCode === null) {
      try { proc.kill(); } catch { /* gone */ }
    }
    patchProfilePrefs(profileDir);
  };

  const session = {
    send: (method, params = {}, timeoutMs) => cdp.send(method, params, timeoutMs, sessionId),
    on: cdp.on.bind(cdp),
    once: cdp.once.bind(cdp),
    close: () => { cdp.close(); if (proc) { try { proc.kill(); } catch { /* gone */ } } },
    closeGracefully: async () => { await gracefulClose(); cdp.close(); },
    sessionId,
  };
  return { cdp, session, proc, profileDir, port };
}

module.exports = { CDP, launch, sleep, findBrowser, freePort };
