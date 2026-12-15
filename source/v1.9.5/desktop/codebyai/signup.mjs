/**
 * CodeByAI signup flow.
 *
 * One headful Edge, driven over CDP. Everything that touches the site runs
 * inside the page: cookies, Cloudflare clearance and both Turnstile tokens are
 * the browser's, not ours. The only outside calls are the mailbox, and - on the
 * free route - the register and claim POSTs, which leave through scanned exits
 * because the site caps both per address.
 *
 * Flow: /signup -> Turnstile #1 -> POST /api/auth/register -> poll temp mail
 * -> POST /api/auth/verify-code -> next-auth password sign-in ->
 * /dashboard/api-keys -> fill the key description -> Turnstile #2 (onboarding)
 * -> press "Create key & claim $0.50" (its request is forwarded through a free
 * exit when the route provides one) -> key.
 */

import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { Cdp } from "./cdp.mjs";
import { launchEdge, getPageTarget } from "./edge.mjs";
import { createMailbox } from "./mail.mjs";
import { solveTurnstile, openBrowser } from "./turnstile.mjs";
import { proxyCurlUrl } from "./proxies.mjs";

const SITE = (process.env.CBAI_SITE || "https://www.codebyai.net").replace(/\/$/, "");
const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0";

const random = (bytes) => randomBytes(bytes).toString("hex");

function makeUsername() {
  return `u${random(5)}`;
}

function makePassword() {
  // Comfortably inside any "upper + lower + digit + symbol, 10+" rule.
  return `Zx9!${random(9)}`;
}

