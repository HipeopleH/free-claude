/**
 * Free public proxy scanner for the CodeByAI signup.
 *
 * Same idea as the GPTree lane: pull the public HTTP lists and probe them
 * against the site with curl. The winners carry the two per-address calls
 * (registration and key creation); the signup browser itself stays on this PC's
 * connection so Cloudflare clears reliably.
 *
 * Free exits are disposable, so an exit that already produced a key is tested
 * first on the next run.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const PROXY_TARGET = "https://www.codebyai.net/api/model-prices";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

// Quality order: refreshed lists first, then the big mirrors. A mirror being
// down costs one request and never blocks the others.
const SOURCES = [
  "https://proxylist.geonode.com/api/proxy-list?limit=500&page=1&sort_by=lastChecked&sort_type=desc&protocols=http%2Chttps",
  "https://www.proxy-list.download/api/v1/get?type=https",
  "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/https/data.txt",
  "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text",
  "https://proxyspace.pro/http.txt",
  "https://www.proxy-list.download/api/v1/get?type=http",
  "https://api.openproxylist.xyz/http.txt",
  "https://openproxylist.xyz/https.txt",
  "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt",
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
];

const PROXY_PATTERN = /\b(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})\b/;

/**
 * Turn a proxy string into a curl-ready URL. Bare "host:port" means HTTP;
 * anything with a scheme (http, https, socks5, socks5h) and optional
 * "user:pass@" credentials is passed through untouched.
 */
export function proxyCurlUrl(proxy) {
  const value = String(proxy || "").trim();
  if (!value) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  return `http://${value}`;
}

export function parseProxies(text) {
  const rows = [];
  const seen = new Set();
  for (const token of String(text ?? "").split(/\s+/)) {
    const match = token.match(PROXY_PATTERN);
    if (!match) continue;
    const proxy = `${match[1]}:${match[2]}`;
    if (seen.has(proxy)) continue;
    seen.add(proxy);
    rows.push(proxy);
  }
  return rows;
}

export function cachedProxies(home) {
  const file = join(home, "proxies.txt");
  try {
    return parseProxies(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}

/** Move a working exit to the front of the cache; keep the last 60. */
export function rememberProxy(home, proxy) {
  if (!proxy) return;
  const rows = [proxy, ...cachedProxies(home).filter((row) => row !== proxy)].slice(0, 60);
  try {
    mkdirSync(dirname(join(home, "proxies.txt")), { recursive: true });
    writeFileSync(join(home, "proxies.txt"), `${rows.join("\n")}\n`, "utf8");
  } catch {
    /* a read-only data dir must not fail a signup */
  }
}

function probe(proxy, timeoutMs) {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(
      "curl.exe",
      [
        "-sS",
        "--connect-timeout",
        String(Math.max(3, Math.min(timeoutMs, 8))),
        "--max-time",
        String(timeoutMs),
        "--proxy",
        proxyCurlUrl(proxy),
        "-o",
        "NUL",
        "-w",
        "%{http_code}",
        PROXY_TARGET,
      ],
      { windowsHide: true, timeout: (timeoutMs + 3) * 1000 },
      (error, stdout) => {
        const code = String(stdout || "").trim();
        resolve({
          proxy,
          ok: !error && code === "200",
          code: code || (error ? "ERR" : "000"),
          ms: Date.now() - started,
        });
      },
    );
  });
}

async function fetchList(url) {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(10000),
      headers: { "user-agent": UA, accept: "text/plain,*/*" },
    });
    if (!res.ok) return [];
    const text = await res.text();
    // geonode answers JSON; every other source is one proxy per line.
    if (text.trimStart().startsWith("{")) {
      try {
        const rows = JSON.parse(text)?.data ?? [];
        return rows
          .filter((row) => (Array.isArray(row.protocols) ? row.protocols.some((p) => /https?/.test(p)) : true))
          .map((row) => `${row.ip}:${row.port}`);
      } catch {
        return [];
      }
    }
    return parseProxies(text);
  } catch {
    return [];
  }
}

/**
 * Find `need` live exits. Cached winners are probed first, then fresh lists are
 * shuffled so a scan does not always hit the same dead block of IPs.
 */
export async function scanProxies({
  home,
  need = 6,
  timeoutMs = 6,
  concurrency = 64,
  max = 900,
  log = () => {},
} = {}) {
  const live = [];
  const tried = new Set();

  const cached = cachedProxies(home);
  if (cached.length) {
    log(`testing ${cached.length} cached exit(s) first`);
    for (const row of await Promise.all(cached.slice(0, need).map((proxy) => probe(proxy, timeoutMs)))) {
      tried.add(row.proxy);
      if (row.ok) live.push(row.proxy);
    }
  }

  if (live.length >= need) {
    log(`${live.length} live exit(s) from the cache`);
    return live.slice(0, need);
  }

  log("pulling public proxy lists\u2026");
  const lists = await Promise.all(SOURCES.map((url) => fetchList(url)));
  const merged = [];
  const seen = new Set(cached);
  // Interleave the lists so the first candidates do not all come from one
  // mirror that happens to update at the same hour.
  const longest = Math.max(0, ...lists.map((rows) => rows.length));
  for (let index = 0; index < longest; index += 1) {
    for (const rows of lists) {
      const proxy = rows[index];
      if (!proxy || seen.has(proxy)) continue;
      seen.add(proxy);
      merged.push(proxy);
    }
  }

  // Shuffle the tail; keep the list length bounded so a scan stays under a
  // couple of minutes even when every mirror is healthy.
  for (let index = merged.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [merged[index], merged[swap]] = [merged[swap], merged[index]];
  }
  const candidates = merged.slice(0, Math.max(need, max)).filter((proxy) => !tried.has(proxy));
  log(`${candidates.length} candidate(s); probing ${Math.min(concurrency, candidates.length)} at a time`);

  let next = 0;
  let finished = 0;
  async function worker() {
    for (;;) {
      if (live.length >= need) return;
      const index = next;
      next += 1;
      if (index >= candidates.length) return;
      const row = await probe(candidates[index], timeoutMs);
      finished += 1;
      if (row.ok) {
        live.push(row.proxy);
        log(`live exit ${row.proxy} (${row.ms} ms) [${live.length}/${need}]`);
      } else if (finished % 100 === 0) {
        log(`${finished} probed, ${live.length} live`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker()));
  log(`scan done: ${finished} probed, ${live.length} live`);
  return live.slice(0, need);
}
