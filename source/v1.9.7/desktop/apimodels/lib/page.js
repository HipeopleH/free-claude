'use strict';

const fs = require('node:fs');
const path = require('node:path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Thin page driver over a flattened CDP session.
 * All DOM work goes through Runtime.evaluate so no bundled protocol types are needed.
 */
class Page {
  constructor(session) {
    this.session = session;
    this.loaded = new Set();
  }

  async enable() {
    await this.session.send('Page.enable');
    await this.session.send('Runtime.enable');
    await this.session.send('Network.enable');
    await this.session.send('DOM.enable');
  }

  on(method, fn) { return this.session.on(method, fn); }

  async evaluate(expression, { awaitPromise = true } = {}) {
    const res = await this.session.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    }, 120000);
    if (res.exceptionDetails) {
      const text = res.exceptionDetails.exception?.description || res.exceptionDetails.text;
      throw new Error(`evaluate failed: ${text}`);
    }
    return res.result.value;
  }

  async goto(url, { waitMs = 0 } = {}) {
    const done = new Promise((resolve, reject) => {
      const off = this.on('Page.loadEventFired', () => { off(); resolve(); });
      setTimeout(() => { off(); reject(new Error(`navigation timeout: ${url}`)); }, 45000);
    });
    await this.session.send('Page.navigate', { url });
    await done.catch(() => { /* SPA loads may not fire load on redirect chains */ });
    if (waitMs) await sleep(waitMs);
  }

  async url() {
    return this.evaluate('location.href');
  }

  async title() {
    return this.evaluate('document.title');
  }

  async text() {
    return this.evaluate('document.body ? document.body.innerText : ""');
  }

  async exists(selector) {
    return this.evaluate(`(() => { try { return !!document.querySelector(${JSON.stringify(selector)}); } catch { return false; } })()`);
  }

  async waitForSelector(selector, { timeoutMs = 20000, visible = true } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        if (!${visible}) return true;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      })()`).catch(() => false);
      if (ok) return true;
      await sleep(200);
    }
    throw new Error(`selector never appeared: ${selector}`);
  }

  /** Native-value setter so React/Vue controlled inputs register the change. */
  async fill(selector, value) {
    const ok = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.focus();
      const proto = el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur();
      return true;
    })()`);
    if (!ok) throw new Error(`fill target missing: ${selector}`);
  }

  async click(selector) {
    const ok = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.click();
      return true;
    })()`);
    if (!ok) throw new Error(`click target missing: ${selector}`);
  }

  /**
   * Types through the real input pipeline (Input.dispatchKeyEvent) so React,
   * Vue and Clerk's controlled inputs all register each keystroke.
   */
  async typeReal(selector, text, { clearFirst = true } = {}) {
    const box = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      el.focus();
      if (${clearFirst}) {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!box) throw new Error(`typeReal target missing: ${selector}`);

    for (const ch of text) {
      await this.session.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch, unmodifiedText: ch });
      await this.session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
      await sleep(12);
    }
    return box;
  }

  /** Real mouse click at the element's center. */
  async clickReal(selector) {
    const box = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!box) throw new Error(`clickReal target missing: ${selector}`);
    await this.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    await this.session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await this.session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  }

  /** Clicks the first element whose trimmed text matches one of the labels. */  async clickText(labels) {
    const list = Array.isArray(labels) ? labels : [labels];
    return this.evaluate(`(() => {
      const want = ${JSON.stringify(list)}.map((s) => s.toLowerCase());
      const nodes = [...document.querySelectorAll('a,button,[role="button"],input[type="submit"]')];
      for (const el of nodes) {
        const t = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().toLowerCase();
        if (!t) continue;
        if (want.some((w) => t === w || t.includes(w))) {
          el.scrollIntoView({ block: 'center' });
          el.click();
          return t;
        }
      }
      return null;
    })()`);
  }

  /** Finds the first visible input matching a set of heuristics, returns a selector. */
  async findInput({ type, nameHints = [], autocomplete, exclude = [] }) {
    return this.evaluate(`(() => {
      const type = ${JSON.stringify(type || null)};
      const hints = ${JSON.stringify(nameHints)}.map((s) => s.toLowerCase());
      const excl = ${JSON.stringify(exclude)}.map((s) => s.toLowerCase());
      const ac = ${JSON.stringify(autocomplete || null)};
      const inputs = [...document.querySelectorAll('input')];
      for (const el of inputs) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (el.disabled || el.readOnly) continue;
        if (type && (el.type || '').toLowerCase() !== type) continue;
        if (ac && (el.autocomplete || '').toLowerCase() !== ac) continue;
        const hay = [el.name, el.id, el.placeholder, el.getAttribute('aria-label')].filter(Boolean).join(' ').toLowerCase();
        if (excl.some((x) => hay.includes(x))) continue;
        if (hints.length && !hints.some((h) => hay.includes(h))) continue;
        if (el.id) return '#' + CSS.escape(el.id);
        if (el.name) return 'input[name="' + CSS.escape(el.name) + '"]';
        el.setAttribute('data-wan-input', String(inputs.indexOf(el)));
        return 'input[data-wan-input="' + inputs.indexOf(el) + '"]';
      }
      return null;
    })()`);
  }

  async waitForNavigation(timeoutMs = 30000) {
    return this.onceSafe('Page.loadEventFired', timeoutMs);
  }

  async onceSafe(method, timeoutMs) {
    return new Promise((resolve) => {
      let off = () => {};
      const timer = setTimeout(() => { off(); resolve(false); }, timeoutMs);
      off = this.on(method, () => { clearTimeout(timer); off(); resolve(true); });
    });
  }

  /**
   * Shrinks the render surface and stops animation work. A 1x1 viewport is
   * rejected outright by most challenge widgets, so the floor is a size that
   * still lays out; 320x240 is the smallest that keeps forms usable.
   */
  async setLeanViewport({ width = 320, height = 240, blockMedia = true } = {}) {
    await this.session.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: width,
      screenHeight: height,
    }).catch(() => {});

    await this.session.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    }).catch(() => {});

    if (blockMedia) {
      await this.session.send('Network.setBlockedURLs', {
        urls: [
          '*.mp4', '*.webm', '*.mp3', '*.wav', '*.ogg',
          '*.woff', '*.woff2', '*.ttf', '*.otf',
          '*.gif',
        ],
      }).catch(() => {});
    }

    await this.addStyle('*{animation:none!important;transition:none!important;}').catch(() => {});
  }

  async addStyle(css) {
    return this.evaluate(`(() => {
      const id = 'wan-lean-style';
      let el = document.getElementById(id);
      if (!el) { el = document.createElement('style'); el.id = id; document.head.appendChild(el); }
      el.textContent = ${JSON.stringify(css)};
      return true;
    })()`);
  }

  async screenshot(filePath) {
    try {
      const { data } = await this.session.send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false,
        fromSurface: true,
      }, 30000);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
      return filePath;
    } catch (err) {
      // A hidden or occluded window can refuse to produce a frame. Never let a
      // diagnostic screenshot fail the run.
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(`${filePath}.txt`, `screenshot failed: ${err.message}`, 'utf8');
      } catch { /* nothing to do */ }
      return null;
    }
  }

  async cookies() {
    const { cookies } = await this.session.send('Network.getAllCookies');
    return cookies;
  }

  async localStorage() {
    return this.evaluate(`(() => { try { return JSON.stringify({ ...localStorage }); } catch { return '{}'; } })()`);
  }

  async reload() {
    await this.session.send('Page.reload', { ignoreCache: false });
    await sleep(1200);
  }

  async hasCaptcha() {    return this.evaluate(`(() => {
      const sel = [
        'iframe[src*="recaptcha"]', 'iframe[src*="hcaptcha"]', 'iframe[src*="turnstile"]',
        '.g-recaptcha', '#h-captcha', '.cf-turnstile', '[data-sitekey]'
      ];
      return sel.some((s) => document.querySelector(s));
    })()`);
  }
}

module.exports = { Page, sleep };
