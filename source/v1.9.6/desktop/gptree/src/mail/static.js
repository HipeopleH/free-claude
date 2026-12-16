// Static-address provider: no inbox, just an address you can already read
// elsewhere (browser tab, your own mailbox). Verification is skipped by design;
// use it with --no-verify when the mail is read by hand.
//
// config.mail.address  -> the full address to register with

export class StaticAddress {
  #address;

  constructor(address) {
    this.#address = address;
  }

  get address() {
    return this.#address;
  }

  async list() {
    return [];
  }

  async open(id) {
    throw new Error(`static address has no inbox (open ${id})`);
  }

  async waitFor() {
    return null;
  }
}

export function create({ address, localPart, domain } = {}) {
  const resolved = address ?? (localPart && domain ? `${localPart}@${domain}` : null);
  if (!resolved || !resolved.includes("@")) {
    throw new Error("static provider needs mail.address (user@domain)");
  }
  return new StaticAddress(resolved.toLowerCase());
}
