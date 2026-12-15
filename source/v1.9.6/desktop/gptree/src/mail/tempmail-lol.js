// tempmail.lol provider. Free tier requires an API key (Nov 2025 onward), sent as
// `Authorization: Bearer tempmail.YYYYMMDD.<secret>`. One inbox per create().
// Rate: ~1 request/second sustained; polling interval defaults above that.

import { request, sleep } from "../lib/http.js";

const BASE = "https://api.tempmail.lol/v2";

export class TempMailLol {
  #token;
  #address;

  constructor(address, token) {
    this.#address = address;
    this.#token = token;
  }

  get address() {
    return this.#address;
  }

  async list(limit = 20) {
    const res = await request(`${BASE}/inbox?token=${encodeURIComponent(this.#token)}`, {
      headers: { authorization: `Bearer ${this.#token}`, accept: "application/json" },
    });
    if (res.status === 401) throw new Error("tempmail.lol: API key rejected");
    if (res.status !== 200 || !res.json) throw new Error(`tempmail.lol list HTTP ${res.status}`);
    return (res.json.emails ?? []).slice(0, limit).map((mail, index) => ({
      id: mail.id ?? `${index}:${mail.date ?? ""}`,
      from: mail.from ?? "",
      subject: mail.subject ?? "",
      date: mail.date ?? "",
    }));
  }

  async open(id) {
    const res = await request(`${BASE}/inbox?token=${encodeURIComponent(this.#token)}`, {
      headers: { authorization: `Bearer ${this.#token}`, accept: "application/json" },
    });
    if (res.status !== 200 || !res.json) throw new Error(`tempmail.lol open HTTP ${res.status}`);
    const mail = (res.json.emails ?? []).find((m, index) => (m.id ?? `${index}`) === String(id));
    if (!mail) throw new Error(`tempmail.lol: mail ${id} vanished between list and open`);
    return {
      id,
      from: mail.from ?? "",
      subject: mail.subject ?? "",
      html: mail.html ?? "",
      text: mail.body ?? "",
    };
  }

  async waitFor(predicate, { timeoutMs = 180_000, intervalMs = 4_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let interval = intervalMs;
    const seen = new Set();
    while (Date.now() < deadline) {
      let summaries = [];
      try { summaries = await this.list(30); } catch { summaries = []; }
      for (const summary of summaries) {
        if (seen.has(summary.id) || !predicate(summary)) continue;
        seen.add(summary.id);
        return this.open(summary.id);
      }
      await sleep(interval);
      interval = Math.min(interval + 1000, 10_000);
    }
    return null;
  }
}

export async function create({ domain, localPart = "signup", apiKey } = {}) {
  if (!apiKey) throw new Error("tempmail.lol: apiKey missing (config.mail.apiKey)");
  const res = await request(`${BASE}/inbox/create`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", accept: "application/json" },
    body: { domain: domain ?? "", prefix: localPart },
  });
  if (res.status === 401) throw new Error("tempmail.lol: API key rejected");
  if (res.status !== 200 || !res.json?.address) {
    throw new Error(`tempmail.lol create HTTP ${res.status}: ${res.text.slice(0, 160)}`);
  }
  return new TempMailLol(res.json.address, res.json.token ?? apiKey);
}
