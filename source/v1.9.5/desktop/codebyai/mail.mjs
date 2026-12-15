/**
 * Throwaway mailboxes for the signup flow.
 *
 * mail.tm and mail.gw share an API shape and are the default pair. Guerrilla
 * Mail is the fallback when both are unreachable. No keys, no SDKs, no
 * dependencies beyond global fetch.
 */

import { setTimeout as sleep } from "node:timers/promises";
import { randomBytes } from "node:crypto";

const MAILTM = "https://api.mail.tm";
const MAILGW = "https://api.mail.gw";
const GUERRILLA = "http://api.guerrillamail.com/ajax.php";

const PROVIDERS = {
  mailtm: { base: MAILTM, kind: "newmail" },
  mailgw: { base: MAILGW, kind: "newmail" },
  guerrilla: { base: GUERRILLA, kind: "guerrilla" },
};

function hex(bytes) {
  return randomBytes(bytes).toString("hex");
}

function stripHtml(html) {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/\s+/g, " ")
    .trim();
}

/** Prefer a code that sits next to the word code; fall back to any 6 digits. */
export function extractCode(text) {
  const clean = stripHtml(text);
  const anchored = clean.match(/(?:code|verification|verify|sign[- ]?in)[^0-9]{0,48}(\d{4,8})/i);
  if (anchored) return anchored[1];
  const six = clean.match(/\b(\d{6})\b/);
  if (six) return six[1];
  const odd = clean.match(/\b(\d{5}|\d{7}|\d{8})\b/);
  return odd ? odd[1] : null;
}

class NewMailbox {
  constructor({ base, address, password, token }) {
    this.provider = base === MAILGW ? "mailgw" : "mailtm";
    this.base = base;
    this.address = address;
    this.password = password;
    this.token = token;
    this.seen = new Set();
  }

  async #request(path, init = {}) {
    const headers = { ...(init.headers || {}) };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const res = await fetch(`${this.base}${path}`, { ...init, headers });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`${this.provider} ${path} -> HTTP ${res.status} ${body.slice(0, 160)}`);
    }
    return res;
  }

  async waitForCode({ timeoutMs = 180000, intervalMs = 3000, subjectHint = /code|verif/i } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastError = "";

    while (Date.now() < deadline) {
      try {
        const list = await (await this.#request("/messages?page=1")).json();
        const rows = Array.isArray(list?.["hydra:member"]) ? list["hydra:member"] : [];
        // Newest first; stop at the first unseen row that yields a code.
        for (const row of rows) {
          if (this.seen.has(row.id)) continue;
          const detail = await (await this.#request(`/messages/${row.id}`)).json();
          this.seen.add(row.id);
          const subject = String(detail.subject || row.subject || "");
          const text = [subject, detail.intro, detail.text, ...(Array.isArray(detail.html) ? detail.html : [])].join("\n");
          const code = extractCode(text);
          if (code && (subjectHint.test(subject) || code.length >= 5)) return { code, subject, from: detail.from };
        }
      } catch (err) {
        lastError = err.message;
      }
      await sleep(intervalMs);
    }

    throw new Error(`no verification code arrived in ${Math.round(timeoutMs / 1000)}s${lastError ? ` (${lastError})` : ""}`);
  }
}

class GuerrillaMailbox {
  constructor({ address, sidToken }) {
    this.provider = "guerrilla";
    this.address = address;
    this.sidToken = sidToken;
    this.seen = new Set();
  }

  async #call(params) {
    const url = `${GUERRILLA}?${new URLSearchParams({ sid_token: this.sidToken, ...params })}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`guerrilla -> HTTP ${res.status}`);
    return res.json();
  }

  async waitForCode({ timeoutMs = 180000, intervalMs = 4000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const list = await this.#call({ f: "check_email", seq: "0" });
        for (const row of list?.list || []) {
          const id = String(row.mail_id);
          if (this.seen.has(id)) continue;
          const detail = await this.#call({ f: "fetch_email", email_id: id });
          this.seen.add(id);
          const text = [detail.mail_subject, detail.mail_body].join("\n");
          const code = extractCode(text);
          if (code) {
            return { code, subject: detail.mail_subject, from: detail.mail_from };
          }
        }
      } catch {
        /* provider hiccup: retry until the deadline */
      }
      await sleep(intervalMs);
    }
    throw new Error(`no verification code arrived in ${Math.round(timeoutMs / 1000)}s`);
  }
}

async function createNewMail(base) {
  const domainsRes = await fetch(`${base}/domains`);
  if (!domainsRes.ok) throw new Error(`domains -> HTTP ${domainsRes.status}`);
  const domains = await domainsRes.json();
  const rows = Array.isArray(domains?.["hydra:member"]) ? domains["hydra:member"] : [];
  const domain = rows.find((row) => row.isActive !== false)?.domain;
  if (!domain) throw new Error("no active domain returned");

  const address = `${hex(10)}@${domain}`;
  const password = hex(12);

  const created = await fetch(`${base}/accounts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address, password }),
  });
  if (!created.ok) {
    const body = await created.text().catch(() => "");
    throw new Error(`account create -> HTTP ${created.status} ${body.slice(0, 160)}`);
  }

  const tokenRes = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address, password }),
  });
  if (!tokenRes.ok) throw new Error(`token -> HTTP ${tokenRes.status}`);
  const token = (await tokenRes.json()).token;
  if (!token) throw new Error("token missing from response");

  return new NewMailbox({ base, address, password, token });
}

async function createGuerrilla() {
  const res = await fetch(`${GUERRILLA}?f=get_email_address&lang=en&site=guerrillamail.com`);
  if (!res.ok) throw new Error(`guerrilla -> HTTP ${res.status}`);
  const row = await res.json();
  if (!row.email_addr || !row.sid_token) throw new Error("guerrilla returned no address");
  return new GuerrillaMailbox({ address: row.email_addr, sidToken: row.sid_token });
}

/**
 * Create a mailbox from the preferred provider, falling through on failure.
 * CBAI_MAIL pins one provider (mailtm | mailgw | guerrilla); otherwise the
 * list is mail.tm, mail.gw, Guerrilla.
 */
export async function createMailbox({ provider = process.env.CBAI_MAIL, log = () => {} } = {}) {
  const order = provider
    ? [provider]
    : ["mailtm", "mailgw", "guerrilla"];

  const errors = [];
  for (const name of order) {
    const spec = PROVIDERS[name];
    if (!spec) {
      errors.push(`${name}: unknown provider`);
      continue;
    }
    // mail.tm throttles bursts with 401/429 on /token; one short retry is
    // usually enough and is much faster than falling through to Guerrilla.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const box = spec.kind === "guerrilla" ? await createGuerrilla() : await createNewMail(spec.base);
        log(`mailbox ${box.address} via ${box.provider}`);
        return box;
      } catch (err) {
        const transient = /HTTP (401|429|502|503)/.test(err.message);
        if (attempt === 1 && transient) {
          log(`mailbox ${name} failed: ${err.message}; retrying`);
          await sleep(4000);
          continue;
        }
        errors.push(`${name}: ${err.message}`);
        log(`mailbox ${name} failed: ${err.message}`);
        break;
      }
    }
  }

  throw new Error(`no mailbox provider worked (${errors.join("; ")})`);
}
