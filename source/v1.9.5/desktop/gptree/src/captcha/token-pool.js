// Manual token pool: state/tokens.txt, one Turnstile token per line. Pop order is
// file order; consumed lines are removed by rewrite. Single-use, ~5 min TTL, so
// with concurrency > 1 each worker needs its own line.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export class TokenPool {
  #path;

  constructor(root) {
    this.#path = resolve(root, "state", "tokens.txt");
    mkdirSync(dirname(this.#path), { recursive: true });
  }

  get path() {
    return this.#path;
  }

  count() {
    if (!existsSync(this.#path)) return 0;
    return readFileSync(this.#path, "utf8").split("\n").filter((line) => line.trim()).length;
  }

  take() {
    if (!existsSync(this.#path)) return null;
    const lines = readFileSync(this.#path, "utf8").split("\n");
    const index = lines.findIndex((line) => line.trim());
    if (index < 0) return null;
    const [token] = lines.splice(index, 1);
    writeFileSync(this.#path, `${lines.join("\n").replace(/\n+$/, "")}\n`);
    return { token: token.trim(), source: "token-file" };
  }

  add(tokens) {
    const existing = existsSync(this.#path) ? readFileSync(this.#path, "utf8") : "";
    const merged = [existing.trim(), ...tokens.map((t) => t.trim())].filter(Boolean).join("\n");
    writeFileSync(this.#path, `${merged}\n`);
    return tokens.length;
  }
}
