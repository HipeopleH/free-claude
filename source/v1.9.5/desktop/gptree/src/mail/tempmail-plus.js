// tempmail.plus provider. No key: any local part on a hosted domain is a live
// inbox addressed by ?email=. Domain list current 2026-12.

import { request, sleep } from "../lib/http.js";

const BASE = "https://tempmail.plus/api";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36";

export const TEMPMAIL_PLUS_DOMAINS = ["rover.info", "mailto.plus", "fexpost.com", "fexbox.org", "fextemp.com"];

export class TempMailPlus {
  #address;

  constructor(address) {
    this.#address = address;
  }

  get address() {
    return this.#address;
  }

  async list(limit = 20) {
    const url = `${BASE}/mails?email=${encodeURIComponent(this.#address)}&limit=${limit}`;
    const res = await request(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" } });
    if (res.status !== 200 || !res.json) throw new Error(`tempmail.plus list HTTP ${res.status}`);
    return (res.json.mail_list ?? []).map((m) => ({
      id: m.mail_id,
      from: m.from_mail,
      subject: m.subject,
      date: m.time,
    }));
  }

  async open(id) {
    const url = `${BASE}/mails/${encodeURIComponent(id)}?email=${encodeURIComponent(this.#address)}`;
    const res = await request(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" } });
    if (res.status !== 200 || !res.json) throw new Error(`tempmail.plus open HTTP ${res.status}`);
    return { id, from: res.json.from_mail ?? "", subject: res.json.subject ?? "", html: res.json.html ?? "", text: res.json.text ?? "" };
  }

  async waitFor(predicate, { timeoutMs = 180_000, intervalMs = 3_000 } = {}) {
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
      interval = Math.min(interval + 1000, 8000);
    }
    return null;
  }
}

export function create({ domain = "rover.info", localPart = "signup" } = {}) {
  if (!TEMPMAIL_PLUS_DOMAINS.includes(domain)) {
    throw new Error(`tempmail-plus: unsupported domain "${domain}" (${TEMPMAIL_PLUS_DOMAINS.join(", ")})`);
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(localPart)) throw new Error("tempmail-plus: invalid local part");
  return new TempMailPlus(`${localPart}@${domain}`);
}
