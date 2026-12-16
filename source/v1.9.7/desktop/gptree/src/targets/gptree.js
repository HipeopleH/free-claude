// Target adapter: gp-tree.com (Laravel + Sanctum SPA behind Cloudflare).
// Contract used by the runner:
//   preflight()                       -> { open, slots, waitlistCount }
//   register(profile, token)          -> { ok, status, token, user, message }
//   login(email, password)            -> { ok, token, user, message }
//   findVerificationLink(mail)        -> url | null
//   visitVerification(url)            -> { status }
//
// Live-confirmed 2026-12-12: POST /api/auth/register takes JSON, captcha field
// `cf_turnstile_response`, honeypot `website` (must be empty), and returns the
// Sanctum token on success (no email gate before first login).

import { request, CookieJar } from "../lib/http.js";

export const NAME = "gptree";
export const ORIGIN = "https://gp-tree.com";
export const REGISTER_URL = `${ORIGIN}/register`;
export const TURNSTILE_SITEKEY = "0x4AAAAAAD0xhfVDgxnJcbfL";

export const BASE_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36",
  accept: "application/json, text/plain, */*",
  "accept-language": "en-US,en;q=0.9",
  origin: ORIGIN,
  referer: REGISTER_URL,
  "x-requested-with": "XMLHttpRequest",
};

export class GPTreeTarget {
  #jar = new CookieJar();

  async preflight() {
    const res = await request(`${ORIGIN}/api/invites/status`, { headers: BASE_HEADERS, jar: this.#jar });
    const daily = res.json?.daily_pool ?? null;
    return {
      open: res.status === 200 && !res.json?.invite_only,
      slots: daily?.available_slots ?? null,
      waitlistCount: res.json?.waitlist_count ?? null,
    };
  }

  async register({ name, email, password, turnstileToken }, extra = {}) {
    const res = await request(`${ORIGIN}/api/auth/register`, {
      method: "POST",
      headers: { ...BASE_HEADERS, "content-type": "application/json" },
      body: {
        name,
        email,
        password,
        password_confirmation: password,
        website: "",
        interest_feature: null,
        interest_other: null,
        cf_turnstile_response: turnstileToken,
        ...extra,
      },
      jar: this.#jar,
      retries: 0,
    });
    const body = res.json ?? {};
    return {
      ok: res.status === 200 || res.status === 201,
      status: res.status,
      token: body.token ?? null,
      user: body.user ?? null,
      waitlisted: Boolean(body.waitlisted),
      message: body.message ?? (res.text ? res.text.slice(0, 200) : null),
      errors: body.errors ?? null,
    };
  }

  async login(email, password) {
    const res = await request(`${ORIGIN}/api/auth/login`, {
      method: "POST",
      headers: { ...BASE_HEADERS, "content-type": "application/json" },
      body: { email, password },
      jar: this.#jar,
      retries: 0,
    });
    const body = res.json ?? {};
    return { ok: res.status === 200, status: res.status, token: body.token ?? null, user: body.user ?? null, message: body.message ?? null };
  }

  async me(token) {
    const res = await request(`${ORIGIN}/api/auth/me`, {
      headers: { ...BASE_HEADERS, authorization: `Bearer ${token}` },
      jar: this.#jar,
    });
    return res.status === 200 && res.json ? { ok: true, user: res.json.user ?? res.json } : { ok: false, status: res.status };
  }

  findVerificationLink(mail) {
    const html = String(mail.html ?? "");
    const text = `${html} ${mail.text ?? ""}`.replace(/&amp;/g, "&");
    const onHost = (value) => {
      try {
        const host = new URL(value).host;
        return host === "gp-tree.com" || host.endsWith(".gp-tree.com");
      } catch {
        return false;
      }
    };
    // Transactional mail wraps CTAs in mt-link.gp-tree.com tracking URLs, so the
    // anchor label is the reliable signal that a link verifies the address.
    const anchors = [...html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)]
      .map((m) => ({ href: m[1].replace(/&amp;/g, "&"), label: m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() }))
      .filter((a) => onHost(a.href));
    const cta = anchors.find((a) => /verify|confirm|activate/i.test(a.label));
    if (cta) return cta.href;
    const links = [...text.matchAll(/https:\/\/[^\s"'<>)\]]+/g)].map((m) => m[0].replace(/[.,;]+$/, "")).filter(onHost);
    return links.find((url) => /verif|confirm/i.test(url)) ?? null;
  }

  async visitVerification(url) {
    const host = new URL(url).host;
    if (host !== "gp-tree.com" && !host.endsWith(".gp-tree.com")) {
      throw new Error(`off-host verification link refused: ${url}`);
    }
    const res = await request(url, { headers: { ...BASE_HEADERS, accept: "text/html" }, jar: this.#jar });
    return { status: res.status };
  }
}
