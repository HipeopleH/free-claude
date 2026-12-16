// Disposable-domain gate. gp-tree rejects throwaway domains server-side after
// Turnstile passes ("Please sign up with a permanent, non-disposable email
// address"), which costs a token per discovery. This module caches the public
// community blocklist and checks candidates before a token is spent.
//
// List source: disposable-email-domains/disposable-email-domains (11k+ domains).
// Cached for 24h in state/disposable-domains.txt; a stale cache beats a dead API.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const LIST_URL =
  "https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains/main/disposable_email_blocklist.conf";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export class Blocklist {
  #path;
  #domains = null;

  constructor(root) {
    this.#path = resolve(root, "state", "disposable-domains.txt");
  }

  get path() {
    return this.#path;
  }

  async #load() {
    if (this.#domains) return this.#domains;
    mkdirSync(dirname(this.#path), { recursive: true });

    const fresh =
      existsSync(this.#path) && Date.now() - statSync(this.#path).mtimeMs < MAX_AGE_MS;
    if (!fresh) {
      const res = await fetch(LIST_URL, { headers: { accept: "text/plain" } });
      if (!res.ok) {
        if (!existsSync(this.#path)) throw new Error(`blocklist download HTTP ${res.status} and no cache`);
      } else {
        writeFileSync(this.#path, await res.text());
      }
    }

    const raw = readFileSync(this.#path, "utf8").toLowerCase();
    this.#domains = new Set(raw.split(/[\s,"[\]]+/).filter(Boolean));
    return this.#domains;
  }

  async isBlocked(domain) {
    const set = await this.#load();
    const clean = String(domain).trim().toLowerCase().replace(/\.$/, "");
    return set.has(clean);
  }

  async check(domains) {
    const set = await this.#load();
    return domains.map((domain) => {
      const clean = String(domain).trim().toLowerCase().replace(/\.$/, "");
      return { domain: clean, blocked: set.has(clean) };
    });
  }

  get size() {
    return this.#domains?.size ?? 0;
  }
}
