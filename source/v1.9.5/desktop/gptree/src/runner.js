// Runner: one job = one mailbox = one account. Handles captcha retries, persists
// early so a crash never loses a registered account, verifies mail + login, and
// reports a terminal status per job. Concurrency is a worker pool over the queue;
// paceMs spaces job starts so tokens and signups don't collide.

import { createMailbox } from "./mail/index.js";
import { acquireToken, TokenPool } from "./captcha/index.js";
import { GPTreeTarget, TURNSTILE_SITEKEY, REGISTER_URL } from "./targets/gptree.js";
import { randomName, randomPassword } from "./lib/random.js";
import { sleep } from "./lib/http.js";

export const TARGETS = {
  gptree: { sitekey: TURNSTILE_SITEKEY, registerUrl: REGISTER_URL, create: () => new GPTreeTarget() },
};

export class FatalRunError extends Error {}

export function resolveTarget(name = "gptree") {
  const target = TARGETS[name];
  if (!target) throw new Error(`unknown target "${name}" (have: ${Object.keys(TARGETS).join(", ")})`);
  return { ...target, name, client: target.create() };
}

async function createOne({ target, config, store, pool, log, overrides = {} }) {
  const startedAt = new Date().toISOString();
  const name = overrides.name ?? randomName();
  const password = randomPassword();

  const { mailbox, provider } = await createMailbox(config.mail);
  log.info("mailbox.created", { email: mailbox.address, provider });

  let registration = null;
  let tokenSource = null;
  let attempt = 0;

  while (attempt < config.run.captchaRetries) {
    attempt += 1;
    const { token, source } = await acquireToken({
      config,
      root: config.stateRoot ?? config.root,
      sitekey: target.sitekey,
      pageUrl: target.registerUrl,
      pool,
    });
    tokenSource = source;
    log.info("captcha.token", { email: mailbox.address, source, attempt, length: token.length });

    registration = await target.client.register({ name, email: mailbox.address, password, turnstileToken: token });
    log.info("register.attempt", {
      email: mailbox.address,
      status: registration.status,
      ok: registration.ok,
      message: registration.message,
    });

    if (registration.ok) break;
    const captchaFailure = registration.status === 422 && /captcha/i.test(registration.message ?? "");
    if (!captchaFailure) break;
    if (source !== "capsolver" && attempt >= 1) break; // single-use manual tokens cannot be retried
    await sleep(3000 + Math.floor(Math.random() * 4000));
  }

  if (!registration?.ok) {
    if (registration?.waitlisted) {
      return { status: "waitlisted", email: mailbox.address, reason: registration.message ?? "daily pool full", startedAt };
    }
    const record = {
      email: mailbox.address,
      name,
      password,
      provider,
      status: "register_failed",
      reason: registration?.message ?? "no registration result",
      attempts: attempt,
      startedAt,
    };
    store.upsert(record);
    return record;
  }

  const record = {
    email: mailbox.address,
    name,
    password,
    provider,
    status: "registered",
    userId: registration.user?.id ?? null,
    apiToken: registration.token,
    emailVerifiedAt: registration.user?.email_verified_at ?? null,
    tokenSource,
    attempts: attempt,
    startedAt,
  };
  store.upsert(record);
  log.info("account.registered", { email: record.email, userId: record.userId });

  if (config.verify.enabled) {
    const wanted = (summary) => /gp-?tree|verify|confirm|welcome/i.test(`${summary.from} ${summary.subject}`);
    const mail = await mailbox.waitFor(wanted, { timeoutMs: config.verify.timeoutMs });
    if (mail) {
      log.info("mail.received", { email: mailbox.address, subject: mail.subject });
      const link = target.client.findVerificationLink(mail);
      if (link) {
        const visit = await target.client.visitVerification(link);
        log.info("mail.verified", { email: mailbox.address, status: visit.status });
        const after = await target.client.me(record.apiToken);
        record.emailVerifiedAt = after.ok
          ? after.user?.email_verified_at ?? (after.user?.email_verified ? new Date().toISOString() : null)
          : null;
      } else {
        log.warn("mail.no_link", { email: mailbox.address, subject: mail.subject });
      }
    } else {
      log.warn("mail.timeout", { email: mailbox.address, timeoutMs: config.verify.timeoutMs });
    }
  }

  const login = await target.client.login(record.email, record.password);
  record.loginVerified = login.ok && Boolean(login.token);
  record.status = record.loginVerified ? "active" : "login_failed";
  store.upsert(record);
  log.info("account.final", { email: record.email, status: record.status, loginVerified: record.loginVerified });
  return record;
}

export async function runBatch({ target, config, store, log, count, onAccount }) {
  const pool = new TokenPool(config.stateRoot ?? config.root);
  const results = [];
  const queue = Array.from({ length: count }, (_, index) => index);
  let fatal = null;

  const worker = async () => {
    while (queue.length > 0 && !fatal) {
      const job = queue.shift();
      const jobLog = log.child({ job });
      try {
        const result = await createOne({ target, config, store, pool, log: jobLog });
        results.push(result);
        onAccount?.(result);
        await sleep(config.run.paceMs);
      } catch (error) {
        if (/no Turnstile token|capsolver|mail.*apiKey|unknown (mail|captcha) provider|tempmail\.lol: API key/i.test(error.message)) {
          fatal = new FatalRunError(error.message);
          log.error("run.fatal", { job, error: error.message });
          break;
        }
        const record = { email: null, status: "error", reason: error.message, job, startedAt: new Date().toISOString() };
        results.push(record);
        log.error("job.error", { job, error: error.message });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(config.run.concurrency, count) }, worker));
  if (fatal) throw fatal;

  const summary = results.reduce((acc, row) => {
    acc[row.status] = (acc[row.status] ?? 0) + 1;
    return acc;
  }, {});
  return { requested: count, results, summary };
}

export function summarize(accounts) {
  const latest = new Map();
  for (const row of accounts) if (row.email) latest.set(row.email.toLowerCase(), row);
  return [...latest.values()];
}
