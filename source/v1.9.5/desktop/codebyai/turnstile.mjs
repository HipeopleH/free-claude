/**
 * Turnstile widget targeting.
 *
 * The widget lives inside a cross-origin iframe that the page's own
 * `querySelectorAll("iframe")` often cannot see (closed shadow root), and the
 * `.min-h-16` container it renders into can measure 0px wide. The accessibility
 * tree still reports the iframe with a backend node id, and `DOM.getBoxModel`
 * turns that into real viewport coordinates. That is the box we click.
 */

import { setTimeout as sleep } from "node:timers/promises";
import { Cdp } from "./cdp.mjs";

const FRAME_NAME = /challenge|turnstile|security|verify/i;

async function boxOf(cdp, backendNodeId) {
  const model = await cdp
    .send("DOM.getBoxModel", { backendNodeId }, { timeoutMs: 5000 })
    .catch(() => null);
  const q = model?.content;
  if (!q || q.length < 8) return null;
  const xs = [q[0], q[2], q[4], q[6]];
  const ys = [q[1], q[3], q[5], q[7]];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const w = Math.max(...xs) - x;
  const h = Math.max(...ys) - y;
  return { x, y, w, h };
}

/** Real viewport box of the Turnstile iframe, however deeply nested. */
export async function locateWidget(cdp) {
  // The page's querySelectorAll cannot see through a closed shadow root, but
  // DOM.getDocument({pierce:true}) returns those nodes, and a node inside a
  // shadow root still has a layout box.
  const shadowBox = await boxFromShadowDom(cdp);
  if (shadowBox) return { ...shadowBox, source: "shadow-dom" };

  const tree = await cdp
    .send("Accessibility.getFullAXTree", {}, { timeoutMs: 20000 })
    .catch(() => null);
  const nodes = tree?.nodes ?? [];
  const frames = nodes.filter(
    (n) => !n.ignored && n.backendDOMNodeId && /iframe/i.test(String(n.role?.value || "")),
  );
  const preferred = frames.filter((n) => FRAME_NAME.test(String(n.name?.value || "")));

  for (const node of [...preferred, ...frames]) {
    const box = await boxOf(cdp, node.backendDOMNodeId);
    if (box && box.w >= 40 && box.h >= 24) return { ...box, source: "ax" };
  }

  const domRect = await cdp
    .evaluate(`(() => {
      const f = [...document.querySelectorAll('iframe')].find((el) =>
        /challenges\\.cloudflare\\.com/.test(String(el.src || "")));
      if (!f) return null;
      const r = f.getBoundingClientRect();
      return r.width && r.height ? { x: r.x, y: r.y, w: r.width, h: r.height } : null;
    })()`)
    .catch(() => null);
  if (domRect) return { ...domRect, source: "dom" };

  const container = await cdp
    .evaluate(`(() => {
      const i = document.querySelector('input[name="cf-turnstile-response"]');
      if (!i) return null;
      const b = i.closest('.min-h-16') || i.parentElement;
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return r.width && r.height ? { x: r.x, y: r.y, w: r.width, h: r.height } : null;
    })()`)
    .catch(() => null);
  if (container && container.w >= 40) return { ...container, source: "container" };

  return null;
}

async function boxFromShadowDom(cdp) {
  const doc = await cdp
    .send("DOM.getDocument", { depth: -1, pierce: true }, { timeoutMs: 20000 })
    .catch(() => null);
  const root = doc?.root;
  if (!root) return null;

  const stack = [root];
  let found = null;
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (node.nodeName === "IFRAME") {
      const attrs = node.attributes || [];
      let src = "";
      for (let i = 0; i + 1 < attrs.length; i += 2) {
        if (attrs[i] === "src") src = attrs[i + 1];
      }
      if (/challenges\.cloudflare\.com/.test(src)) {
        found = node.nodeId;
        break;
      }
    }
    for (const child of node.children || []) stack.push(child);
    for (const shadow of node.shadowRoots || []) stack.push(shadow);
    if (node.contentDocument) stack.push(node.contentDocument);
  }

  if (!found) return null;
  const model = await cdp
    .send("DOM.getBoxModel", { nodeId: found }, { timeoutMs: 5000 })
    .catch(() => null);
  const q = model?.content;
  if (!q || q.length < 8) return null;
  const xs = [q[0], q[2], q[4], q[6]];
  const ys = [q[1], q[3], q[5], q[7]];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const w = Math.max(...xs) - x;
  const h = Math.max(...ys) - y;
  return w >= 40 && h >= 24 ? { x, y, w, h } : null;
}

/**
 * Candidate checkbox points inside the widget, relative to its top-left.
 * A wide/short widget (300x65) puts the box near the left edge, vertically
 * centred; the compact/tall layout (150x~140) puts it in the top-left corner.
 */
export function checkboxPoints(box) {
  if (box.h <= 90) {
    return [
      [30, 34],
      [40, 34],
      [24, 28],
      [30, 44],
      [48, 34],
    ];
  }
  return [
    [22, 32],
    [30, 38],
    [36, 44],
    [44, 52],
    [22, 44],
  ];
}

export async function clickAt(cdp, x, y) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await sleep(120);
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await sleep(90);
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
}

/** Convert a widget-relative point to absolute screen pixels for an OS click. */
export function screenPoint(meta, box, point) {
  return {
    x: Math.round(meta.sx + (meta.ow - meta.iw) / 2 + box.x + point[0]),
    y: Math.round(meta.sy + (meta.oh - meta.ih) + box.y + point[1]),
  };
}

