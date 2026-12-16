// Identity generation. Passwords satisfy gp-tree's validator (8+, upper, lower,
// digit) by construction, not by rejection sampling.

const NAMES = [
  ["Avery", "Quill"], ["Marin", "Vos"], ["Rowan", "Feldt"], ["Ivy", "Sarn"],
  ["Tobias", "Renner"], ["Nadia", "Corso"], ["Emil", "Hartwick"], ["Saoirse", "Bloom"],
  ["Kian", "Marchetti"], ["Wren", "Okafor"], ["Luca", "Ferreiro"], ["Priya", "Anand"],
];

const PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const MAIL_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export function randomInt(max) {
  return crypto.getRandomValues(new Uint32Array(1))[0] % max;
}

export function randomString(length, alphabet) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

export function randomName() {
  const [first, last] = NAMES[randomInt(NAMES.length)];
  return `${first} ${last}`;
}

export function randomPassword(length = 18) {
  const chars = [...randomString(length, PASSWORD_ALPHABET)];
  // Pin classes at fixed positions, then shuffle so they aren't positional.
  chars[0] = "ABCDEFGHJKLMNPQRSTUVWXYZ"[randomInt(24)];
  chars[1] = "abcdefghijkmnopqrstuvwxyz"[randomInt(24)];
  chars[2] = "23456789"[randomInt(8)];
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

export function randomMailbox(prefix = "signup") {
  return `${prefix}${randomString(10, MAIL_ALPHABET)}`;
}
