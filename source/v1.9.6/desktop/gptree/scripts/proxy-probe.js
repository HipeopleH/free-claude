// Probe candidate proxies with the real Chrome network stack.
//
// A proxy can answer curl/undici and still fail Chrome (tunnel refused, TLS
// interception, HTTP/1.0 CONNECT quirks). This launches headless Chrome
// against the target's preflight through each candidate, in parallel, and keeps
// only the ones that get a real gp-tree response.
//
// The deadline resolves the race; cleanup (kill + profile delete) happens in the
// background so one slow proxy cannot stall the whole batch.
//
//   node scripts/proxy-probe.js <proxy> [<proxy> ...] [--need N] [--timeout ms] [--concurrency N]

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBrowser, desktopUserAgent } from "../src/browser/harvest.js";

const argv = process.argv.slice(2);
const flags = {};
const proxies = [];
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg.startsWith("--")) {
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags[arg.slice(2)] = next;
      i += 1;
    } else {
      flags[arg.slice(2)] = "1";
    }
  } else {
    proxies.push(arg);
  }
}

const need = Math.max(1, Number(flags.need ?? 2));
const timeoutMs = Math.max(2500, Number(flags.timeout ?? 6000));
const concurrency = Math.max(1, Number(flags.concurrency ?? 6));
const limit = Math.max(1, Number(flags.max ?? proxies.length));
const target = "https://gp-tree.com/api/invites/status";
const binary = findBrowser();
const ua = desktopUserAgent(binary);

function cleanup(pid, profile) {
  if (pid) {
    try {
      if (process.platform === "win32") {
        const child = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
          detached: true,
        });
        child.unref();
      }
    } catch { /* already gone */ }
  }
  setTimeout(() => {
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 2 }); } catch { /* locked */ }
  }, 1500);
}

function probe(proxy) {
  const profile = mkdtempSync(join(tmpdir(), "gp-probe-"));
  const started = Date.now();
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(binary, [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--mute-audio",
        `--user-data-dir=${profile}`,
        `--user-agent=${ua}`,
        "--virtual-time-budget=4000",
        "--dump-dom",
        `--proxy-server=http://${proxy}`,
        target,
      ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch {
      resolve({ proxy, ok: false, ms: Date.now() - started, note: "spawn failed" });
      return;
    }

    let out = "";
    let settled = false;
    child.stdout.on("data", (chunk) => { out += chunk.toString(); });
    const finish = (ok, note) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!ok) cleanup(child.pid, profile);
      resolve({ proxy, ok, ms: Date.now() - started, note });
    };
    const timer = setTimeout(() => finish(false, "timeout"), timeoutMs);
    child.on("error", () => finish(false, "spawn failed"));
    child.on("exit", () => finish(out.includes("daily_pool"), out.slice(0, 80).replace(/\s+/g, " ")));
  });
}

const hits = [];
const misses = [];
let cursor = 0;
async function worker() {
  while (cursor < proxies.length && cursor < limit && hits.length < need) {
    const proxy = proxies[cursor];
    cursor += 1;
    const result = await probe(proxy);
    if (result.ok) hits.push(result);
    else misses.push(result);
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, proxies.length, limit) }, worker));
hits.sort((a, b) => a.ms - b.ms);
console.log(JSON.stringify({
  tested: hits.length + misses.length,
  ok: hits.length,
  need,
  hits,
  misses: misses.slice(0, 12),
}, null, 2));
