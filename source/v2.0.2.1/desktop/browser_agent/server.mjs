// freeclaude side browser.
//
// A local HTTP service that owns one headless Chromium page and exposes the
// small set of actions the chat tools need. The page is laid out at phone size
// and streamed to the chat panel over Server-Sent Events, so the user watches
// it in a tall iPhone-shaped canvas and never sees a separate window.
//
// Everything is loopback-only and, when the host supplies a token, every route
// except /health needs that token. The agent drives the browser; the page can
// never drive the host.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { URL } from "node:url";
import { launchBrowser, sleep } from "./cdp.mjs";

const PORT = Number(process.env.FREECLAUDE_BROWSER_PORT || 8793);
const HOST = "127.0.0.1";
const HOME =
  process.env.FREECLAUDE_BROWSER_HOME ||
  path.join(process.env.LOCALAPPDATA || process.env.HOME || ".", "freeclaude", "browser");
const SHOTS = process.env.FREECLAUDE_BROWSER_SHOTS || path.join(HOME, "screenshots");
const TOKEN = String(process.env.FREECLAUDE_BROWSER_TOKEN || "");
const START_URL = String(process.env.FREECLAUDE_BROWSER_START || "about:blank");

// The panel is a phone-shaped view, so the page is laid out as one. A 390x844
// CSS-pixel viewport at dpr 2 is an iPhone 12/13/14 in portrait.
const PHONE = { width: 390, height: 844, dpr: 2 };
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

const state = {
  browser: null,
  starting: null,
  frames: new Set(),
  pumping: false,
  viewport: { width: PHONE.width, height: PHONE.height, dpr: PHONE.dpr },
  url: "",
  title: "",
  lastFrameAt: 0,
  lastInfoAt: 0,
  lastError: "",
};

function broadcastState(info) {
  if (!state.frames.size || !info) return;
  const payload = `event: state\ndata: ${JSON.stringify({
    url: info.url || state.url,
    title: info.title || state.title,
    viewport: PHONE,
  })}\n\n`;
  for (const res of [...state.frames]) {
    try {
      res.write(payload);
    } catch {
      state.frames.delete(res);
    }
  }
}

const log = (message) => {
  try {
    process.stderr.write(`[browser ${new Date().toISOString().slice(11, 19)}] ${message}\n`);
  } catch {
    /* stderr gone */
  }
};

const clamp = (value, low, high) => Math.max(low, Math.min(high, Number(value) || 0));

function sendJson(res, code, body) {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "content-type, x-freeclaude-token",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(payload);
}

const fail = (res, code, error) => sendJson(res, code, { ok: false, error: String(error || "failed") });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_500_000) {
        reject(new Error("Request body is too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Request body is not JSON."));
      }
    });
    req.on("error", reject);
  });
}

function safeUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) throw new Error("No URL was given.");
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`That is not a full URL: ${value}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// pages can be opened.");
  }
  return parsed.href;
}

/* ------------------------------------------------------------------ launch */

async function ping() {
  if (!state.browser) return false;
  try {
    await state.browser.send("Runtime.evaluate", { expression: "1", returnByValue: true }, 1500);
    return true;
  } catch {
    return false;
  }
}

/* Frames are pushed by Chromium's screencast, which emits one after every
   paint. That keeps a still page idle (no polling) and, unlike repeated
   Page.captureScreenshot calls, leaves synthetic input working in headless. */
function deliverFrame(params) {
  if (!state.frames.size || !params?.data) return;
  const payload = `data: ${JSON.stringify({
    data: params.data,
    meta: {
      deviceWidth: PHONE.width,
      deviceHeight: PHONE.height,
      dpr: PHONE.dpr,
      timestamp: Date.now(),
    },
  })}\n\n`;
  for (const res of [...state.frames]) {
    try {
      res.write(payload);
    } catch {
      state.frames.delete(res);
    }
  }
  state.lastFrameAt = Date.now();
}

async function startStream(browser) {
  if (!browser || state.pumping) return;
  try {
    // A still page does not repaint when the screencast starts, so send one
    // current picture first and let the screencast take over from there.
    try {
      const { data } = await browser.send(
        "Page.captureScreenshot",
        { format: "jpeg", quality: 55 },
        8000,
      );
      deliverFrame({ data });
    } catch {
      /* the first screencast frame will cover it */
    }
    await browser.send(
      "Page.startScreencast",
      {
        format: "jpeg",
        quality: 55,
        maxWidth: PHONE.width,
        maxHeight: PHONE.height,
        everyNthFrame: 1,
      },
      8000,
    );
    state.pumping = true;
    log("screen stream started");
  } catch (error) {
    state.lastError = error.message;
    log(`could not start the screen stream: ${error.message}`);
  }
}

async function stopStream(browser) {
  state.pumping = false;
  if (!browser) return;
  try {
    await browser.send("Page.stopScreencast", {}, 4000);
  } catch {
    /* already gone */
  }
  log("screen stream stopped");
}

function stopStreaming() {
  state.pumping = false;
  for (const res of [...state.frames]) {
    try {
      res.end();
    } catch {
      /* gone */
    }
  }
  state.frames.clear();
}

async function ensureBrowser() {
  if (await ping()) return state.browser;
  if (state.starting) return state.starting;

  state.starting = (async () => {
    state.lastError = "";
    if (state.browser) {
      try {
        await state.browser.close({ graceful: false });
      } catch {
        /* gone */
      }
      state.browser = null;
    }
    fs.mkdirSync(HOME, { recursive: true });
    fs.mkdirSync(SHOTS, { recursive: true });
    log(`launching a browser with profile ${path.join(HOME, "profile")}`);
    const browser = await launchBrowser({
      profileDir: path.join(HOME, "profile"),
      startUrl: START_URL,
    });
    await browser.send("Page.enable", {}, 10000);
    await browser.send("Runtime.enable", {}, 10000);
    await browser.send("DOM.enable", {}, 10000);
    await applyMobile(browser);
    browser.cdp.on("Inspector.targetCrashed", () => {
      state.lastError = "The page crashed.";
      log("page crashed");
    });
    browser.cdp.on("Page.frameNavigated", (params) => {
      const frame = params?.frame;
      if (frame && !frame.parentId) {
        state.url = frame.url || state.url;
        state.title = frame.name || frame.documentURL || state.title;
      }
    });
    browser.cdp.on("Page.screencastFrame", (params) => {
      deliverFrame(params);
      browser
        .send("Page.screencastFrameAck", { sessionId: params.sessionId }, 4000)
        .catch(() => {});
      // A page can change its address without a tool call (SPA routing), so
      // refresh the bar while frames are flowing, but not on every frame.
      if (state.frames.size && Date.now() - state.lastInfoAt > 1500) {
        state.lastInfoAt = Date.now();
        pageInfo()
          .then((info) => broadcastState(info))
          .catch(() => {});
      }
    });
    state.browser = browser;
    state.url = START_URL;
    log(`browser up on port ${browser.port}`);
    return browser;
  })();

  try {
    return await state.starting;
  } catch (error) {
    state.lastError = error.message;
    log(`could not launch: ${error.message}`);
    throw error;
  } finally {
    state.starting = null;
  }
}

/** Lay the page out as a portrait phone, which is what the panel shows. */
async function applyMobile(browser) {
  await browser.send(
    "Emulation.setDeviceMetricsOverride",
    {
      width: PHONE.width,
      height: PHONE.height,
      deviceScaleFactor: PHONE.dpr,
      mobile: true,
      screenWidth: PHONE.width,
      screenHeight: PHONE.height,
      screenOrientation: { type: "portraitPrimary", angle: 0 },
    },
    8000,
  );
  await browser.send(
    "Emulation.setTouchEmulationEnabled",
    { enabled: true, maxTouchPoints: 5 },
    8000,
  );
  try {
    await browser.send(
      "Emulation.setUserAgentOverride",
      { userAgent: MOBILE_UA, acceptLanguage: "en-US,en;q=0.9", platform: "Android" },
      8000,
    );
  } catch {
    /* UA emulation is a nicety; the viewport is what the panel needs */
  }
  state.viewport = { width: PHONE.width, height: PHONE.height, dpr: PHONE.dpr };
}

/* ------------------------------------------------------------------ pages */

const INFO_JS = `(() => {
  const text = (value) => String(value || "").replace(/\\s+/g, " ").trim();
  const links = Array.from(document.querySelectorAll("a[href]"))
    .slice(0, 80)
    .map((a) => ({ text: text(a.innerText).slice(0, 120), href: a.href }));
  const fields = Array.from(document.querySelectorAll("input, textarea, select, button"))
    .slice(0, 80)
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      type: el.type || "",
      name: el.name || "",
      id: el.id || "",
      label: text(el.innerText || el.value || el.placeholder || el.getAttribute("aria-label") || "").slice(0, 100),
      checked: el.type === "checkbox" || el.type === "radio" ? Boolean(el.checked) : undefined
    }));
  return {
    url: location.href,
    title: document.title || "",
    text: (document.body ? document.body.innerText : "").slice(0, 30000),
    links,
    fields,
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      dpr: window.devicePixelRatio || 1
    },
    visibility: document.visibilityState,
    ready: document.readyState
  };
})()`;

async function evaluate(expression, timeout = 20000) {
  const browser = await ensureBrowser();
  const result = await browser.send(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true, userGesture: true },
    timeout,
  );
  if (result.exceptionDetails) {
    const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
    throw new Error(detail || "The page script failed.");
  }
  return result.result?.value;
}

async function pageInfo() {
  const info = await evaluate(INFO_JS, 20000);
  const before = `${state.url}|${state.title}`;
  state.url = info?.url || state.url;
  state.title = info?.title || state.title;
  if (info && before !== `${state.url}|${state.title}`) broadcastState(info);
  return info || {};
}

async function waitForLoad(timeoutMs = 15000) {
  const deadline = Date.now() + clamp(timeoutMs, 1000, 60000);
  let sawComplete = 0;
  while (Date.now() < deadline) {
    try {
      const ready = await evaluate("document.readyState", 4000);
      if (ready === "complete") {
        sawComplete += 1;
        if (sawComplete >= 2) {
          await sleep(250);
          return true;
        }
      } else {
        sawComplete = 0;
      }
    } catch {
      sawComplete = 0;
    }
    await sleep(250);
  }
  return false;
}

async function navigate(rawUrl) {
  const url = safeUrl(rawUrl);
  const browser = await ensureBrowser();
  const result = await browser.send("Page.navigate", { url }, 20000);
  if (result?.errorText) throw new Error(result.errorText);
  const loaded = await waitForLoad(20000);
  const info = await pageInfo();
  return { ...info, loaded, requestedUrl: url };
}

async function clickTarget(text, selector) {
  const expr = `(() => {
    const wanted = ${JSON.stringify(String(text || "").toLowerCase())};
    const selector = ${JSON.stringify(String(selector || ""))};
    let el = null;
    if (selector) { try { el = document.querySelector(selector); } catch (error) { return { found: false, error: "Bad selector: " + error.message }; } }
    if (!el && wanted) {
      const nodes = Array.from(document.querySelectorAll('a,button,[role="button"],input[type="submit"],input[type="button"],label,summary'));
      el = nodes.find((node) => {
        const label = (node.innerText || node.value || node.getAttribute("aria-label") || "").toLowerCase();
        return label.includes(wanted);
      }) || null;
    }
    if (!el) return { found: false };
    el.scrollIntoView({ block: "center", inline: "center" });
    const rect = el.getBoundingClientRect();
    return {
      found: true,
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      width: rect.width,
      height: rect.height,
      label: String(el.innerText || el.value || el.getAttribute("aria-label") || el.tagName).replace(/\\s+/g, " ").trim().slice(0, 140),
      tag: el.tagName.toLowerCase()
    };
  })()`;
  return evaluate(expr, 10000);
}

async function clickAt(x, y) {
  const browser = await ensureBrowser();
  const point = { x: Number(x) || 0, y: Number(y) || 0 };
  await browser.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point, button: "none" }, 6000);
  await browser.send(
    "Input.dispatchMouseEvent",
    { type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1 },
    6000,
  );
  await browser.send(
    "Input.dispatchMouseEvent",
    { type: "mouseReleased", ...point, button: "left", buttons: 0, clickCount: 1 },
    6000,
  );
}

const KEYS = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9, text: "" },
  Escape: { code: "Escape", keyCode: 27, text: "" },
  Backspace: { code: "Backspace", keyCode: 8, text: "" },
  Delete: { code: "Delete", keyCode: 46, text: "" },
  ArrowUp: { code: "ArrowUp", keyCode: 38, text: "" },
  ArrowDown: { code: "ArrowDown", keyCode: 40, text: "" },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37, text: "" },
  ArrowRight: { code: "ArrowRight", keyCode: 39, text: "" },
  PageUp: { code: "PageUp", keyCode: 33, text: "" },
  PageDown: { code: "PageDown", keyCode: 34, text: "" },
  Home: { code: "Home", keyCode: 36, text: "" },
  End: { code: "End", keyCode: 35, text: "" },
  Space: { code: "Space", keyCode: 32, text: " " },
};

async function pressKey(rawKey) {
  const key = String(rawKey || "").trim();
  if (!key) throw new Error("No key was given.");
  const browser = await ensureBrowser();
  if (key.length === 1 && !KEYS[key]) {
    await browser.send("Input.insertText", { text: key }, 6000);
    return;
  }
  const spec = KEYS[key];
  if (!spec) throw new Error(`Unknown key: ${key}`);
  const base = {
    key,
    code: spec.code,
    windowsVirtualKeyCode: spec.keyCode,
    nativeVirtualKeyCode: spec.keyCode,
  };
  await browser.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text: spec.text }, 6000);
  await browser.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, 6000);
}

async function findAny(text, selector, timeoutMs = 12000) {
  const deadline = Date.now() + clamp(timeoutMs, 1000, 60000);
  const expr = `(() => {
    const wanted = ${JSON.stringify(String(text || "").toLowerCase())};
    const selector = ${JSON.stringify(String(selector || ""))};
    if (selector) { try { return Boolean(document.querySelector(selector)); } catch { return false; } }
    if (!wanted) return false;
    return Boolean(document.body && document.body.innerText.toLowerCase().includes(wanted));
  })()`;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(expr, 4000)) return true;
    } catch {
      /* navigation in progress */
    }
    await sleep(250);
  }
  return false;
}

/* ------------------------------------------------------------------- tabs */

async function listTabs() {
  const browser = await ensureBrowser();
  const targets = (await browser.cdp.send("Target.getTargets")).targetInfos || [];
  return targets
    .filter((row) => row.type === "page")
    .map((row) => ({ id: row.targetId, url: row.url, title: row.title, current: row.targetId === browser.targetId }));
}

async function attachTo(targetId) {
  const browser = await ensureBrowser();
  if (state.pumping) {
    try {
      await browser.send("Page.stopScreencast", {}, 3000);
    } catch {
      /* old tab is gone */
    }
    state.pumping = false;
  }
  const { sessionId } = await browser.cdp.send("Target.attachToTarget", { targetId, flatten: true });
  browser.send = (method, params = {}, timeoutMs) => browser.cdp.send(method, params, timeoutMs, sessionId);
  browser.targetId = targetId;
  await browser.send("Page.enable", {}, 10000);
  await browser.send("Runtime.enable", {}, 10000);
  await browser.send("DOM.enable", {}, 10000);
  await applyMobile(browser);
  if (state.frames.size) await startStream(browser);
  const info = await pageInfo();
  return info;
}

async function tabAction(action, targetId, url) {
  const browser = await ensureBrowser();
  if (action === "list") return { tabs: await listTabs(), ...(await pageInfo()) };
  if (action === "new") {
    const created = await browser.cdp.send("Target.createTarget", {
      url: url ? safeUrl(url) : "about:blank",
    });
    const info = await attachTo(created.targetId);
    return { tabs: await listTabs(), ...info };
  }
  if (action === "select") {
    if (!targetId) throw new Error("Pick a tab first.");
    const info = await attachTo(targetId);
    return { tabs: await listTabs(), ...info };
  }
  if (action === "close") {
    const closing = targetId || browser.targetId;
    await browser.cdp.send("Target.closeTarget", { targetId: closing });
    const remaining = (await listTabs()).filter((row) => row.id !== closing);
    if (closing === browser.targetId) {
      if (remaining[0]) await attachTo(remaining[0].id);
      else {
        const created = await browser.cdp.send("Target.createTarget", { url: "about:blank" });
        await attachTo(created.targetId);
      }
    }
    return { tabs: await listTabs(), ...(await pageInfo()) };
  }
  throw new Error(`Unknown tab action: ${action}`);
}

/* --------------------------------------------------------------- handlers */

async function openPage(url) {
  const info = await navigate(url);
  return {
    ...info,
    detail: info.loaded ? `Opened ${info.url}` : `Opened ${info.url} (the page was still loading)`,
  };
}

async function readPage() {
  const info = await pageInfo();
  return { ...info, detail: `Read ${info.title || info.url}` };
}

async function clickPage({ text, selector }) {
  if (!text && !selector) throw new Error("Give link text or a CSS selector to click.");
  const target = await clickTarget(text, selector);
  if (!target?.found) {
    const info = await pageInfo();
    const names = (info.links || []).slice(0, 12).map((row) => row.text).filter(Boolean);
    throw new Error(
      `No clickable element matched ${JSON.stringify(text || selector)}.` +
        (names.length ? ` Links here: ${names.join(" | ")}` : ""),
    );
  }
  if (target.width >= 2 && target.height >= 2) {
    await clickAt(target.x, target.y);
  } else {
    // Zero-size controls (hidden inputs, some labels) still respond to a
    // programmatic click. Be explicit about it in the result.
    await evaluate(`(() => {
      const wanted = ${JSON.stringify(String(text || "").toLowerCase())};
      const selector = ${JSON.stringify(String(selector || ""))};
      let el = null;
      if (selector) { try { el = document.querySelector(selector); } catch {} }
      if (!el && wanted) {
        const nodes = Array.from(document.querySelectorAll('a,button,[role="button"],input[type="submit"],input[type="button"],label,summary'));
        el = nodes.find((node) => (node.innerText || node.value || node.getAttribute("aria-label") || "").toLowerCase().includes(wanted)) || null;
      }
      if (!el) return false;
      el.click();
      return true;
    })()`);
  }
  await sleep(350);
  const loaded = await waitForLoad(12000);
  const info = await pageInfo();
  return { ...info, loaded, detail: `Clicked ${JSON.stringify(target.label || target.tag)}` };
}

async function typePage({ text, selector, submit }) {
  if (typeof text !== "string") throw new Error("Nothing to type.");
  if (selector) {
    const target = await clickTarget("", selector);
    if (!target?.found) throw new Error(`No element matched ${selector}.`);
    await clickAt(target.x, target.y);
  }
  const browser = await ensureBrowser();
  await browser.send("Input.insertText", { text }, 8000);
  if (submit) await pressKey("Enter");
  await sleep(200);
  const info = await pageInfo();
  return { ...info, detail: `Typed ${text.length} character(s)${submit ? " and pressed Enter" : ""}` };
}

async function waitPage({ text, selector, timeout }) {
  if (!text && !selector) throw new Error("Give text or a selector to wait for.");
  const found = await findAny(text, selector, timeout || 15000);
  const info = await pageInfo();
  return {
    ...info,
    found,
    detail: found
      ? `Found ${JSON.stringify(text || selector)}`
      : `Gave up waiting for ${JSON.stringify(text || selector)}`,
  };
}

async function scrollPage({ dx, dy }) {
  const browser = await ensureBrowser();
  const info = await pageInfo();
  const x = Math.round((info.viewport?.width || PHONE.width) / 2);
  const y = Math.round((info.viewport?.height || PHONE.height) / 2);
  await browser.send(
    "Input.dispatchMouseEvent",
    { type: "mouseWheel", x, y, deltaX: Number(dx) || 0, deltaY: Number(dy) || 0 },
    6000,
  );
  await sleep(250);
  return { ...(await pageInfo()), detail: `Scrolled by ${Number(dx) || 0},${Number(dy) || 0}` };
}

async function history(direction) {
  const expression = direction === "forward" ? "history.forward(); 1" : "history.back(); 1";
  await evaluate(expression, 6000);
  await sleep(400);
  await waitForLoad(10000);
  const info = await pageInfo();
  return { ...info, detail: direction === "forward" ? "Went forward" : "Went back" };
}

async function reloadPage() {
  const browser = await ensureBrowser();
  await browser.send("Page.reload", { ignoreCache: false }, 10000);
  await waitForLoad(15000);
  return { ...(await pageInfo()), detail: "Reloaded the page" };
}

async function screenshot() {
  const browser = await ensureBrowser();
  fs.mkdirSync(SHOTS, { recursive: true });
  const { data } = await browser.send("Page.captureScreenshot", { format: "png" }, 20000);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(SHOTS, `freeclaude-${stamp}.png`);
  const bytes = Buffer.from(data, "base64");
  fs.writeFileSync(file, bytes);
  const info = await pageInfo();
  return { ...info, path: file, bytes: bytes.length, detail: `Saved a screenshot to ${file}` };
}

async function showPanel() {
  // The page has no window of its own (headless). Answering with the live
  // page info also makes the chat emit its panel marker, so "show" brings the
  // mirrored view up instead of a detached browser window.
  await ensureBrowser();
  return { ...(await pageInfo()), detail: "The browser is shown in the panel beside the chat." };
}

async function resetBrowser({ open = true } = {}) {
  const browser = state.browser;
  state.browser = null;
  state.url = "";
  state.title = "";
  if (browser) {
    try {
      await browser.close({ graceful: true });
    } catch {
      /* gone */
    }
  }
  await sleep(600);
  const profile = path.join(HOME, "profile");
  try {
    fs.rmSync(profile, { recursive: true, force: true });
  } catch (error) {
    throw new Error(`The browser profile is still in use: ${error.message}. Stop the browser and try again.`);
  }
  if (open) await ensureBrowser();
  return { ok: true, detail: "Browser profile reset" };
}

/* --------------------------------------------------------------- transport */

function authorized(req, url) {
  if (!TOKEN) return true;
  if (url.pathname === "/health") return true;
  const header = req.headers["x-freeclaude-token"];
  if (header === TOKEN) return true;
  return url.searchParams.get("token") === TOKEN;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || `${HOST}:${PORT}`}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "content-type, x-freeclaude-token",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Max-Age": "600",
    });
    res.end();
    return;
  }

  if (!authorized(req, url)) {
    fail(res, 403, "This request did not come from the freeclaude host.");
    return;
  }

  const route = url.pathname.replace(/\/+$/, "") || "/";

  try {
    if (req.method === "GET" && route === "/health") {
      sendJson(res, 200, {
        ok: true,
        lane: "browser",
        up: Boolean(state.browser),
        streaming: state.pumping,
        browser: Boolean(state.browser),
        url: state.url,
        title: state.title,
        frames: state.frames.size,
        lastFrameAt: state.lastFrameAt,
        cdpPort: state.browser?.port || 0,
        lastError: state.lastError,
        node: process.version,
      });
      return;
    }

    if (req.method === "GET" && route === "/frames") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
        "X-Accel-Buffering": "no",
      });
      res.write(": connected\n\n");
      state.frames.add(res);
      req.on("close", () => {
        state.frames.delete(res);
        if (!state.frames.size) stopStream(state.browser);
      });
      try {
        const browser = await ensureBrowser();
        const info = await pageInfo();
        res.write(`event: state\ndata: ${JSON.stringify({ url: info.url, title: info.title, viewport: PHONE })}\n\n`);
        await startStream(browser);
      } catch (error) {
        res.write(`event: error\ndata: ${JSON.stringify({ error: error.message })}\n\n`);
      }
      return;
    }

    if (req.method === "GET" && route === "/state") {
      await ensureBrowser();
      sendJson(res, 200, { ok: true, ...(await pageInfo()), tabs: await listTabs() });
      return;
    }

    if (req.method === "GET" && route === "/read") {
      await ensureBrowser();
      sendJson(res, 200, { ok: true, ...(await readPage()) });
      return;
    }

    if (req.method === "POST") {
      const body = await readBody(req);
      let result = null;

      if (route === "/open") result = await openPage(body.url);
      else if (route === "/click") result = await clickPage(body);
      else if (route === "/type") result = await typePage(body);
      else if (route === "/press") {
        await pressKey(body.key);
        result = { ...(await pageInfo()), detail: `Pressed ${body.key}` };
      } else if (route === "/scroll") result = await scrollPage(body);
      else if (route === "/wait") result = await waitPage(body);
      else if (route === "/back") result = await history("back");
      else if (route === "/forward") result = await history("forward");
      else if (route === "/reload") result = await reloadPage();
      else if (route === "/screenshot") result = await screenshot();
      else if (route === "/show") result = await showPanel();
      else if (route === "/tabs") result = await tabAction(body.action || "list", body.targetId, body.url);
      else if (route === "/reset") result = await resetBrowser(body);
      else if (route === "/input") {
        const kind = String(body.kind || "click");
        if (kind === "click") {
          await clickAt(body.x, body.y);
          result = { ok: true };
        } else if (kind === "wheel") {
          const browser = await ensureBrowser();
          await browser.send(
            "Input.dispatchMouseEvent",
            {
              type: "mouseWheel",
              x: Number(body.x) || 0,
              y: Number(body.y) || 0,
              deltaX: Number(body.deltaX) || 0,
              deltaY: Number(body.deltaY) || 0,
            },
            6000,
          );
          result = { ok: true };
        } else if (kind === "key") {
          await pressKey(body.key);
          result = { ok: true };
        } else if (kind === "text") {
          const browser = await ensureBrowser();
          await browser.send("Input.insertText", { text: String(body.text || "") }, 6000);
          result = { ok: true };
        } else {
          throw new Error(`Unknown input kind: ${kind}`);
        }
      } else if (route === "/shutdown") {
        sendJson(res, 200, { ok: true, detail: "Shutting down" });
        setTimeout(() => shutdown(), 50);
        return;
      } else {
        fail(res, 404, `Unknown browser route: ${route}`);
        return;
      }

      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    fail(res, 404, `Unknown browser route: ${route}`);
  } catch (error) {
    const message = error?.message || String(error);
    state.lastError = message;
    log(`${req.method} ${route}: ${message}`);
    fail(res, 500, message);
  }
});

server.on("clientError", (error, socket) => {
  try {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  } catch {
    /* gone */
  }
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log("shutting down");
  state.pumping = false;
  for (const res of state.frames) {
    try {
      res.end();
    } catch {
      /* gone */
    }
  }
  state.frames.clear();
  const browser = state.browser;
  state.browser = null;
  if (browser) {
    try {
      await browser.close({ graceful: true });
    } catch {
      /* gone */
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("uncaughtException", (error) => {
  log(`uncaught: ${error?.stack || error}`);
});
process.on("unhandledRejection", (error) => {
  log(`unhandled: ${error?.stack || error}`);
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT} (profile ${path.join(HOME, "profile")})`);
  if (!TOKEN) log("note: no token was supplied; any local page can drive this browser");
});
