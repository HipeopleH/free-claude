// Append-only account store. One JSON line per account in state/accounts.jsonl so
// a crashed run never loses a registered account. Resume reads the file back and
// skips emails already present, which makes `run --count N` idempotent per job.

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const lockCell = new Int32Array(new SharedArrayBuffer(4));

function withFileLock(file, fn) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + 4000;
  let fd = null;
  for (;;) {
    try {
      fd = openSync(lock, "wx");
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const stat = statSync(lock);
        if (Date.now() - stat.mtimeMs > 15000) {
          unlinkSync(lock);
          continue;
        }
      } catch {
        /* lock disappeared between checks */
      }
      if (Date.now() >= deadline) throw error;
      Atomics.wait(lockCell, 0, 0, 40);
    }
  }
  try {
    return fn();
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
    try { unlinkSync(lock); } catch { /* already removed */ }
  }
}

export class AccountStore {
  #path;

  constructor(root) {
    this.#path = resolve(root, "state", "accounts.jsonl");
    mkdirSync(dirname(this.#path), { recursive: true });
  }

  get path() {
    return this.#path;
  }

  append(record) {
    const normalised = { ...record, savedAt: new Date().toISOString() };
    withFileLock(this.#path, () => {
      appendFileSync(this.#path, `${JSON.stringify(normalised)}\n`);
    });
    return normalised;
  }

  all() {
    if (!existsSync(this.#path)) return [];
    return readFileSync(this.#path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter(Boolean);
  }

  // Append-only, so an update is another line. Readers take the last line per
  // email; the full history stays on disk for diffing.
  upsert(record) {
    return this.append(record);
  }

  latest() {
    const map = new Map();
    for (const row of this.all()) {
      if (!row.email) continue;
      map.set(row.email.toLowerCase(), row);
    }
    return [...map.values()];
  }

  has(email) {
    const needle = email.toLowerCase();
    return this.all().some((row) => row.email?.toLowerCase() === needle);
  }

  byEmail(email) {
    const needle = email.toLowerCase();
    let found = null;
    for (const row of this.all()) {
      if (row.email?.toLowerCase() === needle) found = row;
    }
    return found;
  }

  find(predicate) {
    return this.all().find(predicate) ?? null;
  }

  exportJson(file) {
    writeFileSync(file, JSON.stringify(this.latest(), null, 2));
    return file;
  }

  exportCsv(file) {
    const rows = this.latest();
    const columns = ["email", "password", "name", "userId", "registeredAt", "emailVerifiedAt", "loginVerified", "status"];
    const escape = (v) => {
      const s = v == null ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [columns.join(","), ...rows.map((row) => columns.map((c) => escape(row[c])).join(","))];
    writeFileSync(file, `${lines.join("\n")}\n`);
    return file;
  }
}
