// Mailbox provider registry. A provider exposes create(opts) -> mailbox with
// { address, list, open, waitFor }. Adding a provider = one module + one entry.

import * as tempmailPlus from "./tempmail-plus.js";
import * as tempmailLol from "./tempmail-lol.js";
import * as staticMail from "./static.js";
import * as tempTf from "./temptf.js";
import { randomMailbox } from "../lib/random.js";

const PROVIDERS = {
  "tempmail-plus": { create: tempmailPlus.create, domains: tempmailPlus.TEMPMAIL_PLUS_DOMAINS, needsKey: false },
  "tempmail-lol": { create: tempmailLol.create, domains: null, needsKey: true },
  "temp-tf": { create: tempTf.create, domains: null, needsKey: false },
  static: { create: staticMail.create, domains: null, needsKey: false },
};

export function listProviders() {
  return Object.entries(PROVIDERS).map(([name, p]) => ({ name, needsKey: p.needsKey, domains: p.domains }));
}

export async function createMailbox(config) {
  const providerName = config.provider ?? "tempmail-plus";
  const provider = PROVIDERS[providerName];
  if (!provider) throw new Error(`unknown mail provider "${providerName}" (have: ${Object.keys(PROVIDERS).join(", ")})`);

  const localPart = config.localPart ?? randomMailbox(config.prefix ?? "signup");
  const mailbox = await provider.create({
    domain: config.domain,
    localPart,
    apiKey: config.apiKey,
    address: config.address,
  });
  return { mailbox, provider: providerName };
}

export function extractLinks(body, { domain } = {}) {
  const urls = new Set();
  const text = String(body ?? "").replace(/&amp;/g, "&").replace(/\s+/g, " ");
  for (const match of text.matchAll(/https:\/\/[^\s"'<>)\]]+/g)) {
    const url = match[0].replace(/[.,;]+$/, "");
    if (!domain) { urls.add(url); continue; }
    const host = new URL(url).host;
    if (host === domain || host.endsWith(`.${domain}`)) urls.add(url);
  }
  return [...urls];
}
