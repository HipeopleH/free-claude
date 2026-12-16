'use strict';

/**
 * Turnstile fallback for APIModels.
 *
 * The signup API normally answers without a challenge. If the exit IP is
 * flagged it replies `challenge_required`, and the browser accepts a token in
 * the `turnstileToken` field (widget action `email_auth`). This module mints
 * that token three ways, in order:
 *   1. APIMODELS_TURNSTILE / TURNSTILE_TOKEN environment override
 *   2. --solver URL (POST {sitekey, url, action} -> token|solution|data.token)
 *   3. a real headed Edge/Chrome window moved off-screen, patched with the
 *      stealth fingerprint and the explicit widget rendered on the login page
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { launch, sleep } = require('./lib/cdp');
const { Page } = require('./lib/page');
const stealth = require('./lib/stealth');
const { request, startRelay } = require('./lib/http');

const SITEKEY = '0x4AAAAAADld0AYyt7XW1TMj';
const ACTION = 'email_auth';
const LOGIN_URL = 'https://apimodels.app/login?locale=en';

async function mintViaSolver(solverUrl, { sitekey = SITEKEY, url = LOGIN_URL, action = ACTION, timeoutMs = 150000 } = {}) {
  const res = await request(solverUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ sitekey, websiteKey: sitekey, url, websiteURL: url, action }),
    timeoutMs,
  });
  const token = res.json?.token
    || res.json?.solution
    || res.json?.data?.token
    || res.json?.data?.solution
    || res.json?.result?.token
    || '';
  if (!res.ok || !token || typeof token !== 'string') {
    const detail = res.json?.error || res.json?.message || res.text.slice(0, 120);
    throw new Error(`Turnstile solver failed (${res.status}): ${detail || 'no token'}`);
  }
  return token;
}

async function dispatchClick(page, x, y) {
  const send = (params) => page.session.send('Input.dispatchMouseEvent', params);
  await send({ type: 'mouseMoved', x, y });
  await send({ type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await sleep(60);
  await send({ type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

async function mintViaBrowser({ proxy = null, timeoutMs = 130000, log = () => {} } = {}) {
  const relay = proxy ? await startRelay(proxy) : null;
  const profileDir = path.join(
    os.tmpdir(),
    `freeclaude-apimodels-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
  );
  let session = null;
  try {
    log(`turnstile: opening the login page${proxy ? ' via the proxy route' : ''}`);
    const launched = await launch({
      userDataDir: profileDir,
      headless: false,
      hide: true,
      startUrl: 'about:blank',
      extraArgs: stealth.LAUNCH_ARGS,
      proxyServer: relay ? relay.url : null,
    });
    session = launched.session;
    const page = new Page(session);
    await page.enable();
    await stealth.applyStealth(page);
    await page.goto(LOGIN_URL, { waitMs: 2500 });

    const injected = await page.evaluate(`(() => {
      window.__fcTurnstile = { token: null, error: null };
      const old = document.getElementById('fc-turnstile');
      if (old) old.remove();
      const div = document.createElement('div');
      div.id = 'fc-turnstile';
      div.style.cssText = 'position:fixed;left:40px;top:40px;z-index:2147483647;min-width:300px;min-height:65px;background:#fff;border-radius:6px';
      document.body.appendChild(div);
      const render = () => {
        try {
          window.turnstile.render(div, {
            sitekey: ${JSON.stringify(SITEKEY)},
            action: ${JSON.stringify(ACTION)},
            retry: 'never',
            'refresh-expired': 'manual',
            size: 'flexible',
            'response-field': false,
            callback: (token) => { window.__fcTurnstile.token = token; div.dataset.token = token; },
            'error-callback': () => { window.__fcTurnstile.error = 'failed'; return true; },
            'expired-callback': () => { window.__fcTurnstile.error = 'expired'; },
            'timeout-callback': () => { window.__fcTurnstile.error = 'expired'; },
            'unsupported-callback': () => { window.__fcTurnstile.error = 'unsupported'; },
          });
        } catch (e) {
          window.__fcTurnstile.error = 'render:' + (e && e.message || e);
        }
      };
      if (window.turnstile) { render(); return { ok: true }; }
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.onload = render;
      script.onerror = () => { window.__fcTurnstile.error = 'script'; };
      document.head.appendChild(script);
      return { ok: true };
    })()`);
    if (!injected?.ok) throw new Error('could not mount the Turnstile widget');

    const started = Date.now();
    let lastClick = 0;
    let failedSince = 0;
    while (Date.now() - started < timeoutMs) {
      await sleep(1000);
      const state = await page.evaluate(`(() => {
        const box = window.__fcTurnstile || {};
        return { token: box.token || null, error: box.error || null };
      })()`).catch(() => ({ token: null, error: null }));
      if (state.token) {
        log(`turnstile: token minted (${String(state.token).length} chars)`);
        return state.token;
      }
      if (state.error && state.error.startsWith('render:')) {
        throw new Error(`Turnstile widget error: ${state.error}`);
      }
      if (state.error === 'script') throw new Error('Turnstile script failed to load');
      if (state.error) {
        if (!failedSince) failedSince = Date.now();
        if (Date.now() - failedSince > 12000) throw new Error(`Turnstile ${state.error}`);
      } else {
        failedSince = 0;
      }

      // Managed widgets can show a checkbox; click it gently in case it is
      // waiting for interaction. Turnstile's checkbox sits at the widget's left.
      if (Date.now() - started > 3500 && Date.now() - lastClick > 4500) {
        lastClick = Date.now();
        const box = await page.evaluate(`(() => {
          const el = document.getElementById('fc-turnstile');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left, y: r.top, w: r.width, h: r.height };
        })()`).catch(() => null);
        if (box && box.w > 0 && box.h > 0) {
          await dispatchClick(page, Math.round(box.x + 30), Math.round(box.y + Math.min(36, box.h / 2))).catch(() => {});
          await dispatchClick(page, Math.round(box.x + box.w / 2), Math.round(box.y + box.h / 2)).catch(() => {});
        }
      }
    }
    throw new Error('Turnstile widget did not issue a token in time');
  } finally {
    if (session) {
      try { await session.closeGracefully(); } catch { try { session.close(); } catch { /* gone */ } }
    }
    if (relay) {
      try { relay.close(); } catch { /* gone */ }
    }
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* locked profile */ }
  }
}

async function getToken({ proxy = null, solver = null, timeoutMs = 130000, log = () => {} } = {}) {
  const envToken = String(process.env.APIMODELS_TURNSTILE || process.env.TURNSTILE_TOKEN || '').trim();
  if (envToken) {
    log('turnstile: using token from the environment');
    return envToken;
  }
  if (solver) {
    log(`turnstile: asking solver ${solver}`);
    return mintViaSolver(solver, { timeoutMs });
  }
  return mintViaBrowser({ proxy, timeoutMs, log });
}

module.exports = {
  SITEKEY,
  ACTION,
  LOGIN_URL,
  getToken,
  mintViaBrowser,
  mintViaSolver,
};
