#!/usr/bin/env node
'use strict';

/**
 * APIModels account provisioning — pure Node, zero npm dependencies.
 *
 *   node desktop/apimodels/signup.js
 *   node desktop/apimodels/signup.js --proxy http://user:pass@host:8080 --out <dir>
 *
 * What one run does:
 *   1. rents a temp.tf plus-address on a real outlook.com / hotmail.com pool
 *      (never a disposable domain, so APIModels does not flag it)
 *   2. requests a signup code, reads the six-digit mail from temp.tf
 *   3. finishes the NextAuth credentials signup with email + code + password
 *   4. confirms the new-account signup credit is on the account
 *   5. mints an API key and checks it against api.apimodels.app
 *
 * If APIModels answers `challenge_required`, it mints a Turnstile token
 * (see turnstile.js), bound to the same proxy exit, and retries.
 *
 * State written under --out (default %LOCALAPPDATA%\freeclaude\apimodels):
 *   state/accounts.jsonl   newest row per email, holds the API key
 *   state/failures.jsonl   one row per failed attempt
 *
 * The last stdout line is `APIMODELS_RESULT {json}` for the desktop host.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { request, CookieJar, sleep } = require('./lib/http');
const turnstile = require('./turnstile');

const SITE = 'https://apimodels.app';
const API = 'https://api.apimodels.app/v1';
const MAIL_BASE = 'https://temp.tf/api';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const MAIL_HEADERS = {
  accept: 'application/json',
  origin: 'https://temp.tf',
  referer: 'https://temp.tf/',
  'user-agent': UA,
};

class StepError extends Error {
  constructor(stage, code, message) {
    super(message || code);
    this.stage = stage;
    this.code = String(code || 'error');
  }
}

function parseArgs(argv) {
  const out = {
    out: process.env.APIMODELS_STATE_DIR
      || path.join(process.env.LOCALAPPDATA || process.cwd(), 'freeclaude', 'apimodels'),
    proxy: process.env.APIMODELS_PROXY || '',
    solver: process.env.APIMODELS_SOLVER || '',
    providers: 'outlook,hotmail',
    mailTimeoutMs: 180000,
    label: '',
  };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') out.out = argv[++i];
    else if (arg === '--proxy') out.proxy = argv[++i] || '';
    else if (arg === '--solver') out.solver = argv[++i] || '';
    else if (arg === '--providers') out.providers = argv[++i] || out.providers;
    else if (arg === '--label') out.label = argv[++i] || '';
    else if (arg === '--timeout') out.mailTimeoutMs = Math.max(30, Number(argv[++i]) || 180) * 1000;
  }
  return out;
}

function redactProxy(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
    const url = new URL(hasScheme ? value : `http://${value}`);
    return `${url.protocol}//${url.host}`;
  } catch {
    return 'proxy';
  }
}

function log(...parts) {
  const line = parts
    .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
    .join(' ');
  const stamp = new Date().toISOString().slice(11, 19);
  console.log(`[${stamp}] ${line}`);
}

const lockCell = new Int32Array(new SharedArrayBuffer(4));

function withFileLock(file, fn) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + 4000;
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lock, 'wx');
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > 15000) {
          fs.unlinkSync(lock);
          continue;
        }
      } catch {
        /* lock disappeared between checks */
      }
      if (Date.now() >= deadline) throw error;
      Atomics.wait(lockCell, 0, 0, 40);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(lock); } catch { /* already removed */ }
  }
}

function appendJsonl(file, row) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    withFileLock(file, () => {
      fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
    });
  } catch (error) {
    log(`could not write ${file}: ${error.message}`);
  }
}

function generatePassword() {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%^&*';
  const pick = (set) => set[crypto.randomInt(0, set.length)];
  const pool = upper + lower + digits;
  let tail = '';
  for (let i = 0; i < 10; i += 1) tail += pick(pool);
  return `Am${pick(symbols)}${pick(digits)}${pick(upper)}${pick(lower)}${tail}`;
}