export async function readState(cdp) {
  return cdp.evaluate(`(() => {
    const input = document.querySelector('input[name="cf-turnstile-response"]');
    let token = input && input.value ? input.value : "";
    if (!token && window.turnstile && typeof window.turnstile.getResponse === "function") {
      try { token = window.turnstile.getResponse() || ""; } catch {}
    }
    const text = document.body ? document.body.innerText : "";
    return {
      token,
      len: token ? String(token).length : 0,
      unavailable: /human verification is unavailable/i.test(text),
      failed: /verification failed|try again/i.test(text),
      visible: !!input,
      url: location.href,
    };
  })()`).catch(() => null);
}

export async function waitForToken(cdp, { timeoutMs = 20000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await readState(cdp);
    if (state?.len > 20) return state;
    await sleep(400);
  }
  return null;
}

/** Crop screenshot around the widget so the click is visually checkable. */
export async function zoomShot(cdp, box, path, scale = 3) {
  // The clip is in page coordinates, but the box is viewport-relative.
  const off = await cdp
    .evaluate(`({ x: scrollX, y: scrollY })`)
    .catch(() => ({ x: 0, y: 0 }));
  const clip = {
    x: Math.max(0, Math.round(box.x + (off?.x || 0) - 24)),
    y: Math.max(0, Math.round(box.y + (off?.y || 0) - 24)),
    width: Math.round(box.w + 48),
    height: Math.round(box.h + 48),
    scale,
  };
  const shot = await cdp.send("Page.captureScreenshot", { format: "png", clip });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(path, Buffer.from(shot.data, "base64"));
}

/** Browser-level CDP socket, used to reach the widget's own (out-of-process) frame. */
export async function openBrowser(baseUrl) {
  const version = await (await fetch(`${baseUrl}/json/version`)).json();
  const cdp = await Cdp.open(version.webSocketDebuggerUrl);
  await cdp.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
  return cdp;
}

async function findChallengeTarget(browser) {
  const { targetInfos } = await browser
    .send("Target.getTargets", {}, { timeoutMs: 8000 })
    .catch(() => ({ targetInfos: [] }));
  return (targetInfos || []).find((t) => /challenges\.cloudflare\.com/.test(t.url || "")) || null;
}

/**
 * Clear a Turnstile widget.
 *
 * The widget is a cross-site iframe, so mouse events dispatched to the page
 * target do not enter it. This attaches to the frame's own renderer and clicks
 * the checkbox there, where the event is a real, trusted mouse event.
 * Returns the token or throws.
 */
export async function solveTurnstile(
  page,
  browser,
  { timeoutMs = 60000, log = () => {}, reloadOnMiss = true, maxMissReloads = 3 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  let reloads = 0;
  let missReloads = 0;
  let lastMissReload = Date.now();
  let autoAttachTried = false;
  let frame = null;
  let frameTargetId = null;
  let frameSize = null;
  let nextClick = 0;

  while (Date.now() < deadline) {
    const state = await readState(page).catch(() => null);
    if (state?.len > 20) {
      log(`Turnstile token (${state.len} chars)`);
      return state.token;
    }

    if (state?.unavailable) {
      if (reloads >= 2) throw new Error("TURNSTILE: verification unavailable");
      reloads += 1;
      log(`verification unavailable, reload ${reloads}/2`);
      await page.send("Page.reload", { ignoreCache: true }).catch(() => {});
      await sleep(4000);
      frame = null;
      frameTargetId = null;
      frameSize = null;
      attempt = 0;
      nextClick = 0;
      continue;
    }

    if (Date.now() >= nextClick) {
      nextClick = Date.now() + 4500;

      if (!frame) {
        let target = await findChallengeTarget(browser);

        if (!target && !autoAttachTried) {
          // Some builds only surface the challenge frame once auto-attach is on.
          autoAttachTried = true;
          await page
            .send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
            .catch(() => {});
          await sleep(1500);
          target = await findChallengeTarget(browser);
        }

        if (!target && reloadOnMiss && missReloads < maxMissReloads && Date.now() - lastMissReload > 12000) {
          missReloads += 1;
          lastMissReload = Date.now();
          log(`no Turnstile frame, reload ${missReloads}/${maxMissReloads}`);
          await page.send("Page.reload", { ignoreCache: true }).catch(() => {});
          await sleep(4000);
          frame = null;
          frameTargetId = null;
          frameSize = null;
          attempt = 0;
          continue;
        }

        if (target && target.targetId !== frameTargetId) {
          frameTargetId = target.targetId;
          frame = await browser.attach(frameTargetId).catch(() => null);
          if (frame) {
            await frame.send("Runtime.enable").catch(() => {});
            // The frame's own viewport is the widget, so its size is all the
            // geometry needed: no page coordinates are involved.
            frameSize = await frame.evaluate(`({ w: innerWidth, h: innerHeight })`).catch(() => null);
            log(`attached to Turnstile frame ${frameSize ? `${frameSize.w}x${frameSize.h}` : ""}`.trim());
          }
        }
      }

      if (frame) {
        const points = checkboxPoints(frameSize || { h: 140 });
        const [dx, dy] = points[attempt % points.length];
        attempt += 1;
        const x = Math.round(dx);
        const y = Math.round(dy);
        log(`clicking Turnstile at ${x},${y} in ${frameSize ? `${frameSize.w}x${frameSize.h}` : "frame"}`);
        await frame.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }).catch(() => {});
        await sleep(140);
        await frame
          .send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 })
          .catch(() => {});
        await sleep(95);
        await frame
          .send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 })
          .catch(() => {});
      }
    }

    await sleep(400);
  }

  throw new Error("TURNSTILE: no token before timeout");
}
