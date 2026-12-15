// Find live HTTP proxies fast.
//
// The old scan tested a stale seed file with one curl process per proxy. This
// version keeps curl (it matches what Chrome can tunnel) but:
//
//  * pulls fresh public lists at run time, in quality order,
//  * probes with 64 concurrent curls and short timeouts,
//  * stops as soon as it has enough live exits,
//  * tests exits that already produced a token first (state/proxies/live.txt).
//
//   node scripts/proxy-scan.js [max] [--need N] [--timeout S] [--concurrency N]

import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

const argv = process.argv.slice(2);
const flags = {};
const positional = [];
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
    positional.push(arg);
  }
}

const max = Math.max(60, Number(flags.max ?? flags.samples ?? positional[0] ?? 1200));
const need = Math.max(1, Number(flags.need ?? 8));
const maxTime = Math.max(2, Number(flags.timeout ?? 6));
const concurrency = Math.max(8, Number(flags.concurrency ?? 64));
const target = "https://gp-tree.com/api/invites/status";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

// Order matters: the first sources are refreshed most often and are the
// cleanest lists. Local seed files are still useful when the network is offline.
const SOURCES = [
  ["geonode", "https://proxylist.geonode.com/api/proxy-list?limit=500&page=1&sort_by=lastChecked&sort_type=desc&protocols=http%2Chttps", (text) => {
    try {
      const rows = JSON.parse(text)?.data ?? [];
      return rows
        .filter((row) => (Array.isArray(row.protocols) ? row.protocols.some((p) => /https?/.test(p)) : true))
        .map((row) => `${row.ip}:${row.port}`);
    } catch {
      return [];
    }
  }],
  // HTTPS-classified lists: entries that advertise CONNECT tunneling. Plain
  // "http" lists (and hide.mn) often answer 400 on CONNECT and can never
  // reach an HTTPS target.
  ["proxy-list-ssl", "https://www.proxy-list.download/api/v1/get?type=https"],
  ["proxifly-ssl", "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/https/data.txt"],
  ["proxyscrape", "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text"],
  ["proxyspace", "https://proxyspace.pro/http.txt"],
  ["proxy-list.download", "https://www.proxy-list.download/api/v1/get?type=http"],
  ["openproxylist", "https://api.openproxylist.xyz/http.txt"],
  ["openproxy-ssl", "https://openproxylist.xyz/https.txt"],
  ["proxifly", "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt"],
  ["monosans", "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt"],
  ["speedx", "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt"],
  ["clarketm", "https://raw.githubusercontent.com/clarketm/proxy-list/master/proxy-list-raw.txt"],
];

const proxyPattern = /\b(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})\b/;
const parse = (text) => {
  const out = [];
  for (const token of String(text ?? "").split(/\s+/)) {
    const m = token.match(proxyPattern);
    if (m) out.push(`${m[1]}:${m[2]}`);
  }
  return out;
};

const fresh = new Map();
await Promise.all(
  SOURCES.map(async (source) => {
    const [label, url, parseRows] = source;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { "user-agent": UA } });
      if (!res.ok) return;
      const text = await res.text();
      const parsed = parseRows ? parseRows(text) : parse(text);
      const rows = [...new Set(parsed)].filter((row) => proxyPattern.test(row));
      if (rows.length) fresh.set(label, rows);
    } catch { /* mirror down, keep going */ }
  }),
);

const stateProxies = process.env.GP_STATE_DIR
  ? join(process.env.GP_STATE_DIR, "state", "proxies")
  : new URL("../state/proxies/", import.meta.url);
const seedDir = new URL("../seed/proxies/", import.meta.url);
const dirs = [stateProxies, seedDir].filter((dir) => existsSync(dir));
const local = [];
for (const dir of dirs) {
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".txt") || name === "live.txt") continue;
    const file = typeof dir === "string" ? join(dir, name) : new URL(name, dir);
    local.push(...parse(readFileSync(file, "utf8")));
  }
}

const liveFile = typeof stateProxies === "string"
  ? join(stateProxies, "live.txt")
  : new URL("live.txt", stateProxies);
const cached = [];
try {
  for (const line of readFileSync(liveFile, "utf8").split("\n")) {
    const m = line.trim().match(proxyPattern);
    if (m) cached.push(`${m[1]}:${m[2]}`);
  }
} catch { /* first run */ }

const shuffle = (rows) => {
  for (let i = rows.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [rows[j], rows[i]] = [rows[i], rows[j]];
  }
  return rows;
};

const sourceOf = new Map();
const seen = new Set();
const ordered = [];
const add = (rows, label, keepOrder = false) => {
  for (const proxy of keepOrder ? rows : shuffle(rows)) {
    if (seen.has(proxy)) continue;
    seen.add(proxy);
    sourceOf.set(proxy, label);
    ordered.push(proxy);
  }
};
add(cached, "cached", true);
for (const [label] of SOURCES) {
  // GeoNode is already sorted by last-checked; keep that quality order.
  if (fresh.has(label)) add(fresh.get(label), label, label === "geonode");
}
add(local, "local");
const batch = ordered.slice(0, max);

const startedAt = Date.now();
const results = [];
let cursor = 0;
let hits = 0;
async function worker() {
  while (cursor < batch.length && hits < need) {
    const proxy = batch[cursor];
    cursor += 1;
    const began = Date.now();
    try {
      const { stdout } = await run("curl.exe", [
        "-sS", "--connect-timeout", "3", "--max-time", String(maxTime),
        "--proxy", `http://${proxy}`,
        "-A", UA, "-H", "accept: application/json",
        "-w", "\n%{http_code}", target,
      ], { timeout: (maxTime + 3) * 1000, maxBuffer: 1_000_000 });
      const idx = stdout.lastIndexOf("\n");
      const body = idx >= 0 ? stdout.slice(0, idx) : stdout;
      const code = idx >= 0 ? stdout.slice(idx + 1).trim() : "";
      const ok = code === "200" && body.includes("daily_pool");
      if (ok) hits += 1;
      results.push({ proxy, source: sourceOf.get(proxy), code, ms: Date.now() - began, ok });
    } catch (error) {
      const raw = String(error?.stderr || error?.message || "ERR").trim().split("\n").pop() || "ERR";
      results.push({ proxy, source: sourceOf.get(proxy), code: "ERR", ms: Date.now() - began, ok: false, note: raw.slice(0, 80) });
    }
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, batch.length) }, worker));
const ok = results.filter((r) => r.ok).sort((a, b) => a.ms - b.ms);
const codes = {};
for (const r of results) codes[r.code] = (codes[r.code] ?? 0) + 1;
const sources = {};
for (const [label, rows] of fresh) sources[label] = rows.length;
sources.local = local.length;
sources.cached = cached.length;
console.log(JSON.stringify({
  tested: results.length,
  ok: ok.length,
  need,
  ms: Date.now() - startedAt,
  sources,
  codes,
  hits: ok.slice(0, 25),
  sample: results.filter((row) => !row.ok).slice(0, 6),
}, null, 2));