function logger(log) {
  const started = Date.now();
  return (line) => log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${line}`);
}

async function navigate(cdp, url, { timeoutMs = 45000 } = {}) {
  // Page.navigate resolves at commit; a slow free proxy can sit well past the
  // default command timeout before the first byte arrives.
  await cdp.send("Page.navigate", { url }, { timeoutMs });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await cdp
      .evaluate(`({ ready: document.readyState, url: location.href })`)
      .catch(() => null);
    if (state?.ready === "complete" && state.url && !state.url.startsWith("about:")) return state;
    await sleep(300);
  }
  throw new Error(`navigation to ${url} did not finish`);
}

/**
 * Clear a Turnstile challenge. The widget is a cross-site iframe, so the click
 * has to be dispatched in that frame's own renderer; `solveTurnstile` handles
 * that and the retry-on-unavailable loop.
 */
async function waitForTurnstile(cdp, browser, { timeoutMs = 60000, log, reloadOnMiss = true } = {}) {
  return solveTurnstile(cdp, browser, { timeoutMs, log, reloadOnMiss });
}

async function postJson(cdp, path, body, { timeoutMs = 30000 } = {}) {
  return cdp.evaluate(
    `(async () => {
      const res = await fetch(${JSON.stringify(path)}, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(${JSON.stringify(body)}),
        credentials: "same-origin",
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: res.status, json, text: text.slice(0, 600) };
    })()`,
    { timeoutMs },
  );
}

/**
 * Send one JSON POST through an HTTP proxy (or directly when the proxy is
 * empty) instead of the browser. The signup page and the Turnstile token stay
 * direct (Cloudflare clears reliably there); only the calls that rate-limit an
 * address leave through the free exit.
 */
function postJsonViaProxy(
  proxy,
  path,
  body,
  { timeoutMs = 60000, cookie = "", referer = "/signup", rawBody = null, contentType = "application/json" } = {},
) {
  const args = [
    "-sS",
    ...(proxy ? ["-x", proxyCurlUrl(proxy)] : []),
    "--connect-timeout",
    "12",
    "--max-time",
    String(Math.max(15, Math.round(timeoutMs / 1000))),
    "-H",
    `content-type: ${contentType}`,
    "-H",
    `origin: ${SITE}`,
    "-H",
    `referer: ${SITE}${referer}`,
    "-H",
    `user-agent: ${DESKTOP_UA}`,
    ...(cookie ? ["-H", `cookie: ${cookie}`] : []),
    "--data-binary",
    rawBody ?? JSON.stringify(body),
    "-w",
    "\n%{http_code}",
    `${SITE}${path}`,
  ];
  return new Promise((resolve) => {
    execFile("curl.exe", args, { windowsHide: true, timeout: timeoutMs + 5000 }, (error, stdout, stderr) => {
      if (error && !stdout) {
        const detail = String(stderr || error.message || "").trim() || `curl exit ${error.code ?? "error"}`;
        resolve({ status: 0, json: null, text: detail.slice(0, 400) });
        return;
      }
      const text = String(stdout || "");
      const split = text.lastIndexOf("\n");
      const code = split >= 0 ? text.slice(split + 1).trim() : "";
      const raw = split >= 0 ? text.slice(0, split) : text;
      let json = null;
      try { json = JSON.parse(raw); } catch {}
      resolve({ status: Number(code) || 0, json, text: raw.slice(0, 600) });
    });
  });
}

async function login(cdp, username, password, log, email = "") {
  const result = await cdp.evaluate(`(async () => {
    const csrf = await (await fetch("/api/auth/csrf", { cache: "no-store" })).json();
    const form = new URLSearchParams({
      username: ${JSON.stringify(username)},
      password: ${JSON.stringify(password)},
      csrfToken: csrf.csrfToken,
      callbackUrl: location.origin + "/dashboard/api-keys",
    });
    const res = await fetch("/api/auth/callback/password", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-auth-return-redirect": "1",
      },
      body: form,
      redirect: "manual",
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    let session = null;
    try {
      session = await (await fetch("/api/auth/session", { cache: "no-store" })).json();
    } catch {}
    return { status: res.status, json, session, text: text.slice(0, 400) };
  })()`);

  const user = result?.session?.user;
  if (!user) {
    const detail = result?.json?.code || result?.json?.error || result?.text || `HTTP ${result?.status}`;
    throw new Error(`LOGIN: no session after password sign-in (${detail})`);
  }

  const identity = String(user.email || user.name || "").toLowerCase();
  const expected = [email, username].map((v) => String(v || "").toLowerCase()).filter(Boolean);
  if (expected.length && identity && !expected.some((v) => identity === v || identity.includes(v))) {
    // A stale profile session would otherwise bind the key to somebody else's
    // account and the run would look successful.
    throw new Error(`LOGIN: session is ${identity}, expected ${email || username}`);
  }

  log(`signed in as ${user.name || user.email || username}`);
  if (identity && !identity.includes(String(email).toLowerCase())) {
    log(`note: session name ${identity} differs from signup email`);
  }
  return user;
}

function findApiKey(value, depth = 0) {
  if (depth > 6 || value == null) return null;
  if (typeof value === "string") {
    const hit = value.match(/\bsk-[A-Za-z0-9][A-Za-z0-9._~+/=-]{8,}/);
    return hit ? hit[0] : null;
  }
  if (Array.isArray(value)) {
    for (const row of value) {
      const hit = findApiKey(row, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value === "object") {
    for (const key of Object.keys(value)) {
      const hit = findApiKey(value[key], depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Make sure the "Create New API Key" dialog is open. The dashboard may show a
 * promo dialog first and does not always auto-open the key dialog, so dismiss
 * any overlay and then press the create button.
 */
async function openKeyDialog(cdp, log) {
  const result = await cdp
    .evaluate(`(async () => {
      const text = (el) => (el.innerText || el.textContent || '').trim();
      const dialog = () => document.querySelector('[role="dialog"]');
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

      // Dismiss a promo overlay ("Got it" / "Close"), but never a dialog that
      // already contains the Turnstile widget.
      const overlay = dialog();
      if (overlay && !overlay.querySelector('input[name="cf-turnstile-response"]')) {
        const dismiss = [...overlay.querySelectorAll('button')].find((b) => /^(got it|close|dismiss|no thanks)$/i.test(text(b)));
        if (dismiss) dismiss.click();
      }
      if (!dialog()) {
        const dismiss = [...document.querySelectorAll('button')].find((b) => /^(got it|close)$/i.test(text(b)));
        if (dismiss) dismiss.click();
      }
      await sleep(600);

      let widget = document.querySelector('input[name="cf-turnstile-response"]');
      if (!widget) {
        const create = [...document.querySelectorAll('button')].find((b) =>
          /create a key|create api key|claim \\$0\\.50/i.test(text(b)),
        );
        if (create) create.click();
        await sleep(1500);
        widget = document.querySelector('input[name="cf-turnstile-response"]');
      }

      return {
        dialog: Boolean(dialog()),
        widget: Boolean(widget),
        headings: [...document.querySelectorAll('[role="dialog"] h2, [role="dialog"] h3')].map(text).slice(0, 4),
      };
    })()`)
    .catch(() => null);
  log(`key dialog: ${JSON.stringify(result)}`);
  return result;
}

/**
 * The session cookie lives in the browser, but the key-creation call can leave
 * through the free exit. NextAuth cookies are HttpOnly, so page JavaScript
 * cannot read them; CDP can.
 */
async function siteCookieHeader(cdp) {
  const payload = await cdp.send("Network.getAllCookies", {}, { timeoutMs: 8000 }).catch(() => null);
  const rows = Array.isArray(payload?.cookies) ? payload.cookies : [];
  return rows
    .filter((row) => /(^|\.)codebyai\.net$/i.test(String(row.domain || "")))
    .map((row) => `${row.name}=${row.value}`)
    .join("; ");
}

function headerOf(headers, name) {
  if (!headers) return "";
  const wanted = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return String(value);
  }
  return "";
}

/**
 * The site's claim dialog wants a description typed in before its own button
 * becomes meaningful. Fill the text input the way a person would (native setter
 * plus input/change events, because React tracks the value) and leave the
 * Turnstile widget alone.
 */
async function fillKeyDialog(cdp, log) {
  const view = await cdp
    .evaluate(`(() => {
      const dialog = document.querySelector('[role="dialog"]');
      if (!dialog) return null;
      const input = [...dialog.querySelectorAll('input')].find((el) => {
        const type = String(el.type || 'text').toLowerCase();
        return type === 'text' || type === '' || type === 'search';
      });
      if (!input) return null;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(input, 'main');
      else input.value = 'main';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return { name: input.name || '', placeholder: input.placeholder || '', value: input.value };
    })()`)
    .catch(() => null);

  if (view) log(`key description filled: ${view.value}${view.placeholder ? ` (${view.placeholder})` : ""}`);
  else log("key description input not found; leaving the dialog as it is");
  return view;
}

/**
 * Press the site's own "Create key & claim $0.50" button and take over the
 * request it sends: the body (including the Turnstile token) is forwarded
 * through the free exits, then the response is handed back to the page so its
 * dialog finishes exactly as if the call had gone direct. This is both the flow
 * a person sees and the only way the $0.50 is credited when this PC's address is
 * already capped.
 */
async function claimKeyViaDialog(cdp, log, { exits = [], cookie = "", timeoutMs = 40000 } = {}) {
  let paused = null;
  let wake = () => {};
  const firstPause = new Promise((resolve) => {
    wake = resolve;
  });

  const off = cdp.on("Fetch.requestPaused", (params) => {
    const request = params.request || {};
    const url = String(request.url || "");
    const method = String(request.method || "").toUpperCase();
    if (method !== "POST" || !/\/api\/user\/api-keys/i.test(url)) {
      cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
      return;
    }
    if (paused) {
      cdp.send("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {});
      return;
    }
    paused = { requestId: params.requestId, request };
    wake();
  });

  try {
    await cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: "*api/user/api-keys*", requestStage: "Request" }],
    });
  } catch (err) {
    off();
    return { attempted: false, reason: `request interception unavailable (${err.message})` };
  }

  const clicked = await cdp
    .evaluate(`(async () => {
      const dialog = document.querySelector('[role="dialog"]');
      if (!dialog) return { ok: false, why: 'no dialog' };
      const button = [...dialog.querySelectorAll('button')].find((b) => /claim/i.test(b.innerText || ''));
      if (!button) return { ok: false, why: 'no claim button' };
      for (let i = 0; i < 20 && button.disabled; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (button.disabled) return { ok: false, why: 'claim button stayed disabled' };
      button.scrollIntoView({ block: 'center' });
      button.click();
      return { ok: true, text: (button.innerText || '').trim() };
    })()`)
    .catch((err) => ({ ok: false, why: String(err?.message || err) }));

  if (!clicked?.ok) {
    await cdp.send("Fetch.disable").catch(() => {});
    off();
    return { attempted: false, reason: clicked?.why || "claim button not found" };
  }
  log(`clicked "${clicked.text || "claim"}", waiting for its request`);

  let timer = null;
  const seen = await Promise.race([
    firstPause.then(() => true),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);

  if (!seen || !paused) {
    await cdp.send("Fetch.disable").catch(() => {});
    off();
    return { attempted: false, reason: "the claim click sent no create request" };
  }

  const { requestId, request } = paused;
  let target = "/api/user/api-keys";
  try {
    const parsed = new URL(String(request.url));
    target = parsed.pathname + parsed.search;
  } catch {
    /* keep the default */
  }
  const rawBody = String(request.postData || "");
  const requestCookie = headerOf(request.headers, "cookie") || cookie;
  const contentType = headerOf(request.headers, "content-type") || "application/json";

  let result = { status: 0, json: null, text: "no exit answered" };
  let used = null;
  const startedAt = Date.now();
  for (const exit of exits) {
    if (Date.now() - startedAt > 150000) {
      log("claim exit budget spent; not trying more exits");
      break;
    }
    used = exit;
    log(`claim via ${exit}`);
    result = await postJsonViaProxy(exit, target, null, {
      rawBody: rawBody || "{}",
      contentType,
      cookie: requestCookie,
      referer: "/dashboard/api-keys",
      timeoutMs: 40000,
    });
    if (result.status.toString().startsWith("2")) break;
    const code = result?.json?.code || "";
    if (code === "REWARD_RATE_LIMITED" || code === "REWARD_UNAVAILABLE") {
      log(`exit ${exit} already claimed the $0.50`);
      continue;
    }
    // A rejected Turnstile token will be rejected on every other exit too.
    if (code === "REWARD_VERIFICATION_REQUIRED") break;
  }

  await cdp
    .send("Fetch.fulfillRequest", {
      requestId,
      responseCode: result.status || 502,
      responseHeaders: [{ name: "content-type", value: String(contentType).split(";")[0] || "application/json" }],
      body: Buffer.from(String(result.text ?? "")).toString("base64"),
    })
    .catch(() => {});
  await cdp.send("Fetch.disable").catch(() => {});
  off();

  return { attempted: true, result, exit: used };
}

async function createApiKey(cdp, browser, log, { keyProxy = "", keyProxies = [] } = {}) {
  await navigate(cdp, `${SITE}/dashboard/api-keys`);
  // The page mount fetches the reward state and, for a first key, opens the
  // dialog and renders Turnstile. Give that a moment before reading it.
  await sleep(3000);

  const info = await cdp
    .evaluate(`fetch("/api/user/api-keys", { cache: "no-store" }).then((r) => r.json()).catch(() => null)`)
    .catch(() => null);

  if (Array.isArray(info?.apiKeys) && info.apiKeys.length) {
    log(`account already has ${info.apiKeys.length} key(s)`);
  }

  const reward = info?.onboardingReward;
  const onboarding = Boolean(reward?.eligible && reward?.available);
  await openKeyDialog(cdp, log);
  // Put a name in the dialog before the claim, as a person would. The site's
  // button reads it on submit.
  await fillKeyDialog(cdp, log);

  const dashboard = await cdp
    .evaluate(`(() => ({
      url: location.href,
      buttons: [...document.querySelectorAll('button')].map((b) => (b.innerText || '').trim()).filter(Boolean).slice(0, 25),
      dialogs: [...document.querySelectorAll('[role="dialog"]')].map((d) => (d.innerText || '').replace(/\\s+/g, ' ').slice(0, 160)),
      hasWidget: !!document.querySelector('input[name="cf-turnstile-response"]'),
      text: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 300),
    }))()`)
    .catch(() => null);
  log(`dashboard: ${JSON.stringify(dashboard)}`);

  let token = null;
  if (onboarding) {
    log("onboarding reward available: waiting for Turnstile #2");
    // No reload-on-miss here: reloading the dashboard would close the dialog
    // that hosts the widget. If the widget never mounts, re-open the page so
    // the mount hook runs again.
    try {
      token = await waitForTurnstile(cdp, browser, { timeoutMs: 45000, log, reloadOnMiss: false });
    } catch {
      log("Turnstile #2 did not mount; reopening the dashboard");
      await navigate(cdp, `${SITE}/dashboard/api-keys`);
      await sleep(3500);
      await openKeyDialog(cdp, log);
      token = await waitForTurnstile(cdp, browser, { timeoutMs: 45000, log, reloadOnMiss: false });
    }
  }

  const base = {
    name: "main",
    quota: null,
    monthlyQuota: null,
    quotaUnit: "usd",
    expiredAt: null,
  };
  const withToken = (body) => (token ? { ...body, turnstileToken: token } : body);

  // The reward cap (and the register cap) is per address. Send the create call
  // through the free exits too, carrying the browser's HttpOnly session
  // cookie. A direct create after a proxied register still lands on the
  // already-capped direct address, so the whole batch is tried.
  const paths = [...new Set([keyProxy, ...keyProxies].filter(Boolean))];
  const cookie = paths.length ? await siteCookieHeader(cdp) : "";
  if (paths.length) log(`${paths.length} key-creation exit(s) queued (${cookie.length} cookie chars)`);

  const path = onboarding ? "/api/user/api-keys/onboarding" : "/api/user/api-keys";
  const send = (exit, target, payload) =>
    exit
      ? postJsonViaProxy(exit, target, payload, { cookie, referer: "/dashboard/api-keys" })
      : postJson(cdp, target, payload);

  const readKey = async (payload) => {
    let apiKey = findApiKey(payload);
    if (!apiKey) {
      // Some deployments return only the record; list once more in case the
      // secret is echoed there.
      const after = await cdp
        .evaluate(`fetch("/api/user/api-keys", { cache: "no-store" }).then((r) => r.json()).catch(() => null)`)
        .catch(() => null);
      apiKey = findApiKey(after);
    }
    return apiKey;
  };

  let capped = 0;
  let lastDetail = "no exit answered";
  let tokenSpent = false;

  // Preferred path: the site's own dialog does the claim, and the request it
  // fires is forwarded through a free exit. The page then renders the key scan
  // exactly as it would for a person. Only the direct batch below remains as a
  // fallback for when the button does not produce a request.
  if (paths.length) {
    const claimed = await claimKeyViaDialog(cdp, log, { exits: paths, cookie });
    if (claimed.attempted) {
      const { result, exit } = claimed;
      const code = result?.json?.code || "";
      if (result.status.toString().startsWith("2")) {
        const apiKey = await readKey(result.json);
        log(apiKey ? `API key created via ${exit}` : "key record created, secret not returned");
        return { apiKey, rewardLimited: false, keyProxy: exit || null };
      }
      if (result.status) tokenSpent = true;
      if (result.status) {
        capped += 1;
        if (code === "REWARD_RATE_LIMITED" || code === "REWARD_UNAVAILABLE") {
          log("the claim was rejected as already rewarded; the key has no balance");
        } else {
          lastDetail = result?.json?.error || code || result?.text || `HTTP ${result.status}`;
          log(`claim via ${exit} failed (${String(lastDetail).slice(0, 160)}); minting a plain key`);
        }
      } else {
        lastDetail = "no exit answered the claim";
        log("the claim could not reach any exit; retrying with the direct create call");
      }
    } else {
      log(`dialog claim not used (${claimed.reason}); posting the create call directly`);
    }
  }

  if (!tokenSpent && !capped) {
    for (const exit of paths.length ? paths : [""]) {
      const label = exit || "direct";
      let result = await send(exit, path, withToken(base));
      let code = result?.json?.code || "";
      if (code === "INVALID_QUOTA" || code === "INVALID_MONTHLY_QUOTA") {
        // A null cap means "unset"; the endpoint wants a number.
        result = await send(exit, path, withToken({ ...base, quota: 1000, monthlyQuota: 1000 }));
        code = result?.json?.code || "";
      }
      if (code === "REWARD_VERIFICATION_REQUIRED" && !token) {
        log("reward verification required: waiting for Turnstile #2");
        token = await waitForTurnstile(cdp, browser, { timeoutMs: 45000, log, reloadOnMiss: false });
        result = await send(exit, path, withToken(base));
        code = result?.json?.code || "";
      }

      if (result.status.toString().startsWith("2")) {
        const apiKey = await readKey(result.json);
        log(apiKey ? `API key created via ${label}` : "key record created, secret not returned");
        return { apiKey, rewardLimited: false, keyProxy: exit || null };
      }

      if (code === "REWARD_RATE_LIMITED" || code === "REWARD_UNAVAILABLE") {
        capped += 1;
        log(`exit ${label} already claimed the $0.50 reward; trying the next exit`);
        continue;
      }

      lastDetail = result?.json?.error || code || result?.text || `HTTP ${result.status}`;
      log(`key create via ${label} failed: ${String(lastDetail).slice(0, 160)}`);
    }
  }

  if (capped) {
    // Every exit was capped. Mint one plain key so the account is at least
    // complete, but report the missing balance so the caller can retry with a
    // fresh exit instead of handing the user a dead key.
    log("all exits already claimed the $0.50; minting a plain key (no balance)");
    const exit = paths.length ? paths[paths.length - 1] : "";
    let result = await send(exit, "/api/user/api-keys", base);
    if (!result.status.toString().startsWith("2")) {
      const code = result?.json?.code || "";
      if (code === "INVALID_QUOTA" || code === "INVALID_MONTHLY_QUOTA") {
        result = await send(exit, "/api/user/api-keys", { ...base, quota: 1000, monthlyQuota: 1000 });
      }
    }
    if (result.status.toString().startsWith("2")) {
      let apiKey = findApiKey(result.json);
      if (!apiKey) {
        const after = await cdp
          .evaluate(`fetch("/api/user/api-keys", { cache: "no-store" }).then((r) => r.json()).catch(() => null)`)
          .catch(() => null);
        apiKey = findApiKey(after);
      }
      log(apiKey ? "API key created (no balance)" : "key record created, secret not returned");
      return { apiKey, rewardLimited: true, keyProxy: exit || null };
    }
  }

  throw new Error(`APIKEY: create failed (${lastDetail})`);
}

/**
 * Run one full signup. Returns the account row; throws with a short code on
 * any hard stop. The caller owns the JSONL write.
 */
/**
 * Which Edge window modes to try, in order. Headless leaves no window on the
 * user's desktop; if Cloudflare refuses the headless renderer the signup page
 * is reopened in an off-screen headful window (invisible too, but fully
 * painting). `CBAI_EDGE_MODE=visible|offscreen|headless` pins one instead.
 */
function edgeModeLadder() {
  const wanted = String(process.env.CBAI_EDGE_MODE || "headless").trim().toLowerCase();
  if (wanted === "visible" || wanted === "headful") return ["visible"];
  if (wanted === "offscreen") return ["offscreen"];
  return ["headless", "offscreen"];
}

/**
 * Launch Edge in one mode, open the signup page and clear the first Turnstile.
 * On any failure the browser is closed so the next mode starts clean.
 */
async function openSignupPage({ profileDir, proxy, mode, log, timeoutMs }) {
  const edge = await launchEdge({ profileDir, proxy, mode });
  let cdp = null;
  let browser = null;
  try {
    const target = await getPageTarget(edge.url);
    cdp = await Cdp.open(target.webSocketDebuggerUrl);
    browser = await openBrowser(edge.url);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Network.clearBrowserCookies").catch(() => {});

    await navigate(cdp, `${SITE}/signup`);

    // Through an exit the page can take a minute to paint and to mount the
    // Turnstile iframe; GPTree's pipeline allows the same 5 minutes. Reloading
    // on a miss is wrong there - the first paint would be thrown away.
    const token = await waitForTurnstile(cdp, browser, {
      timeoutMs,
      log,
      reloadOnMiss: !proxy,
    });
    return { edge, cdp, browser, token };
  } catch (err) {
    cdp?.close();
    browser?.close();
    await edge.close().catch(() => {});
    throw err;
  }
}

export async function signupAccount({ profileDir, provider, log: rawLog = () => {}, keepOpen = false, stopAtKey = false, proxy = "", registerProxy = "", keyProxies = [] } = {}) {
  const log = logger(rawLog);
  const started = Date.now();
  const emailBox = await createMailbox({ provider, log });
  const username = makeUsername();
  const password = makePassword();

  log(`registering ${username} <${emailBox.address}>`);
  if (proxy) log(`browser exit: ${proxy}`);
  if (registerProxy) log(`registration exit: ${registerProxy} (browser direct)`);

  // A signup should not put a window in the user's face. stopAtKey/keepOpen
  // means the caller wants to watch or hand the browser over, so that stays
  // visible.
  const modes = keepOpen || stopAtKey ? ["visible"] : edgeModeLadder();
  let edge = null;
  let cdp = null;
  let browser = null;
  let token = "";
  let openError = null;

  try {
    for (const mode of modes) {
      try {
        log(`opening the signup page (${mode === "offscreen" ? "off-screen window" : mode})`);
        const opened = await openSignupPage({
          profileDir,
          proxy,
          mode,
          log,
          timeoutMs: proxy ? 240000 : 60000,
        });
        edge = opened.edge;
        cdp = opened.cdp;
        browser = opened.browser;
        token = opened.token;
        break;
      } catch (err) {
        openError = err;
        log(`${mode} failed: ${String(err?.message || err).slice(0, 160)}`);
        if (mode !== modes[modes.length - 1]) log("retrying with another browser window mode");
      }
    }
    if (!edge) throw openError ?? new Error("the signup page never opened");
    log("Turnstile #1 cleared");

    const registerPayload = {
      username,
      email: emailBox.address,
      password,
      locale: "en",
      turnstileToken: token,
    };
    const register = registerProxy
      ? await postJsonViaProxy(registerProxy, "/api/auth/register", registerPayload)
      : await postJson(cdp, "/api/auth/register", registerPayload);

    if (!register.status.toString().startsWith("2")) {
      const code = register?.json?.code || register?.json?.error || register?.text || `HTTP ${register.status}`;
      throw new Error(`REGISTER: ${code}`);
    }

    log("register accepted, waiting for the code email");
    const mail = await emailBox.waitForCode({ timeoutMs: 180000 });
    log(`code ${mail.code} from ${mail.subject || "email"}`);

    const verify = await postJson(cdp, "/api/auth/verify-code", { code: mail.code, email: emailBox.address });
    if (!verify.status.toString().startsWith("2")) {
      const detail = verify?.json?.error || verify?.json?.code || verify?.text || `HTTP ${verify.status}`;
      throw new Error(`VERIFY: ${detail}`);
    }
    log("email verified");

    await login(cdp, username, password, log, emailBox.address);

    if (stopAtKey) {
      // Demo/inspection mode: get to the key dialog and hand the browser over
      // without creating anything, so the widget can be watched or clicked by
      // hand. The caller must pass keepOpen.
      await navigate(cdp, `${SITE}/dashboard/api-keys`);
      await sleep(3000);
      await openKeyDialog(cdp, log);
      const view = await cdp
        .evaluate(`(() => {
          const d = document.querySelector('[role="dialog"]');
          return {
            url: location.href,
            dialog: Boolean(d),
            heading: d ? (d.querySelector('h2, h3')?.innerText || '').trim() : null,
            widget: Boolean(document.querySelector('input[name="cf-turnstile-response"]')),
            buttons: d ? [...d.querySelectorAll('button')].map((b) => (b.innerText || '').trim()).filter(Boolean) : [],
          };
        })()`)
        .catch(() => null);
      log(`paused at the key dialog: ${JSON.stringify(view)}`);
      log(`account: ${emailBox.address} / ${password}`);

      return {
        status: "paused",
        email: emailBox.address,
        password,
        username,
        apiKey: null,
        error: null,
        elapsed: ((Date.now() - started) / 1000).toFixed(1),
        ts: new Date().toISOString(),
        mailbox: emailBox.address,
        provider: emailBox.provider,
        proxy: proxy || null,
        registerProxy: registerProxy || null,
        view,
      };
    }

    const { apiKey, rewardLimited, keyProxy } = await createApiKey(cdp, browser, log, {
      keyProxy: registerProxy,
      keyProxies,
    });

    return {
      status: "ok",
      email: emailBox.address,
      password,
      username,
      apiKey: apiKey || null,
      rewardLimited: Boolean(rewardLimited),
      error: null,
      elapsed: ((Date.now() - started) / 1000).toFixed(1),
      ts: new Date().toISOString(),
      mailbox: emailBox.address,
      provider: emailBox.provider,
      proxy: proxy || null,
      registerProxy: registerProxy || null,
      keyProxy: keyProxy || null,
    };
  } finally {
    cdp?.close();
    browser?.close();
    if (!keepOpen && edge) await edge.close();
  }
}

