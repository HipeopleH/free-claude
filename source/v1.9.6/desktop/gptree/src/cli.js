#!/usr/bin/env node
// gp-signup — standalone signup automation app.
//
//   gp-signup plan [--count N]              preflight only, no signups
//   gp-signup run [--count N] [--concurrency N] [--name "X Y"] [--mail-provider p]
//   gp-signup list [--json out.json] [--csv out.csv]
//   gp-signup verify <email> | --all        re-login and refresh status
//   gp-signup tokens add <file|->           load manual Turnstile tokens
//   gp-signup providers                     mail + captcha + target matrix
//
// Tokens come from TURNSTILE_TOKEN, state/tokens.txt, or a configured solver.
// Accounts land in state/accounts.jsonl (append-only, latest line per email wins).

import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { loadConfig, redactedConfig } from "./config.js";
import { runBatch, resolveTarget, summarize } from "./runner.js";
import { AccountStore } from "./lib/store.js";
import { TokenPool, acquireToken } from "./captcha/index.js";
import { createLogger } from "./lib/log.js";
import { listProviders } from "./mail/index.js";
import { Blocklist } from "./mail/blocklist.js";
import { stateRoot } from "./lib/paths.js";
import { harvestToken } from "./browser/harvest.js";
import { appendFileSync, mkdirSync } from "node:fs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE = stateRoot(ROOT);
const execFileAsync = promisify(execFile);
const PROXY_CHECK_MARKER = "__GP_CODE__";

/**
 * A curl 200 against the preflight only proves the exit carries CONNECT. Public
 * exits get squatted constantly and start terminating TLS with their own CA;
 * Chrome then lands on chrome-error:// and the mint dies 25s later. Re-check the
 * register page itself, certificate included, immediately before the browser
 * launches, so a dead exit costs two seconds instead of a whole race.
 */
async function exitPageCheck(proxy, url) {
  const curl = process.platform === "win32" ? "curl.exe" : "curl";
  // Callers hand over either "1.2.3.4:80" or a full proxy URL. Keep the scheme
  // and any credentials: SimplyProxies only answers TLS to the proxy itself.
  const raw = String(proxy).trim();
  const proxyUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const { stdout } = await execFileAsync(
      curl,
      [
        "-sS", "--connect-timeout", "6", "--max-time", "20",
        "--proxy", proxyUrl,
        "-A", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
        "-w", `\n${PROXY_CHECK_MARKER}%{http_code}`,
        url,
      ],
      { timeout: 30_000, maxBuffer: 4_000_000 },
    );
    const at = stdout.lastIndexOf(PROXY_CHECK_MARKER);
    const body = at >= 0 ? stdout.slice(0, at) : stdout;
    const code = at >= 0 ? stdout.slice(at + PROXY_CHECK_MARKER.length).trim() : "";
    if (code !== "200") return { ok: false, detail: `HTTP ${code || "none"}` };
    if (!/cf-turnstile/i.test(body)) {
      return { ok: false, detail: "page came back without the Turnstile widget" };
    }
    return { ok: true, detail: `200, ${body.length} bytes` };
  } catch (error) {
    const raw = String(error?.stderr || error?.message || "curl failed").trim().split("\n")[0];
    return { ok: false, detail: raw.slice(0, 120) };
  }
}

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function num(value, name) {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`--${name} must be a positive integer`);
  return parsed;
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printTable(rows) {
  if (rows.length === 0) {
    process.stdout.write("(no accounts)\n");
    return;
  }
  const columns = ["email", "status", "loginVerified", "userId", "registeredAt"];
  const widths = columns.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length)));
  const line = (cells) => cells.map((cell, i) => String(cell).padEnd(widths[i])).join("  ");
  process.stdout.write(`${line(columns)}\n${widths.map((w) => "-".repeat(w)).join("  ")}\n`);
  for (const row of rows) process.stdout.write(`${line(columns.map((c) => row[c] ?? ""))}\n`);
}

