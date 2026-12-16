// Bounded HTTP layer over global fetch (Node >= 20.11: getSetCookie()).
// Hard timeout, body ceiling, retry on 429/5xx honouring Retry-After.
// json is null unless the body parses; callers treat that as a failed read.
//
// Set GP_PROXY=http://host:port (or pass --proxy to the CLI) to route every
// request through a proxy. Turnstile tokens are bound to the solving network,
// so the browser harvester must use the same --proxy value.

import { ProxyAgent } from "undici";

const DEFAULT_TIMEOUT_MS = 15_000;
// Free proxies can take 30s+ to carry one request. A short abort just throws
// away an exit that would have worked.
const PROXY_TIMEOUT_MS = 75_000;
const MAX_BODY_BYTES = 2_000_000;
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const agents = new Map();

function dispatcherFor(proxy, url) {
  if (!proxy) return undefined;
  const host = new URL(url).hostname;
  if (host === "127.0.0.1" || host === "localhost" || host === "::1") return undefined;
  let agent = agents.get(proxy);
  if (!agent) {
    agent = new ProxyAgent({ uri: proxy, connect: { timeout: 20_000 } });
    agents.set(proxy, agent);
  }
  return agent;
}

export class CookieJar {
  #jar = new Map();

  absorb(response, url) {
    const host = new URL(url).host;
    const store = this.#jar.get(host) ?? new Map();
    for (const raw of response.headers.getSetCookie?.() ?? []) {
      const pair = raw.split(";", 1)[0];
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      store.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    if (store.size > 0) this.#jar.set(host, store);
  }

  header(url) {
    const store = this.#jar.get(new URL(url).host);
    return store?.size ? [...store].map(([k, v]) => `${k}=${v}`).join("; ") : null;
  }

  inspect(url) {
    return Object.fromEntries(this.#jar.get(new URL(url).host) ?? []);
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readCapped(response) {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw new Error(`response too large: ${declared} bytes`);
  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength > MAX_BODY_BYTES) throw new Error(`response body ${buffer.byteLength} bytes exceeds cap`);
  return new TextDecoder().decode(buffer);
}

export async function request(url, options = {}) {
  const {
    method = "GET",
    headers = {},
    body,
    jar,
    timeoutMs,
    retries = 1,
    expectJson = true,
    proxy = process.env.GP_PROXY,
  } = options;

  const limit = timeoutMs ?? (proxy ? PROXY_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);

  const send = async (attempt) => {
    const merged = { ...headers };
    const cookie = jar?.header(url);
    if (cookie) merged.cookie = cookie;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limit);
    try {
      const response = await fetch(url, {
        method,
        headers: merged,
        body: typeof body === "string" ? body : body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        redirect: "follow",
        dispatcher: dispatcherFor(proxy, url),
      });
      jar?.absorb(response, url);
      const text = await readCapped(response);
      let json = null;
      if (expectJson && text) {
        try { json = JSON.parse(text); } catch { json = null; }
      }
      if (RETRY_STATUS.has(response.status) && attempt < retries) {
        const retryAfter = Number(response.headers.get("retry-after") ?? "0");
        await sleep(retryAfter > 0 ? retryAfter * 1000 : 1500 * (attempt + 1));
        return send(attempt + 1);
      }
      return { status: response.status, headers: response.headers, text, json };
    } finally {
      clearTimeout(timer);
    }
  };

  return send(0);
}