function stripHtml(value) {
  return String(value || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractCode(message) {
  const flat = stripHtml(`${message.subject || ''} ${message.body || ''}`);
  const contextual = flat.match(/(?:code|verification)[^0-9]{0,60}(\d{6})/i);
  if (contextual) return contextual[1];
  const bare = flat.match(/(?:^|\s)(\d{6})(?:\s|$)/);
  return bare ? bare[1] : null;
}

function describeError(code, retryAfter) {
  const raw = String(code || '').trim();
  const lower = raw.toLowerCase();
  if (!raw) return 'APIModels rejected the request.';
  if (lower === 'challenge_required') {
    return 'APIModels asked for a Turnstile challenge on this exit.';
  }
  if (lower === 'disposable') {
    return 'APIModels flagged the mailbox as disposable.';
  }
  if (lower === 'exists') {
    return 'This mailbox already has an APIModels account; run again for a fresh address.';
  }
  if (lower === 'blocked' || lower === 'accessdenied') {
    return 'APIModels blocked signup from this exit.';
  }
  if (lower === 'too_many' || lower.startsWith('ip_limited') || lower === 'locked' || lower.startsWith('locked_')) {
    return 'APIModels rate-limited this exit. Wait a few minutes or change the proxy route.';
  }
  if (lower === 'resend_wait') {
    return `Wait ${retryAfter || 60}s before requesting another code.`;
  }
  if (lower === 'code_expired' || lower === 'code_void') {
    return 'The verification code expired. Run again for a fresh code.';
  }
  if (lower.startsWith('code_invalid')) {
    return 'The verification code was rejected. Run again for a fresh code.';
  }
  if (lower === 'email_invalid') return 'APIModels rejected the mailbox address.';
  if (lower === 'password_short' || lower === 'password_long') return 'APIModels rejected the password length.';
  if (lower === 'send_failed') return 'APIModels could not send the verification mail.';
  if (lower === 'network') return 'The network request did not reach APIModels.';
  return `APIModels returned: ${raw}`;
}

async function rentMailbox(providers) {
  const query = new URLSearchParams({ providers, dot: '0', plus: '1' });
  const url = `${MAIL_BASE}/account?${query.toString()}`;
  let lastError = null;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const res = await request(url, { headers: MAIL_HEADERS, timeoutMs: 30000 });
      if (res.status === 429) {
        const wait = 5000 * attempt;
        log(`mail: temp.tf rate limited, waiting ${Math.round(wait / 1000)}s`);
        await sleep(wait);
        continue;
      }
      if (res.status === 200 && res.json?.email) {
        const address = String(res.json.email).trim().toLowerCase();
        // APIModels flags disposable domains, so only accept the real
        // outlook.com / hotmail.com pool the user asked for.
        if (/@(hotmail|outlook)\.com$/i.test(address)) return address;
        lastError = new Error(`temp.tf returned a non-Hotmail/Outlook address: ${address}`);
        log(`mail: ${address} is not a hotmail.com/outlook.com address, retrying`);
        if (attempt < 5) await sleep(1000 * attempt);
        continue;
      }
      lastError = new Error(`temp.tf address HTTP ${res.status}: ${res.text.slice(0, 120)}`);
    } catch (error) {
      lastError = error;
    }
    if (attempt < 5) await sleep(1000 * attempt);
  }
  throw new StepError('mail', 'temp_tf_failed', `Could not rent a temp.tf mailbox: ${lastError?.message || lastError}`);
}