async function main() {
  const [command = "help", ...rest] = process.argv.slice(2);
  const { flags, positionals } = parseArgs(rest);
  if (flags.proxy) process.env.GP_PROXY = String(flags.proxy);
  const log = createLogger({ level: flags.quiet ? "warn" : flags.verbose ? "debug" : "info" });

  if (command === "help" || flags.help) {
    process.stdout.write(
      [
        "gp-signup commands:",
        "  plan [--count N]                 preflight, providers, token supply",
        "  run  [--count N] [--concurrency N] [--name X] [--mail-provider p]",
        "  list [--json f] [--csv f]        latest state per account",
        "  verify <email> | --all           re-login, refresh status",
        "  token [--headless] [--offscreen] [--port 9222] [--timeout s] [--browser path]",
        "                                   launch a real browser, harvest the Turnstile token",
        "  tokens add <file|->              append manual Turnstile tokens",
        "  domains check <domain...>        disposable-blocklist lookup before spending a token",
        "  providers                        matrix of mail/captcha/target",
        "",
        "token sources, first match wins: TURNSTILE_TOKEN, state/tokens.txt, captcha.provider",
      ].join("\n") + "\n",
    );
    return;
  }

  const { config, configPath } = loadConfig(ROOT, flags.config ?? "config.json");
  config.root = ROOT;
  // Mutable files follow GP_STATE_DIR. The runner reads its token pool from
  // config.stateRoot, so a token minted into the redirected folder is used.
  config.stateRoot = STATE;
  const store = new AccountStore(STATE);

  if (command === "providers") {
    printJson({ mail: listProviders(), captcha: ["capsolver", "manual(token file/env)"], targets: ["gptree"] });
    return;
  }

  if (command === "tokens") {
    const pool = new TokenPool(STATE);
    if (positionals[0] === "add") {
      const source = positionals[1];
      if (!source) throw new Error("usage: gp-signup tokens add <file|->");
      const text = source === "-" ? readFileSync(0, "utf8") : readFileSync(resolve(process.cwd(), source), "utf8");
      const added = pool.add(text.split("\n"));
      printJson({ added, total: pool.count(), path: pool.path });
      return;
    }
    printJson({ total: pool.count(), path: pool.path });
    return;
  }

  if (command === "domains") {
    const names = positionals[0] === "check" ? positionals.slice(1) : positionals;
    if (names.length === 0) throw new Error("usage: gp-signup domains check <domain...>");
    const blocklist = new Blocklist(STATE);
    const rows = await blocklist.check(names);
    printJson({ checked: rows, listSize: blocklist.size, cached: blocklist.path ?? null });
    return;
  }

  const target = resolveTarget(flags.target ?? "gptree");

  if (command === "token") {
    const pool = new TokenPool(STATE);

    // The free route hands over an exit that answered a curl probe a minute
    // ago. Verify it still carries the real page before spending a browser.
    if (flags.proxy && !flags["no-check"]) {
      const check = await exitPageCheck(String(flags.proxy), target.registerUrl);
      if (!check.ok) {
        process.stderr.write(
          `${JSON.stringify({ error: `exit failed the page check: ${check.detail}` })}\n`,
        );
        process.exitCode = 1;
        return;
      }
      log.info("exit.check", check);
    }

    if (flags.solver) {
      const count = num(flags.count, "count") ?? 1;
      const tokens = [];
      for (let i = 0; i < count; i += 1) {
        const { token, source } = await acquireToken({
          config,
          root: ROOT,
          sitekey: target.sitekey,
          pageUrl: target.registerUrl,
          pool,
        });
        tokens.push({ chars: token.length, source });
        pool.add([token]);
        log.info("token.minted", { index: i + 1, chars: token.length, source });
      }
      printJson({ provider: config.captcha.provider, minted: tokens, total: pool.count(), path: pool.path });
      return;
    }

    const port = num(flags.port, "port") ?? 9222;
    const timeoutMs = (num(flags.timeout, "timeout") ?? 300) * 1000;
    if (flags.headless && flags.offscreen) throw new Error("--headless and --offscreen are mutually exclusive");
    const harvestLog = resolve(STATE, "state", "harvest.log");
    mkdirSync(dirname(harvestLog), { recursive: true });

    const result = await harvestToken({
      url: flags.url ?? target.registerUrl,
      port,
      headless: Boolean(flags.headless),
      offscreen: Boolean(flags.offscreen),
      stealth: !flags["no-stealth"],
      timeoutMs,
      failFastMs: flags["no-fail-fast"] ? 0 : (num(flags["fail-fast-ms"], "fail-fast-ms") ?? 15000),
      browserPath: flags.browser,
      proxy: flags.proxy,
      keepOpen: !flags.close,
      autoClick: !flags["no-click"],
      autoReload: Boolean(flags.auto),
      onTick: (tick) => {
        appendFileSync(harvestLog, `${JSON.stringify({ ts: new Date().toISOString(), ...tick })}\n`);
        process.stderr.write(`widget: ${tick.state} ${tick.holderText || tick.url}\n`);
      },
    });

    pool.add([result.token]);
    log.info("token.harvested", { chars: result.token.length, browser: result.browserVersion, port: result.port });
    printJson({
      token: result.token,
      chars: result.token.length,
      browser: result.browserVersion,
      savedTo: pool.path,
      profileDir: result.profileDir,
      log: harvestLog,
    });
    return;
  }

  if (command === "plan") {
    const preflight = await target.client.preflight();
    const count = num(flags.count, "count") ?? config.run.count;
    const pool = new TokenPool(STATE);
    const blocklist = new Blocklist(STATE);
    const domainCheck = await blocklist.check([config.mail.domain]);
    printJson({
      configPath,
      target: target.name,
      registerUrl: target.registerUrl,
      sitekey: target.sitekey,
      preflight,
      requested: count,
      mail: { provider: config.mail.provider, domain: config.mail.domain, domainBlocked: domainCheck[0]?.blocked ?? null },
      captcha: { provider: config.captcha.provider, hasKey: Boolean(config.captcha.apiKey), fileTokens: pool.count() },
      config: redactedConfig(config),
    });
    return;
  }

  if (command === "run") {
    const count = num(flags.count, "count") ?? config.run.count;
    config.run.concurrency = num(flags.concurrency, "concurrency") ?? config.run.concurrency;
    if (flags["mail-provider"]) config.mail.provider = flags["mail-provider"];
    if (flags.email) {
      config.mail.address = String(flags.email);
      if (!flags["mail-provider"]) config.mail.provider = "static";
      config.verify.enabled = config.mail.provider !== "static";
    }
    if (flags["email-domain"]) {
      const domain = String(flags["email-domain"]);
      if (domain === "temp.tf") {
        // temp.tf rents inboxes on outlook/hotmail/gmail; @temp.tf itself has no mailbox.
        config.mail.provider = "temp-tf";
        config.mail.address = null;
        config.mail.domain = null;
        config.verify.enabled = true;
      } else {
        config.mail.provider = "static";
        config.mail.address = null;
        config.mail.domain = domain;
        config.verify.enabled = false;
      }
    }
    if (flags.token) process.env.TURNSTILE_TOKEN = String(flags.token);
    if (flags["mail-domain"]) config.mail.domain = flags["mail-domain"];
    if (flags.pace) config.run.paceMs = num(flags.pace, "pace") * 1000;
    if (flags["no-verify"]) config.verify.enabled = false;

    const preflight = await target.client.preflight();
    log.info("preflight", preflight);
    if (preflight.slots === 0) throw new FatalPreflight("daily signup pool exhausted");

    const blocklist = new Blocklist(STATE);
    const domain = config.mail.provider === "static"
      ? (config.mail.address?.split("@")[1] ?? null)
      : config.mail.provider === "temp-tf"
        ? null
        : config.mail.domain;
    const [domainCheck] = await blocklist.check([domain].filter(Boolean));
    if (domainCheck?.blocked && !flags["force-domain"]) {
      throw new FatalPreflight(
        `mail domain ${domainCheck.domain} is on the disposable blocklist — the target will reject it after spending a token. Use a real mailbox domain or --force-domain.`,
      );
    }

    const overrides = {};
    if (flags.name) overrides.name = flags.name;

    const { results, summary } = await runBatch({ target, config, store, log, count, onAccount: (r) => log.info("job.done", { email: r.email, status: r.status }) });
    printJson({
      summary,
      accounts: results.map((r) => ({
        email: r.email,
        status: r.status,
        userId: r.userId ?? null,
        loginVerified: r.loginVerified ?? false,
        password: r.password ?? null,
        reason: r.reason ?? null,
      })),
      store: store.path,
    });
    if (!results.some((r) => r.status === "active")) process.exitCode = 2;
    return;
  }

  if (command === "list") {
    const rows = summarize(store.latest());
    if (flags.json) {
      printJson({ exported: store.exportJson(resolve(process.cwd(), flags.json)), count: rows.length });
      return;
    }
    if (flags.csv) {
      printJson({ exported: store.exportCsv(resolve(process.cwd(), flags.csv)), count: rows.length });
      return;
    }
    printTable(rows);
    return;
  }

  if (command === "verify") {
    const all = Boolean(flags.all);
    const email = positionals[0];
    if (!all && !email) throw new Error("usage: gp-signup verify <email> | --all");
    const rows = all ? store.latest() : [store.byEmail(email)].filter(Boolean);
    if (rows.length === 0) throw new Error("no such account in store");

    const out = [];
    for (const row of rows) {
      const login = await target.client.login(row.email, row.password);
      const record = {
        email: row.email,
        loginVerified: login.ok && Boolean(login.token),
        status: login.ok ? "active" : "login_failed",
        message: login.message ?? null,
        checkedAt: new Date().toISOString(),
      };
      if (login.ok && login.token) {
        const me = await target.client.me(login.token);
        record.user = me.ok ? me.user : null;
      }
      store.upsert({ ...row, ...record });
      out.push(record);
      log.info("verify", { email: row.email, status: record.status });
    }
    printJson({ verified: out });
    return;
  }

  throw new Error(`unknown command "${command}" (try: gp-signup help)`);
}

class FatalPreflight extends Error {}

main().catch((error) => {
  process.stderr.write(`${JSON.stringify({ error: error.message })}\n`);
  process.exitCode = 1;
});
