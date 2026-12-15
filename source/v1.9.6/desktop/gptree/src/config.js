// Config resolution: defaults <- config.json <- env. Validation happens once, at
// startup, so a bad config fails before any signup is attempted.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const DEFAULTS = {
  mail: { provider: "tempmail-plus", domain: "rover.info", prefix: "signup", apiKey: "" },
  captcha: { provider: "capsolver", apiKey: "", timeoutMs: 120_000 },
  run: { count: 1, concurrency: 1, paceMs: 4000, captchaRetries: 3 },
  verify: { enabled: true, timeoutMs: 180_000 },
};

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function deepMerge(base, patch) {
  if (!isObject(patch)) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    out[key] = isObject(value) && isObject(base[key]) ? deepMerge(base[key], value) : value;
  }
  return out;
}

export function loadConfig(root, file = "config.json") {
  const path = resolve(root, file);
  const fromFile = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const merged = deepMerge(DEFAULTS, fromFile);

  merged.mail.apiKey = merged.mail.apiKey || process.env.TEMPMAIL_LOL_KEY || "";
  merged.captcha.apiKey = merged.captcha.apiKey || process.env.CAPSOLVER_KEY || process.env.TWOCAPTCHA_KEY || "";

  validateConfig(merged);
  return { config: merged, configPath: existsSync(path) ? path : null };
}

export function validateConfig(config) {
  if (!Number.isInteger(config.run.count) || config.run.count < 1) throw new Error("run.count must be a positive integer");
  if (!Number.isInteger(config.run.concurrency) || config.run.concurrency < 1) throw new Error("run.concurrency must be >= 1");
  if (config.run.concurrency > 8) throw new Error("run.concurrency above 8 is rate-limit suicide on this target");
  if (!Number.isInteger(config.run.paceMs) || config.run.paceMs < 0) throw new Error("run.paceMs must be an integer >= 0");
  if (config.mail.provider === "tempmail-lol" && !config.mail.apiKey) {
    throw new Error("mail.apiKey missing for tempmail-lol (set TEMPMAIL_LOL_KEY)");
  }
  if (!config.captcha.apiKey && config.captcha.provider === "capsolver") {
    // Not fatal: a token file or TURNSTILE_TOKEN can supply tokens instead.
  }
  return true;
}

export function redactedConfig(config) {
  const clone = structuredClone(config);
  for (const section of ["mail", "captcha"]) {
    if (clone[section]?.apiKey) clone[section].apiKey = "***";
  }
  return clone;
}
