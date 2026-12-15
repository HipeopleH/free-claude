// 2captcha Turnstile solver. Cheap, keyed, no browser. Polling per their docs:
// in.php returns a request id, res.php returns CAPCHA_NOT_READY until solved.
//
// Tokens live ~300s and are single-use, so mint immediately before register.

import { sleep } from "../lib/http.js";

const IN_URL = "https://2captcha.com/in.php";
const RES_URL = "https://2captcha.com/res.php";

async function form(url, fields) {
  const body = new URLSearchParams(fields).toString();
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { status: 0, request: text.slice(0, 180) }; }
}

export async function solveTurnstile2Captcha({ apiKey, sitekey, pageUrl, action, timeoutMs = 180_000 }) {
  if (!apiKey) throw new Error("2captcha: apiKey missing");
  if (!sitekey || !pageUrl) throw new Error("2captcha: sitekey and pageUrl required");

  const submit = await form(IN_URL, {
    key: apiKey,
    method: "turnstile",
    sitekey,
    pageurl: pageUrl,
    json: 1,
    ...(action ? { action } : {}),
  });
  if (submit.status !== 1) throw new Error(`2captcha submit: ${submit.request}`);

  const deadline = Date.now() + timeoutMs;
  let interval = 5_000;
  while (Date.now() < deadline) {
    await sleep(interval);
    const poll = await form(RES_URL, { key: apiKey, action: "get", id: submit.request, json: 1 });
    if (poll.status === 1 && typeof poll.request === "string") {
      return { token: poll.request, source: "2captcha" };
    }
    if (poll.request !== "CAPCHA_NOT_READY") {
      throw new Error(`2captcha poll: ${poll.request}`);
    }
    interval = Math.min(interval + 1000, 10_000);
  }
  throw new Error(`2captcha: timed out after ${timeoutMs}ms`);
}