async function checkMailbox(address) {
  try {
    const res = await request(`${MAIL_BASE}/check`, {
      method: 'POST',
      headers: { ...MAIL_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({ email: address, wait: false }),
      timeoutMs: 25000,
    });
    if (res.status !== 200) return [];
    const body = res.json;
    if (Array.isArray(body)) return body;
    if (Array.isArray(body?.data)) return body.data;
    return [];
  } catch {
    return [];
  }
}

async function waitForCode(address, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let seenCount = -1;
  while (Date.now() < deadline) {
    const messages = await checkMailbox(address);
    if (messages.length && messages.length !== seenCount) {
      seenCount = messages.length;
      log(`mail: ${messages.length} message(s) in the inbox`);
    }
    const ordered = [...messages].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const relevant = ordered.filter((m) => /apimodels/i.test(`${m.from || ''} ${m.subject || ''} ${m.body || ''}`));
    for (const message of [...relevant, ...ordered]) {
      const code = extractCode(message);
      if (code) {
        log(`mail: code received in "${String(message.subject || 'message').slice(0, 80)}"`);
        return code;
      }
    }
    await sleep(2500);
  }
  throw new StepError('mail', 'mail_timeout', 'No APIModels verification code arrived at the temp.tf inbox.');
}

function callbackFailure(res) {
  const json = res.json || {};
  let code = String(json.code || '');
  let error = String(json.error || '');
  const location = String(json.url || (res.headers && res.headers.location) || '');
  if (location) {
    try {
      const url = new URL(location, SITE);
      const paramCode = url.searchParams.get('code') || '';
      const paramError = url.searchParams.get('error') || '';
      if (paramCode || paramError) {
        return { code: code || paramCode || paramError, error: error || paramError };
      }
    } catch {
      /* not a URL */
    }
  }
  if (code || error) return { code: code || error, error };
  if (res.status >= 400) {
    return { code: String(res.status), error: json.message || res.text.slice(0, 120) || 'callback_failed' };
  }
  return null;
}

async function main() {
  const args = parseArgs(process.argv);
  const stateDir = path.resolve(args.out);
  const accountsFile = path.join(stateDir, 'state', 'accounts.jsonl');
  const failuresFile = path.join(stateDir, 'state', 'failures.jsonl');
  const proxy = String(args.proxy || '').trim() || null;
  const proxyLabel = redactProxy(proxy) || (args.label || '');
  let email = '';
  let stage = 'start';

  const finish = (summary, code) => {
    console.log(`APIMODELS_RESULT ${JSON.stringify(summary)}`);
    process.exitCode = code;
  };

  log(`run start${proxy ? ` via ${proxyLabel}` : ' direct'}`);

  try {
    const jar = new CookieJar();
    const api = async (pathname, { method = 'GET', json, form, headers = {}, timeoutMs = 35000 } = {}) => {
      const merged = { ...headers, 'user-agent': UA, origin: SITE, referer: `${SITE}/login` };
      const cookie = jar.header();
      if (cookie) merged.cookie = cookie;
      let body;
      if (json !== undefined) {
        merged['content-type'] = 'application/json';
        merged.accept = 'application/json';
        body = JSON.stringify(json);
      } else if (form !== undefined) {
        merged['content-type'] = 'application/x-www-form-urlencoded';
        merged.accept = 'application/json';
        body = form.toString();
      }
      const res = await request(`${SITE}${pathname}`, {
        method,
        headers: merged,
        body,
        proxy,
        timeoutMs,
      });
      jar.absorb(res);
      return res;
    };

    // 1. mailbox on temp.tf's outlook/hotmail pool
    stage = 'mail';
    email = await rentMailbox(args.providers);
    log(`mail: address ${email}`);
    const password = generatePassword();

    let turnstileToken = '';

    const mintToken = async () => {
      if (turnstileToken) return turnstileToken;
      stage = 'turnstile';
      turnstileToken = await turnstile.getToken({
        proxy,
        solver: args.solver || null,
        timeoutMs: 140000,
        log,
      });
      return turnstileToken;
    };

    const getCsrf = async () => {
      const res = await api('/api/auth/csrf');
      if (res.status !== 200 || !res.json?.csrfToken) {
        throw new StepError('signup', 'csrf_failed', `Could not read the signup CSRF token (HTTP ${res.status}).`);
      }
      return res.json.csrfToken;
    };

    // 2. request the signup code
    stage = 'email_code';
    let ticket = '';
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const payload = { purpose: 'signup', email, password, locale: 'en' };
      if (turnstileToken) payload.turnstileToken = turnstileToken;
      const res = await api('/api/auth/email/code', { method: 'POST', json: payload });
      const body = res.json || {};
      if (res.status === 200 && body.ok && body.ticket) {
        ticket = String(body.ticket);
        log(`signup: verification code requested (expires in ${body.expiresIn || 600}s)`);
        break;
      }
      const code = String(body.error || body.code || `http_${res.status}`);
      if (code === 'challenge_required' && attempt < 3) {
        log('signup: challenge_required — minting a Turnstile token');
        await mintToken();
        continue;
      }
      throw new StepError('email_code', code, describeError(code, body.retryAfter || body.retry_after));
    }
    if (!ticket) throw new StepError('email_code', 'no_ticket', 'APIModels did not issue a signup ticket.');

    // 3. read the six-digit code from temp.tf
    stage = 'mail_wait';
    const code = await waitForCode(email, args.mailTimeoutMs);

    // 4. finish signup through the NextAuth credentials callback
    stage = 'signup';
    let sessionUser = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const csrfToken = await getCsrf();
      const form = new URLSearchParams({
        csrfToken,
        intent: 'signup',
        email,
        code,
        ticket,
        password,
        callbackUrl: `${SITE}/console`,
      });
      if (turnstileToken) form.set('turnstileToken', turnstileToken);
      const res = await api('/api/auth/callback/credentials', {
        method: 'POST',
        form,
        headers: { 'X-Auth-Return-Redirect': '1' },
      });
      const failure = callbackFailure(res);
      if (failure && (failure.code === 'challenge_required' || failure.error === 'challenge_required')) {
        if (attempt < 3) {
          log('signup: challenge_required on verification — minting a Turnstile token');
          await mintToken();
          continue;
        }
        throw new StepError('signup', 'challenge_required', describeError('challenge_required'));
      }
      if (failure) {
        throw new StepError('signup', failure.code || failure.error, describeError(failure.code || failure.error));
      }
      const session = await api('/api/auth/session');
      if (session.status !== 200 || !session.json?.user?.id) {
        throw new StepError('signup', 'session_failed', 'APIModels did not establish a session after verification.');
      }
      sessionUser = session.json.user;
      break;
    }
    if (!sessionUser) throw new StepError('signup', 'session_failed', 'APIModels did not establish a session after verification.');
    log(`signup: account verified (user ${sessionUser.id})`);

    // 5. claim / confirm the new-account credit
    stage = 'claim';
    let credits = null;
    let bonus = null;
    let signupStatus = null;
    let creditsRaw = '';
    const claimDeadline = Date.now() + 40000;
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const res = await api('/api/user/credits');
      if (res.status === 200 && res.json && Number.isFinite(Number(res.json.credits))) {
        credits = Number(res.json.credits);
        creditsRaw = res.text.slice(0, 300);
        const statusRes = await api('/api/user/signup-status');
        if (statusRes.status === 200 && statusRes.json) {
          signupStatus = statusRes.json;
          bonus = statusRes.json.bonus ?? null;
        }
        if (credits > 0) break;
        log(`claim: credits read $${credits.toFixed(2)}, waiting for the starter grant (${creditsRaw})`);
      } else if (res.status !== 200) {
        log(`claim: credits endpoint answered HTTP ${res.status} (${res.text.slice(0, 120)})`);
      }
      if (Date.now() >= claimDeadline) break;
      await sleep(Math.min(4000, 900 * attempt));
    }
    if (credits === null) {
      throw new StepError('claim', 'credits_failed', 'Could not read the APIModels account credit.');
    }
    if (!(credits > 0)) {
      throw new StepError(
        'claim',
        'no_credit',
        'APIModels created the account but did not grant the $0.20 starter credit on this exit. '
          + 'The bonus is usually once per IP, so switch the Proxy route (SimplyProxies or a fresh custom exit) and run again.',
      );
    }
    log(`claim: $${credits.toFixed(2)} credited${bonus !== null ? ` (signup bonus $${Number(bonus).toFixed(2)})` : ''}`);

    // 6. mint and verify an API key
    stage = 'api_key';
    const keyName = `FreeClaude ${new Date().toISOString().slice(0, 10)}`;
    let keyData = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const res = await api('/api/user/api-keys', { method: 'POST', json: { name: keyName } });
      const body = res.json || {};
      if (res.status === 200 && body.code === 200 && typeof body.data?.key === 'string') {
        keyData = body.data;
        break;
      }
      if (attempt < 3) await sleep(1200 * attempt);
    }
    if (!keyData) {
      throw new StepError('api_key', 'key_failed', 'APIModels created the account but did not issue an API key.');
    }
    log(`api key: ${keyData.key.slice(0, 7)}...${keyData.key.slice(-4)}`);

    let keyVerified = false;
    try {
      const checked = await request(`${API}/models`, {
        headers: { authorization: `Bearer ${keyData.key}`, accept: 'application/json' },
        timeoutMs: 30000,
      });
      if (checked.status === 401 || checked.status === 403) {
        throw new StepError('api_key', 'key_rejected', 'APIModels rejected the freshly minted API key.');
      }
      keyVerified = checked.status === 200 && Array.isArray(checked.json?.data);
      if (!keyVerified) log(`api key: verification returned HTTP ${checked.status}, keeping the key`);
    } catch (error) {
      if (error instanceof StepError) throw error;
      log(`api key: verification network check skipped (${error.message})`);
    }

    // 7. save the account row
    const now = new Date().toISOString();
    const row = {
      provider: 'apimodels',
      email,
      password,
      userId: String(sessionUser.id),
      apiKey: keyData.key,
      keyId: String(keyData.id || ''),
      keyName: String(keyData.name || keyName),
      credits,
      bonus,
      isNew: signupStatus?.isNew ?? true,
      status: 'active',
      verified: true,
      claimed: true,
      keyVerified,
      savedAt: now,
      createdAt: now,
      proxy: proxyLabel,
    };
    appendJsonl(accountsFile, row);
    log(`saved: ${accountsFile}`);

    finish({ ok: true, email, account: row }, 0);
  } catch (error) {
    const code = error instanceof StepError ? error.code : 'error';
    const errorStage = error instanceof StepError ? error.stage : stage;
    const message = error.message || String(error);
    log(`failed at ${errorStage}: ${message}`);
    appendJsonl(failuresFile, {
      provider: 'apimodels',
      email,
      stage: errorStage,
      code,
      error: message,
      proxy: proxyLabel,
      at: new Date().toISOString(),
    });
    finish({ ok: false, email, stage: errorStage, code, error: message }, 1);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  generatePassword,
  extractCode,
  describeError,
  parseArgs,
};
