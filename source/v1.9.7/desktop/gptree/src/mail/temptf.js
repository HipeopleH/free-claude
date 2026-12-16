// temp.tf provider. Addresses are plus aliases on real providers (outlook.com,
// hotmail.com, gmail.com) rented from temp.tf's own account pool, so they pass
// disposable-domain filters and their inbox is readable over temp.tf's JSON API.
//   GET  /api/account?providers=...  -> { email }
//   POST /api/check { email, wait }  -> { data: [ ...messages ], totalReceived }
// Messages already carry body + bodyContentType, so open() re-reads the inbox.

import { request, sleep } from "../lib/http.js";

const BASE = "https://temp.tf/api";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const HEADERS = {
  "user-agent": USER_AGENT,
  accept: "application/json",
  origin: "https://temp.tf",
  referer: "https://temp.tf/",
};

async function generateAddress() {
  const url = `${BASE}/account?providers=outlook,hotmail,gmail&dot=1&plus=1`;
  // temp.tf intermittently drops the TLS connection (UND_ERR_CONNECT_TIMEOUT),
  // which used to abort the whole signup before a mailbox existed. Retry the
  // address call a few times; the rest of the flow can still fail cleanly.
  let lastError = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const res = await request(url, { headers: HEADERS, proxy: null, retries: 0 });
      if (res.status === 200 && res.json?.email) {
        return String(res.json.email).trim().toLowerCase();
      }
      lastError = new Error(`temp.tf address HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    if (attempt < 4) await sleep(1000 * attempt);
  }
  throw lastError instanceof Error ? lastError : new Error("temp.tf address failed");
}

async function check(address) {
  const res = await request(`${BASE}/check`, {
    method: "POST",
    headers: { ...HEADERS, "content-type": "application/json" },
    body: { email: address, wait: false },
    retries: 1,
    proxy: null,
  });
  if (res.status !== 200) throw new Error(`temp.tf check HTTP ${res.status}`);
  const body = res.json;
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.data)) return body.data;
  return [];
}

const isHtml = (m) => String(m.bodyContentType ?? "").toLowerCase() === "html";

function shape(m) {
  return {
    id: m.id,
    from: m.from ?? "",
    subject: m.subject ?? "",
    html: isHtml(m) ? m.body ?? "" : "",
    text: isHtml(m) ? "" : m.body ?? "",
  };
}

export class TempTfMailbox {
  #address;

  constructor(address) {
    this.#address = address;
  }

  get address() {
    return this.#address;
  }

  async list() {
    const messages = await check(this.#address);
    return messages.map((m) => ({ id: m.id, from: m.from, subject: m.subject, date: m.date }));
  }

  async open(id) {
    const messages = await check(this.#address);
    const found = messages.find((m) => String(m.id) === String(id));
    if (!found) throw new Error(`temp.tf: message ${id} not found`);
    return shape(found);
  }

  async waitFor(predicate, { timeoutMs = 180_000, intervalMs = 3_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    const seen = new Set();
    while (Date.now() < deadline) {
      let messages = [];
      try { messages = await check(this.#address); } catch { messages = []; }
      for (const m of messages) {
        const summary = { id: m.id, from: m.from, subject: m.subject, date: m.date };
        if (seen.has(summary.id) || !predicate(summary)) continue;
        seen.add(summary.id);
        return shape(m);
      }
      await sleep(intervalMs);
    }
    return null;
  }
}

export async function create({ address } = {}) {
  const resolved = address ?? (await generateAddress());
  return new TempTfMailbox(String(resolved).trim().toLowerCase());
}
