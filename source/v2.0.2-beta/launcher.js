"use strict";

/* freeclaude - the control center.

   This is not a second app. It is a panel inside the same chat window and it
   talks to the desktop host over the same loopback server. Saving a proxy
   exit, starting the lane, changing the port and reading the bridge log are
   real host calls, not links to another window. */

(function () {
  const L = {
    page: "setup",
    state: null,
    host: null,
    log: "",
    query: "",
    laneFilter: "all",
    loading: false,
    notice: "",
    noticeKind: "",
    crawlbasePoll: 0,
    bootstrapPoll: 0,
    closing: false,
    loadQueued: false,
    tools: null,
    openLogs: {},
    statusReport: "",
    statusReportAt: "",
    statusReportBusy: false,
    proxyMode: "",
    proxyTest: null,
    onemin: null,
    oneminPoll: 0,
    viktor: null,
    viktorPoll: 0,
    mailfarm: null,
    mailfarmPoll: 0,
    brightdata: null,
    setup: null,
    setupPoll: 0,
    repair: null,
  };

  const esc = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const icon = (name) => {
    const paths = {
      lanes: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M3.5 9h17M8 4.5v15"/>',
      mail: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3.8 7.2l8.2 6 8.2-6"/>',
      models: '<path d="M12 3.2l1.9 5.3 5.3 1.9-5.3 1.9L12 17.6l-1.9-5.3L4.8 10.4l5.3-1.9z"/>',
      help: '<circle cx="12" cy="12" r="9"/><path d="M9.6 9.2a2.6 2.6 0 1 1 3.8 2.3c-.9.5-1.4 1.1-1.4 2"/><path d="M12 16.7h.01"/>',
      tools: '<path d="M6 3.5v6a3 3 0 0 0 3 3h0a3 3 0 0 0 3-3v-6"/><path d="M9 12.5V20.5"/><path d="M15.5 3.5a3 3 0 0 1 3 3v3a3 3 0 0 1-3 3v8"/>',
      settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.6-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.6-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.6V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.6 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
      brain: '<path d="M9.5 4.5A2.5 2.5 0 0 0 7 7a2.5 2.5 0 0 0-1.5 4.5A2.5 2.5 0 0 0 7 16a2.5 2.5 0 0 0 2.5 2.5"/><path d="M14.5 4.5A2.5 2.5 0 0 1 17 7a2.5 2.5 0 0 1 1.5 4.5A2.5 2.5 0 0 1 17 16a2.5 2.5 0 0 1-2.5 2.5"/><path d="M12 4v15"/><path d="M9.5 8.5H12M12 12H9.5M14.5 10.5H12"/>',
      tree: '<rect x="9" y="3" width="6" height="4" rx="1.2"/><path d="M12 7v3"/><path d="M7 10H5.5A1.5 1.5 0 0 0 4 11.5V15"/><path d="M17 10h1.5A1.5 1.5 0 0 1 20 11.5V15"/><rect x="3" y="15" width="4" height="5" rx="1.2"/><rect x="17" y="15" width="4" height="5" rx="1.2"/><rect x="10" y="15" width="4" height="5" rx="1.2"/><path d="M12 10v5"/>',
      play: '<path d="M8 5.5v13l11-6.5z"/>',
      stop: '<rect x="7" y="7" width="10" height="10" rx="1.5"/>',
      refresh: '<path d="M20 11a8 8 0 1 0-2.3 6.3"/><path d="M20 4v7h-7"/>',
      external: '<path d="M14 4h6v6M20 4l-8.5 8.5"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
      chat: '<path d="M4 5.5h16v11H9l-5 4z"/>',
      copy: '<rect x="8" y="8" width="11" height="11" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>',
      back: '<path d="M15 5l-7 7 7 7"/>',
      proxy: '<path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/><path d="M9 12l2 2 4-4"/>',
      folder: '<path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
      power: '<path d="M12 3.5v8"/><path d="M7 6.2a8 8 0 1 0 10 0"/>',
      down: '<path d="M6 9.5l6 6 6-6"/>',
    };
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${paths[name] || ""}</svg>`;
  };

  const NAV = [
    { id: "setup", label: "Setup", icon: "power", group: "Start here" },
    { id: "lanes", label: "Proxy", icon: "lanes", group: "Settings" },
    { id: "onemin", label: "1min.ai", icon: "models", group: "Settings" },
    { id: "viktor", label: "Viktor", icon: "models", group: "Settings" },
    { id: "mailfarm", label: "MailFarm", icon: "mail", group: "Settings" },
    { id: "brightdata", label: "Bright Data", icon: "proxy", group: "Settings" },
    { id: "models", label: "Models", icon: "models", group: "Settings" },
    { id: "tools", label: "Tools", icon: "tools", group: "Settings" },
    { id: "settings", label: "Settings", icon: "settings", group: "Settings" },
    { id: "help", label: "Help", icon: "help", group: "Support" },
  ];

  const root = () => document.getElementById("launcher");
  const el = (id) => document.getElementById(id);
  const preview = () => Boolean(window.FREECLAUDE_PREVIEW);
  const host = () => L.host || null;

  function previewNote() {
    if (!preview()) return "";
    return `<div class="lnch-note preview-note">
      <b>Preview data</b>
      <span>The desktop host is not attached. These model names are a sample; start freeclaude desktop for the live model catalogue, account status and settings.</span>
    </div>`;
  }

  function notice() {
    if (!L.notice) return "";
    return `<div class="lnch-notice ${L.noticeKind || ""}">${esc(L.notice)}</div>`;
  }

  function laneState(lane) {
    if (!lane || !lane.up) return "bad";
    if (lane.failing) return "warn";
    return "ok";
  }

  function stateLabel(lane) {
    if (!lane) return "unknown";
    if (!lane.up) return "stopped";
    if (lane.failing) return `${lane.failing} failing`;
    return "running";
  }

  // Every lane the backend reports. The retired image lane never returns, so
  // this is just the keyed chat lanes.
  function focusLanes() {
    return (L.state?.lanes || []).filter((row) => row.id !== "puter" && row.id !== "capriole");
  }

  function lane() {
    return focusLanes()[0] || null;
  }

  function lanesUp() {
    const lanes = focusLanes();
    return { up: lanes.filter((row) => row.up).length, total: lanes.length, lanes };
  }

  // The host owns the lane process, so its state machine is the truth. The
  // /api/state probe can lag behind a fresh spawn by a second or two; never let
  // that look like "stopped" while the lane is visibly booting.
  function laneState() {
    // Several lanes share this panel now, so report the best of them: any
    // booting lane outranks a running one, and a running one outranks failure.
    const rows = focusLanes();
    if (rows.some((row) => row.state === "starting")) return "starting";
    if (rows.some((row) => row.state === "stopping")) return "stopping";
    if (rows.some((row) => row.up)) return "up";
    if (rows.some((row) => row.state === "failed")) return "failed";
    return "down";
  }

  function laneBooting() {
    return ["starting", "stopping"].includes(laneState());
  }

  function laneBadge() {
    const state = laneState();
    const up = focusLanes().some((row) => row.up);
    const name = "Accounts";
    if (state === "starting") return { up, dot: "warn", label: `${name} starting\u2026`, short: "starting\u2026" };
    if (state === "stopping") return { up, dot: "warn", label: `${name} stopping\u2026`, short: "stopping\u2026" };
    if (state === "failed") return { up, dot: "bad", label: `${name} stopped`, short: "stopped" };
    return up
      ? { up, dot: "ok", label: `${name} up`, short: "running" }
      : { up, dot: "bad", label: `${name} stopped`, short: "stopped" };
  }

  function laneError() {
    const row = focusLanes().find((lane) => lane.lastError) || {};
    return String(row.lastError || row.note || "");
  }

  function money(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "\u2014";
    if (n === 0) return "$0.00";
    if (n < 0.01) return `$${n.toFixed(4)}`;
    if (n < 0.1) return `$${n.toFixed(3).replace(/0$/, "")}`;
    return `$${n.toFixed(2)}`;
  }

  function repairCard() {
    const report = L.repair;
    const rows = report && Array.isArray(report.checks) && report.checks.length
      ? `<div class="lnch-paths">${report.checks.map((line) => `
          <div class="lnch-path">
            <span class="lnch-path-label">check</span>
            <span class="lnch-path-value">${esc(line)}</span>
          </div>`).join("")}</div>`
      : "";
    return `
      <div class="lnch-card pad wide">
        <div class="lnch-section-title first"><h2>Repair</h2><span>${report ? "last run" : "checks and fixes"}</span></div>
        <p class="lnch-help">Runs the account checks and fixes together: deletes dead Viktor accounts, refreshes 1min.ai API keys the bridge rejected, then makes sure the Viktor lane is running again when it has a usable account.</p>
        ${rows}
        <div class="lnch-actions-row" style="margin-top:10px">
          <button type="button" class="lnch-btn primary" data-action="repair" ${preview() ? "disabled" : ""}>${icon("refresh")}Fix all</button>
        </div>
      </div>`;
  }

  function countModels() {
    return liveFamilies().length;
  }

  function bridgePort() {
    return host()?.bridgePort || lane()?.port || 8799;
  }

  function baseUrl() {
    return host()?.bridgeBase || `http://127.0.0.1:${bridgePort()}/v1`;
  }

  function proxy() {
    return host()?.proxy || {
      mode: "direct",
      host: "",
      port: "",
      username: "",
      hasPassword: false,
      crawlbase: { host: "smartproxy.crawlbase.com", port: "8012", hasToken: false, tokenTail: "" },
      custom: { host: "", port: "", username: "", hasPassword: false, tls: false },
      rotateOnDead: true,
      rotateMode: "messages",
      configured: false,
      usingThisPc: true,
      free: { enabled: false, pool: 0, note: "" },
    };
  }

  function session() {
    return host()?.session || {};
  }

  function crawlbaseAuto() {
    return host()?.crawlbase || null;
  }

  function oneminAuto() {
    return host()?.oneminAuto || null;
  }

  function bootstrapInfo() {
    return host()?.bootstrap || null;
  }

  function family() {
    const families = L.state?.families || [];
    return families.find((row) => row.featured) || families[0] || null;
  }

  function modelKey() {
    return family()?.key || "YOUR_MODEL_ID";
  }

  /* ------------------------------------------------------------------ data */

  async function load() {
    if (L.loading) {
      // A page switch can land while the boot load is still running; ask for
      // one more pass instead of silently dropping the new page's data.
      L.loadQueued = true;
      return;
    }
    L.loading = true;
    try {
      const jobs = [
        {
          key: "state",
          run: () => fetch("/api/state", { cache: "no-store" })
            .then((res) => (res.ok ? res.json() : null))
            .catch(() => null),
        },
        {
          key: "host",
          run: () => fetch("/api/host", { cache: "no-store" })
            .then((res) => (res.ok ? res.json() : null))
            .catch(() => null),
        },
      ];
      if (L.page === "settings") {
        jobs.push({
          key: "log",
          run: () => fetch("/api/host/log?lines=180", { cache: "no-store" })
            .then((res) => (res.ok ? res.json() : null))
            .catch(() => null),
        });
      }
      if (L.page === "tools") {
        jobs.push({
          key: "tools",
          run: () => fetch("/api/tools", { cache: "no-store" })
            .then((res) => (res.ok ? res.json() : null))
            .catch(() => null),
        });
      }
      if (L.page === "onemin") {
        jobs.push({
          key: "onemin",
          run: () => fetch("/api/host/onemin", { cache: "no-store" })
            .then((res) => (res.ok ? res.json() : null))
            .catch(() => null),
        });
      }
      if (L.page === "viktor") {
        jobs.push({
          key: "viktor",
          run: () => fetch("/api/host/viktor", { cache: "no-store" })
            .then((res) => (res.ok ? res.json() : null))
            .catch(() => null),
        });
      }
      if (L.page === "mailfarm" || L.page === "setup") {
        jobs.push({
          key: "mailfarm",
          run: () => fetch("/api/host/mailfarm", { cache: "no-store" })
            .then((res) => (res.ok ? res.json() : null))
            .catch(() => null),
        });
      }
      if (L.page === "brightdata") {
        jobs.push({
          key: "brightdata",
          run: () => fetch("/api/host/brightdata", { cache: "no-store" })
            .then((res) => (res.ok ? res.json() : null))
            .catch(() => null),
        });
      }
      if (L.page === "setup") {
        jobs.push({
          key: "setup",
          run: () => fetch("/api/host/setup", { cache: "no-store" })
            .then((res) => (res.ok ? res.json() : null))
            .catch(() => null),
        });
      }
      await Promise.all(
        jobs.map(async (job) => {
          const value = await job.run();
          if (!value) return null;
          if (job.key === "state") L.state = value;
          else if (job.key === "host" && value.ok) L.host = value;
          else if (job.key === "log" && value.ok) L.log = value.text || "";
          else if (job.key === "tools" && value.ok) L.tools = value;
              else if (job.key === "onemin" && value.ok) L.onemin = value.onemin || null;
          else if (job.key === "viktor" && value.ok) L.viktor = value.viktor || null;
          else if (job.key === "mailfarm" && value.ok) L.mailfarm = value.mailfarm || null;
          else if (job.key === "brightdata" && value.ok) L.brightdata = value.brightdata || null;
          else if (job.key === "setup" && value.ok) L.setup = value.setup || null;
          // Show the host as soon as it answers; /api/state can be slower and
          // must not leave the proxy page on its built-in default.
          if (job.key === "host") render();
          return value;
        }),
      );
    } finally {
      L.loading = false;
      render();
      if (L.page === "lanes" && L.host?.crawlbase?.running) pollCrawlbase();
      if ((L.page === "settings" || L.page === "onemin") && (
        L.host?.bootstrap?.running ||
        L.host?.oneminAuto?.creating ||
        L.host?.oneminAuto?.startup?.status === "creating" ||
        L.host?.viktorAuto?.running ||
        L.host?.crawlbase?.running
      )) pollSettings();
      if (L.loadQueued) {
        L.loadQueued = false;
        load();
      } else if (L.setup?.running) {
        if (!L.setupPoll) pollSetup();
      }
      const mfJob = L.mailfarm?.job;
      if (L.page === "mailfarm" && mfJob
          && ["queued", "running"].includes(String(mfJob.status || ""))
          && !L.mailfarmPoll) {
        pollMailfarm();
      }
    }
  }

  function pollCrawlbase() {
    if (L.crawlbasePoll) return;
    const tick = async () => {
      L.crawlbasePoll = 0;
      if (L.page !== "lanes" || !L.host?.crawlbase?.running) {
        render();
        return;
      }
      await load();
      if (L.host?.crawlbase?.running && !L.crawlbasePoll) {
        L.crawlbasePoll = setTimeout(tick, 3500);
      }
    };
    L.crawlbasePoll = setTimeout(tick, 2500);
  }

  function pollSettings() {
    if (L.bootstrapPoll) return;
    const tick = async () => {
      L.bootstrapPoll = 0;
      if (L.page !== "settings" && L.page !== "onemin") {
        render();
        return;
      }
      await load();
      const info = L.host || {};
      const busyNow = Boolean(
        info.bootstrap?.running ||
        info.oneminAuto?.creating ||
        info.oneminAuto?.startup?.status === "creating" ||
        info.viktorAuto?.running ||
        info.crawlbase?.running,
      );
      if (busyNow && !L.bootstrapPoll) {
        L.bootstrapPoll = setTimeout(tick, 3500);
      }
    };
    L.bootstrapPoll = setTimeout(tick, 2500);
  }

  async function loadLog() {
    try {
      const response = await fetch("/api/host/log?lines=180", { cache: "no-store" });
      if (!response.ok) throw new Error("The log is not available yet.");
      const data = await response.json();
      L.log = data.text || "";
      L.notice = L.log ? "Log refreshed." : "The bridge has not written a log yet.";
      L.noticeKind = "";
    } catch (error) {
      L.notice = error.message || "Could not read the log.";
      L.noticeKind = "bad";
    }
    render();
  }

  async function post(path, body) {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data?.error?.message || data?.message || "That did not work.");
    }
    return data;
  }

  async function busy(button, label, fn) {
    const old = button ? button.innerHTML : "";
    if (button) {
      button.disabled = true;
      button.innerHTML = `<span class="lnch-spinner" aria-hidden="true"></span><span>${esc(label)}</span>`;
    }
    try {
      await fn();
    } catch (error) {
      L.notice = error.message || "That did not work.";
      L.noticeKind = "bad";
      render();
    } finally {
      if (button && button.isConnected) {
        button.disabled = false;
        button.innerHTML = old;
      }
    }
  }

  async function copyText(text, button) {
    let copied = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) {
      // Clipboard permissions are uneven in app windows. The old execCommand
      // path still works from a real click and keeps the Copy buttons honest.
      try {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.top = "-1000px";
        document.body.appendChild(area);
        area.select();
        copied = document.execCommand("copy");
        area.remove();
      } catch {
        copied = false;
      }
    }
    if (copied) {
      if (button) {
        const was = button.textContent;
        button.textContent = "Copied";
        setTimeout(() => { if (button.isConnected) button.textContent = was; }, 1400);
      }
    } else {
      L.notice = "The clipboard was blocked. The value is still on screen.";
      L.noticeKind = "bad";
      render();
    }
  }

  /* ----------------------------------------------------------------- pages */

  const PROXY_ROUTES = [
    { id: "direct", label: "Direct", short: "this PC" },
    { id: "pool", label: "Proxy list", short: "free list" },
    { id: "crawlbase", label: "Crawlbase", short: "Crawlbase" },
    { id: "custom", label: "Custom", short: "custom" },
  ];

  function proxyRoute(mode) {
    return PROXY_ROUTES.find((row) => row.id === mode) || PROXY_ROUTES[0];
  }

  function pageSetup() {
    const info = L.setup || host()?.setup || null;
    const status = String(info?.status || "idle");
    const running = Boolean(info?.running);
    const ready = Boolean(info?.ready);
    const steps = Array.isArray(info?.steps) ? info.steps : [];
    const routeMode = String(proxy()?.mode || "direct");
    const routeLabel = proxyRoute(routeMode).label;
    const blocked = status === "blocked" || Boolean(info?.blocked);
    const blockedAt = String(info?.blockedAt || "");
    const blockers = Array.isArray(info?.blockers) ? info.blockers.filter(Boolean) : [];
    const statusText =
      running ? "setting up\u2026"
      : blocked ? "paused for your input"
      : status === "done" ? "ready"
      : status === "failed" ? "needs attention"
      : status === "stopped" ? "stopped" : "not started";
    const doneCount = steps.filter((step) => step.status === "done" || step.status === "warn").length;
    const primaryLabel = running ? "Setting up\u2026" : blocked ? "Retry setup" : "Set everything up";
    const mf = L.mailfarm || {};
    const hasVoid = Boolean(mf.hasVoidcaptcha || mf.dynv6?.hasVoidcaptcha);
    const voidPanel = blocked && blockedAt === "mailfarm"
      ? `<form id="setup-voidcaptcha-form" autocomplete="off" style="margin-top:12px;padding:12px;border:1px solid var(--line);border-radius:12px">
          <div class="lnch-section-title first" style="margin-top:0"><h2>VoidCaptcha API key</h2><span>${hasVoid ? "saved" : "required"}</span></div>
          <p class="lnch-help">MailFarm needs a VoidCaptcha API key to register or refresh its own dynv6 account before it can mint a live *.dynv6.net domain for 1min.ai signup and Viktor mail. Paste the key, save it, and setup continues from the MailFarm step. No dynv6, MailFarm or Forward Email credentials are needed from you.</p>
          <div class="lnch-field">
            <label for="setup-voidcaptcha">VoidCaptcha API key</label>
            <input class="lnch-input" id="setup-voidcaptcha" type="password" placeholder="${hasVoid ? "Saved \u2014 type a new key to replace it" : "Paste a VoidCaptcha API key"}" spellcheck="false" ${preview() ? "disabled" : ""} />
          </div>
          <div class="lnch-actions-row" style="margin-top:10px">
            <button type="button" class="lnch-btn primary" data-action="setup-save-voidcaptcha" ${preview() ? "disabled" : ""}>${icon("play")}Save key and continue setup</button>
            <button type="button" class="lnch-btn ghost" data-action="goto-mailfarm" ${preview() ? "disabled" : ""}>${icon("external")}MailFarm page</button>
          </div>
        </form>`
      : "";
    const lanes = focusLanes();
    const cbState = crawlbaseAuto() || {};
    const cbPrompt = String(cbState.prompt || (cbState.needsToken
      ? "The saved Crawlbase token stopped working and was deleted. Generate a new token to use the Crawlbase route."
      : ""));

    const stepRows = steps.length
      ? steps.map((step, index) => {
          const state = String(step.status || "pending");
          const marker =
            state === "done" ? "\u2713"
            : state === "active" ? "\u2026"
            : state === "warn" || state === "blocked" ? "!"
            : state === "failed" ? "\u00d7"
            : String(index + 1);
          return `
            <div class="lnch-step ${state === "blocked" ? "warn" : esc(state)}">
              <span class="lnch-step-num">${marker}</span>
              <div class="lnch-step-main">
                <b>${esc(step.label)}</b>
                <small>${esc(step.detail || step.hint || "")}</small>
              </div>
            </div>`;
        }).join("")
      : `<p class="lnch-help">The desktop host is not attached, so setup cannot run.</p>`;

    return `
      <div class="lnch-settings">
        <div class="lnch-card pad wide lnch-wizard">
          <div class="lnch-section-title first"><h2>Set up freeclaude</h2><span>${esc(statusText)}</span></div>
          <p class="lnch-help">One guided run, in order: check the optional Proxy route (Direct is the recommended default; use your own VPN on Direct if needed), set up MailFarm (VoidCaptcha, its own dynv6 account/key and a live *.dynv6.net domain), create a 1min.ai account with a fresh MailFarm address, create a Viktor account (always direct, never proxied), then check saved accounts and services. No proxy account is required. Setup pauses at MailFarm until a VoidCaptcha key is saved. Press the button again any time; it only finishes what is missing.</p>
          <div class="lnch-lane-meta">
            <span class="lnch-tag ${running || ready ? "" : "bad"}">${esc(statusText)}</span>
            <span class="lnch-tag">${doneCount} of ${steps.length || 5} steps</span>
            <span class="lnch-tag">${esc(routeLabel)} route (not used by Viktor)</span>
          </div>
          ${ready ? `<div class="lnch-note" style="margin-top:12px"><b>Ready</b><br><span>${esc(info?.note || "The accounts and the services are ready.")}</span></div>` : ""}
          ${blocked ? `<div class="lnch-note" style="margin-top:12px"><b>Setup paused${blockedAt ? ` at ${esc(blockedAt)}` : ""}</b><br><span>${esc(blockers.join(" ") || info?.note || "Setup needs something from you before it can continue.")}</span></div>` : ""}
          ${info?.note && !ready && !blocked ? `<p class="lnch-help${status === "failed" ? " bad" : ""}" style="margin-top:10px">${esc(info.note)}</p>` : ""}
          ${voidPanel}
          ${info?.lastError && status === "failed" && info.lastError !== info.note ? `<p class="lnch-help bad" style="margin-top:10px">${esc(info.lastError)}</p>` : ""}
          ${cbPrompt ? `<div class="lnch-note" style="margin-top:12px;border-color:var(--bad,#d14343)"><b>Crawlbase token deleted</b><br><span>${esc(cbPrompt)}</span></div>
          <div class="lnch-actions-row" style="margin-top:8px"><button type="button" class="lnch-btn" data-action="crawlbase-get" ${preview() ? "disabled" : ""}>${icon("refresh")}Generate new token</button></div>` : ""}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn primary" data-action="setup-start" ${preview() || running ? "disabled" : ""}>${icon("play")}${esc(primaryLabel)}</button>
            <button type="button" class="lnch-btn" data-action="setup-stop" ${preview() || !running ? "disabled" : ""}>${icon("stop")}Stop</button>
            <button type="button" class="lnch-btn ghost" data-action="refresh" ${preview() ? "disabled" : ""}>${icon("refresh")}Refresh</button>
          </div>
          <p class="lnch-help" style="margin-top:10px">MailFarm, 1min.ai and Viktor signup can take a couple of minutes each because they open a real browser and wait for email. Setup pauses at the MailFarm step until a VoidCaptcha key is saved. A failing Crawlbase/Custom route is switched to Direct automatically; Viktor never uses a proxy. You can close this panel; the host keeps working in the background.</p>
        </div>

        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>What setup does</h2><span>${running ? "in progress" : ready ? "complete" : "in this order"}</span></div>
          ${stepRows}
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Accounts</h2><span>saved in this app</span></div>
          ${lanes.map((row) => `
            <div class="lnch-path">
              <span class="lnch-path-label">${esc(row.label || row.id)}</span>
              <span class="lnch-path-value">${row.up ? "running" : "stopped"}${row.accounts === undefined ? "" : ` \u00b7 ${esc(row.accounts)} account${Number(row.accounts) === 1 ? "" : "s"}`}</span>
            </div>`).join("") || '<p class="lnch-help">The desktop host is not attached.</p>'}
          <p class="lnch-help" style="margin-top:10px">Crawlbase is a proxy route only, never a model provider. 1min.ai accounts are managed on the 1min.ai page, MailFarm on its own page and Viktor on the Viktor page.</p>
        </div>

        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Run log</h2><span>${running ? "live output" : "last run"}</span></div>
          <details class="lnch-runlog" data-log="setup"${L.openLogs.setup ? " open" : ""}>
            <summary><span>Show setup log</span><span>${running ? "updating\u2026" : steps.length ? "saved" : "empty"}</span></summary>
            <pre class="lnch-log">${esc(info?.log || "Setup has not run yet.")}</pre>
          </details>
        </div>
      </div>
    `;
  }

  function pageProxy() {
    const row = lane();
    const badge = laneBadge();
    const error = laneError();
    const models = host()?.models || (row?.models || []).length || 0;
    const cap = proxy();
    const stats = session();
    const savedMode = String(cap.mode || "direct");
    if (L.proxySavedMode !== savedMode) {
      L.proxySavedMode = savedMode;
      if (L.proxyMode && L.proxyMode !== savedMode) L.proxyMode = "";
    }
    const mode = String(L.proxyMode || savedMode);
    const route = proxyRoute(mode);
    const custom = cap.custom || {};
    const cb = cap.crawlbase || {};
    const cbAuto = crawlbaseAuto() || {};
    const cbStatus = String(cbAuto.status || "idle");
    const cbRunning = Boolean(cbAuto.running || cbStatus === "working" || cbStatus === "stopping");
    const cbStatusLabel = {
      ready: "Token ready",
      done: "Token saved",
      needs_token: "Needs a new token",
      working: "Getting token\u2026",
      stopping: "Stopping\u2026",
      failed: "Needs a retry",
      cooldown: "Paused",
      standby: "Standby",
      idle: "Not started",
    }[cbStatus] || cbStatus;
    const cbProgress = Array.isArray(cbAuto.progress) ? cbAuto.progress.slice(-3) : [];
    const cbNeedsToken = Boolean(cbAuto.needsToken || cb.tokenRejected || cb.needsToken);
    const cbPrompt = String(cbAuto.prompt || (cbNeedsToken
      ? "The saved Crawlbase token stopped working and was deleted. Generate a new token to use the Crawlbase route."
      : ""));
    const cbNote = String(cbAuto.note || (cb.hasToken
      ? `A Crawlbase token is saved (ending ${cb.tokenTail || "****"}).`
      : "No Crawlbase token yet. Get one automatically, or paste a token below."));
    const cbError = String(cbAuto.lastError || "");
    const cbCooldown = Number(cbAuto.cooldownSeconds) || 0;
    const cbAutoPanel = `
      <div class="lnch-auto" style="margin-top:12px;padding:12px;border:1px solid var(--line);border-radius:12px">
        <div class="lnch-section-title first" style="margin-top:0">
          <h2>Automatic token</h2>
          <span class="lnch-tag ${cbStatus === "ready" || cbStatus === "done" ? "" : cbStatus === "failed" || cbStatus === "needs_token" ? "bad" : ""}">${esc(cbStatusLabel)}</span>
        </div>
        <p class="lnch-help" id="px-cb-auto-note">${esc(cbNote)}</p>
        ${cbPrompt ? `<p class="lnch-help bad" id="px-cb-auto-prompt"><b>Token deleted \u2014 regenerate it.</b> ${esc(cbPrompt)}</p>` : ""}
        ${cbProgress.length ? `<p class="lnch-help" id="px-cb-auto-progress">${esc(cbProgress.join(" \u00b7 "))}</p>` : ""}
        ${cbError ? `<p class="lnch-help bad" id="px-cb-auto-error">${esc(cbError)}</p>` : ""}
        <div class="lnch-actions-row">
          <button type="button" class="lnch-btn" data-action="crawlbase-get" ${preview() || cbRunning ? "disabled" : ""}>${cbRunning ? `<span class="lnch-spinner" aria-hidden="true"></span>${esc(cbStatusLabel)}` : `${icon("refresh")}${cbNeedsToken ? "Generate new token" : cb.hasToken ? "Replace token automatically" : "Get token automatically"}`}</button>
          ${cbRunning ? `<button type="button" class="lnch-btn ghost" data-action="crawlbase-cancel">Stop</button>` : ""}
        </div>
        <p class="lnch-help">Mints a throwaway temp.tf Outlook/Hotmail address, signs up in a local browser and saves the tested token encrypted.${cbCooldown > 0 ? ` Next automatic try in ${cbCooldown}s.` : ""}</p>
      </div>`;
    const test = L.proxyTest && L.proxyTest.mode === mode ? L.proxyTest : null;
    const tags = [
      `<span class="lnch-tag ${badge.dot === "ok" ? "" : "bad"}">${esc(badge.short)}</span>`,
      `<span class="lnch-tag">${models} model${models === 1 ? "" : "s"}</span>`,
    ].join("");
    const routeHelp =
      mode === "direct"
        ? "Uses this PC\u2019s own internet connection. Nothing sits in the middle."
        : mode === "pool"
          ? "Downloads public proxy lists and picks an exit for each new signup. The list rotates as entries fail."
          : mode === "crawlbase"
            ? "Crawlbase Smart AI Proxy supplies a rotating exit IP. The token is the proxy username with a blank password."
            : "Your own proxy endpoint for a residential or ISP proxy with a username and password.";
    const directPanel = `
      <div class="lnch-facts" style="margin-top:12px">
        <div><b>No saved exit</b><span>Chat requests and 1min.ai signups leave from this machine. Some providers rate-limit shared addresses: use your own VPN on Windows if that happens. Viktor always goes direct, whatever is selected here.</span></div>
      </div>`;
    const poolPanel = `
      <div class="lnch-facts" style="margin-top:12px">
        <div><b>Free proxy list</b><span>${Number(cap.free?.pool) ? `${Number(cap.free.pool)} entries loaded.` : "The list is downloaded when an account starts."}</span></div>
      </div>`;
    const crawlbasePanel = `
      ${cbAutoPanel}
      <form id="proxy-form" autocomplete="off" style="margin-top:12px">
        <div class="lnch-field">
          <label for="px-cb-token">Crawlbase Smart AI Proxy token</label>
          <div class="lnch-token-row">
            <input class="lnch-input" id="px-cb-token" type="password" value="" placeholder="${cb.hasToken ? `Saved \u2014 ending ${esc(cb.tokenTail || "****")}; leave blank to keep it` : "Paste the token from the Crawlbase dashboard"}" ${preview() ? "disabled" : ""} />
            <button type="button" class="lnch-btn ghost" data-action="toggle-token" data-target="px-cb-token" ${preview() ? "disabled" : ""}>Show</button>
          </div>
          <p>The token is sent as the proxy username with an empty password. Rotate it in Crawlbase if it was ever shared.</p>
        </div>
        <div class="lnch-grid-fields">
          <div class="lnch-field">
            <label for="px-cb-host">Proxy host</label>
            <input class="lnch-input" id="px-cb-host" type="text" value="${esc(cb.host || "smartproxy.crawlbase.com")}" placeholder="smartproxy.crawlbase.com" spellcheck="false" ${preview() ? "disabled" : ""} />
          </div>
          <div class="lnch-field">
            <label for="px-cb-port">Port</label>
            <input class="lnch-input" id="px-cb-port" type="text" inputmode="numeric" value="${esc(cb.port || "8012")}" placeholder="8012" ${preview() ? "disabled" : ""} />
          </div>
        </div>
        <p class="lnch-help">Crawlbase re-signs HTTPS with its own certificate; the app trusts it for this route and the local 1min.ai browser. The token is stored with Windows DPAPI for this account.</p>
      </form>`;
    const customPanel = `
      <form id="proxy-form" autocomplete="off">
        <div class="lnch-grid-fields">
          <div class="lnch-field">
            <label for="px-host">Host</label>
            <input class="lnch-input" id="px-host" type="text" value="${esc(custom.host)}" placeholder="proxy.example.com" ${preview() ? "disabled" : ""} />
          </div>
          <div class="lnch-field">
            <label for="px-port">Port</label>
            <input class="lnch-input" id="px-port" type="text" inputmode="numeric" value="${esc(custom.port)}" placeholder="8080" ${preview() ? "disabled" : ""} />
          </div>
        </div>
        <div class="lnch-field">
          <label for="px-username">Username</label>
          <input class="lnch-input" id="px-username" type="text" value="${esc(custom.username)}" placeholder="proxy username" ${preview() ? "disabled" : ""} />
        </div>
        <div class="lnch-field">
          <label for="px-password">Password</label>
          <input class="lnch-input" id="px-password" type="password" value="" placeholder="${custom.hasPassword ? "Saved \u2014 leave blank to keep it" : "proxy password"}" ${preview() ? "disabled" : ""} />
        </div>
        <label class="lnch-check">
          <input type="checkbox" id="px-tls" ${custom.tls ? "checked" : ""} ${preview() ? "disabled" : ""} />
          <span>TLS to the proxy (HTTPS proxy endpoint)</span>
        </label>
        <label class="lnch-check">
          <input type="checkbox" id="px-rotate" ${cap.rotateOnDead ? "checked" : ""} ${preview() ? "disabled" : ""} />
          <span>Rotate to a new IP when an exit dies</span>
        </label>
        <p class="lnch-help">The password is stored with Windows DPAPI for this account. IP-only proxies without a username and password are not supported. One route serves every account.</p>
      </form>
    `;

    return `
      <div class="lnch-settings">
        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Proxy route</h2><span>${esc(route.short)}</span></div>
          <div class="lnch-filter lnch-route" id="px-route" role="group" aria-label="Proxy route">
            ${PROXY_ROUTES.map((item) => `<button type="button" data-route="${item.id}" class="${mode === item.id ? "active" : ""}" ${preview() ? "disabled" : ""}>${item.label}</button>`).join("")}
          </div>
          <p class="lnch-help">${routeHelp}</p>
          <div class="lnch-note" style="margin-top:10px"><b>Recommended: Direct + your own VPN</b><br><span>The Proxy page is optional and is used only by chat requests and the 1min.ai browser. <b>Viktor never uses a proxy</b> — its signup and chat lane always connect directly from this PC. If Viktor or 1min.ai is refused or rate-limited, turn on your own VPN in Windows (or your router) and keep this page on Direct. Crawlbase, the free Proxy list and Custom exits stay available below.</span></div>
          ${mode === "direct" ? directPanel : ""}
          ${mode === "pool" ? poolPanel : ""}
          ${mode === "crawlbase" ? crawlbasePanel : ""}
          ${mode === "custom" ? customPanel : ""}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn primary" data-action="save-proxy" ${preview() ? "disabled" : ""}>${icon("copy")}Save route</button>
            <button type="button" class="lnch-btn" data-action="test-route" ${preview() ? "disabled" : ""}>Test route</button>
            <button type="button" class="lnch-btn ghost" data-action="clear-proxy" ${preview() || (mode === "direct" && savedMode === "direct" && !cap.crawlbase?.hasToken && !cap.hasPassword) ? "disabled" : ""}>Clear</button>
          </div>
          <span class="lnch-help ${test?.kind || ""}" id="px-test-result">${test ? esc(test.text) : ""}</span>
          <p class="lnch-help">Saved with Windows DPAPI. One route serves chat requests and the 1min.ai browser (when Bright Data is switched off). Viktor never uses this route, so a proxy can never break Viktor signup. Direct + your own VPN is the recommended setup.</p>
          <p class="lnch-help" style="margin-top:6px">No proxy account is required. Crawlbase is optional; if a saved Crawlbase or Custom route fails its test during Setup, Setup switches back to Direct automatically and keeps your saved credentials.</p>
        </div>
        ${repairCard()}
      </div>

      <div class="lnch-section-title"><h2>Get a proxy</h2><span>opens in your browser</span></div>
      <div class="lnch-card pad">
        <div class="lnch-facts">
          <div><b>Crawlbase</b><span>Smart AI Proxy with rotating exit IPs. Pick Crawlbase above and paste your token: the username is the token and the password is blank. Default endpoint smartproxy.crawlbase.com:8012. Its plans may be partly datacenter and it intercepts TLS, which the app handles for this route.</span></div>
          <div><b>Shared route</b><span>Chat requests and the 1min.ai tab read this saved route: local Chromium leaves through this exit unless Bright Data is switched on for 1min.ai. Viktor never uses it and stays direct.</span></div>
          <div><b>Free list</b><span>The Proxy list route needs no account. It downloads public proxies and picks an exit per signup; expect many dead entries.</span></div>
        </div>
        <p class="lnch-help">Some providers refuse proxy ranges. If a signup stops with a proxy refusal, switch route and retry; the panel names the exact reason.</p>
        <div class="lnch-actions-row" style="margin-top:12px">
          <a class="lnch-btn" href="https://crawlbase.com/" target="_blank" rel="noreferrer">${icon("external")}Open Crawlbase</a>
        </div>
      </div>

      <div class="lnch-section-title"><h2>How the route is used</h2><span>chat and 1min.ai only; never Viktor</span></div>
      <div class="lnch-card pad">
        <div class="lnch-facts">
          <div><b>One saved route</b><span>The chat bridge and the local 1min.ai browser read the route above. Bright Data on its own tab is the only alternative, and it is used for 1min.ai only when its switch is on.</span></div>
          ${mode === "crawlbase"
            ? '<div><b>Rotating exit</b><span>Crawlbase rotates the exit IP for you; the app connects through one endpoint each time.</span></div>'
            : mode === "pool"
              ? '<div><b>Shared exits</b><span>The app picks a different public proxy for each new session. They are free, shared and often unreliable.</span></div>'
              : mode === "custom"
                ? '<div><b>Your exit</b><span>The app uses the host and credentials you saved and rotates only when that exit dies.</span></div>'
                : '<div><b>This PC\u2019s IP</b><span>No third party sits in the middle. Providers see this machine\u2019s address and may rate-limit it.</span></div>'}
          <div><b>Encrypted at rest</b><span>Tokens and passwords are sealed with Windows DPAPI for this account.</span></div>
        </div>
      </div>
    `;
  }

  function modelLanes() {
    const lanes = (L.state?.lanes || [])
      .filter((row) => row.id !== "puter")
      .map((row) => ({ id: row.id, label: row.label || row.id }));
    return lanes;
  }

  /* Lanes name the same model differently. Normalise each name to one key so
     the Models page does not show the same family twice. */
  function modelKey(value) {
    return String(value)
      .toLowerCase()
      .replace(/^\s*claude[\s_-]+/, "")
      .replace(/[^a-z0-9]+/g, "");
  }

  function modelName(value) {
    const raw = String(value || "");
    if (!/^claude[-_]/i.test(raw)) return raw;
    const parts = raw.replace(/^claude[-_]/i, "").split(/[-_]+/).filter(Boolean);
    if (parts.length < 2 || !/^[a-z]+$/i.test(parts[0]) || !parts.slice(1).every((part) => /^\d+$/.test(part))) {
      return raw;
    }
    const word = parts.shift();
    return `Claude ${word[0].toUpperCase()}${word.slice(1).toLowerCase()} ${parts.join(".")}`;
  }

  function modelNameRank(value) {
    if (/^claude\s/i.test(value)) return 3;
    if (/^[a-z0-9._-]+$/.test(value) && value.includes("-")) return 1;
    return 2;
  }

  function modelProvider(value) {
    const provider = String(value || "");
    return provider.toLowerCase() === "claude_code" ? "Anthropic" : provider;
  }

  /* The Models page is built from every lane's live /v1/models catalogue,
     not from the chat picker's filtered list. */
  function liveFamilies() {
    const map = new Map();
    const add = (laneId, rows) => {
      for (const item of rows || []) {
        if (!item || typeof item !== "object") continue;
        const id = String(item.id || item.model || "").trim();
        if (!id) continue;
        const rawName = String(item.name || id);
        const plainName = rawName.replace(/\s+(thinking|fast)$/i, "").trim() || rawName;
        const name = modelName(plainName);
        const key = modelKey(plainName) || modelKey(name) || id.toLowerCase();
        let slot = map.get(key);
        if (!slot) {
          slot = {
            key,
            name,
            provider: "",
            description: "",
            context: 0,
            lanes: [],
            available: false,
            reason: "",
          };
          map.set(key, slot);
        } else if (modelNameRank(name) > modelNameRank(slot.name)) {
          slot.name = name;
        }
        if (!slot.provider) slot.provider = modelProvider(item.provider || item.vendor || item.owned_by);
        if (!slot.description) slot.description = String(item.description || "");
        slot.context = Math.max(slot.context, Number(item.context_window || item.context || 0));
        if (item.available !== false) slot.available = true;
        else if (!slot.reason) slot.reason = String(item.unavailable_reason || item.reason || "");
        if (!slot.lanes.includes(laneId)) slot.lanes.push(laneId);
      }
    };
    for (const row of L.state?.lanes || []) {
      if (row.id !== "puter") add(row.id, row.models);
    }
    return [...map.values()]
      .map((slot) => ({ ...slot, provider: slot.provider || "Unknown", modeList: [] }))
      .sort((a, b) =>
        (a.available === b.available ? 0 : a.available ? -1 : 1) ||
        a.provider.localeCompare(b.provider) ||
        a.name.localeCompare(b.name),
      );
  }

  function pageModels() {
    const lanes = modelLanes();
    const query = String(L.query || "").trim().toLowerCase();
    const families = liveFamilies()
      .filter((row) => {
        if (L.laneFilter !== "all" && !(row.lanes || []).includes(L.laneFilter)) return false;
        if (!query) return true;
        const hay = `${row.name} ${row.provider} ${row.description || ""} ${(row.lanes || []).join(" ")}`.toLowerCase();
        return query.split(/\s+/).every((word) => hay.includes(word));
      });
    const filterLabel = L.laneFilter === "all"
      ? "every live account"
      : (lanes.find((row) => row.id === L.laneFilter)?.label || L.laneFilter);
    const grouped = [];
    const byProvider = new Map();
    for (const row of families) {
      const provider = String(row.provider || "Other").trim() || "Other";
      const key = provider.toLowerCase();
      let group = byProvider.get(key);
      if (!group) {
        group = { provider, rows: [] };
        byProvider.set(key, group);
        grouped.push(group);
      }
      group.rows.push(row);
    }

    return `
      <div class="lnch-toolbar">
        <input class="lnch-search" id="lnch-search" type="text" placeholder="Search models" value="${esc(L.query)}" autocomplete="off" />
        <div class="lnch-filter" id="lnch-filter">
          <button type="button" data-filter="all" class="${L.laneFilter === "all" ? "active" : ""}">All</button>
          ${lanes.map((row) => `<button type="button" data-filter="${esc(row.id)}" class="${L.laneFilter === row.id ? "active" : ""}">${esc(row.label)}</button>`).join("")}
        </div>
      </div>
      <div class="lnch-section-title first"><h2>${families.length} model famil${families.length === 1 ? "y" : "ies"}</h2><span>${esc(filterLabel)}</span></div>
      <div class="lnch-models">
        ${grouped.map((group) => `
          <div class="lnch-model-group">
            <div class="lnch-group-head"><span>${esc(group.provider)}</span><b>${group.rows.length}</b></div>
            ${group.rows.map(modelRow).join("")}
          </div>
        `).join("") || '<div class="lnch-empty">No model matches that.</div>'}
      </div>
    `;
  }

  function modelRow(item) {
    const labels = new Map(modelLanes().map((row) => [row.id, row.label]));
    const lanes = (item.lanes || []).map((id) => labels.get(id) || id);
    const modes = (item.modeList || []).join(" / ");
    const metaParts = [item.provider, item.context ? `${Math.round(item.context / 1000)}k context` : "", modes];
    if (item.available === false && item.reason) metaParts.push(item.reason);
    const meta = metaParts.filter(Boolean).join(" - ");
    return `
      <div class="lnch-model">
        <span class="dot ${item.available === false ? "bad" : "ok"}"></span>
        <div class="lnch-model-main">
          <div class="lnch-model-name">${esc(item.name)}</div>
          <div class="lnch-model-meta">${esc(meta)}</div>
        </div>
        <span class="lnch-model-lane">${esc(lanes.join(", ") || "-")}</span>
      </div>
    `;
  }

  function opencodeConfig() {
    const body = {
      $schema: "https://opencode.ai/config.json",
      provider: {
        freeclaude: {
          npm: "@ai-sdk/openai-compatible",
          name: "freeclaude",
          options: { baseURL: baseUrl(), apiKey: "loopback" },
          models: { YOUR_MODEL_ID: { name: "your preferred model" } },
        },
      },
    };
    return JSON.stringify(body, null, 2);
  }

  function continueConfig() {
    return [
      "models:",
      "  - name: freeclaude model",
      "    provider: openai",
      "    model: YOUR_MODEL_ID",
      `    apiBase: ${baseUrl()}`,
      "    apiKey: loopback",
    ].join("\n");
  }

  function aiderConfig() {
    return [
      `openai-api-base: ${baseUrl()}`,
      "openai-api-key: loopback",
      `model: openai/${modelKey()}`,
    ].join("\n");
  }

  const TOOL_SOURCE_LABEL = {
    mcp__: "MCP",
    http__: "HTTP",
    plugin__: "Plugin",
    builtin: "Built-in",
  };

  function toolSource(name) {
    if (name === "builtin") return "Built-in";
    if (name.startsWith("mcp__")) return "MCP";
    if (name.startsWith("http__")) return "HTTP";
    if (name.startsWith("plugin__")) return "Plugin";
    return "Built-in";
  }

  function jsonText(value) {
    if (value == null) return "";
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return "";
    }
  }

  // A missing row is a blank one; a broken row keeps whatever the user typed
  // so fixing a typo does not mean retyping the whole server.
  function mcpRowFields(row) {
    return `
      <div class="lnch-field">
        <label>Name</label>
        <input class="lnch-input" data-f="name" value="${esc(row.name || "")}" placeholder="filesystem" />
      </div>
      <div class="lnch-field">
        <label>Transport</label>
        <select class="lnch-input" data-f="transport">
          <option value="stdio" ${row.transport === "http" ? "" : "selected"}>stdio (spawn a command)</option>
          <option value="http" ${row.transport === "http" ? "selected" : ""}>http (streamable or SSE)</option>
        </select>
      </div>
      <div class="lnch-field">
        <label>Command</label>
        <input class="lnch-input" data-f="command" value="${esc(row.command || "")}" placeholder="npx -y @modelcontextprotocol/server-filesystem" />
      </div>
      <div class="lnch-field">
        <label>Arguments</label>
        <input class="lnch-input" data-f="args" value="${esc((row.args || []).join(" "))}" placeholder="C:\\Users\\me\\Documents" />
      </div>
      <div class="lnch-field">
        <label>URL (http transport)</label>
        <input class="lnch-input" data-f="url" value="${esc(row.url || "")}" placeholder="https://example.com/mcp" />
      </div>
      <div class="lnch-field">
        <label>Env (JSON, optional)</label>
        <textarea class="lnch-textarea" data-f="env" rows="2" placeholder='{"API_KEY":"…"}'>${esc(jsonText(row.env))}</textarea>
      </div>
      <div class="lnch-field">
        <label>Headers (JSON, optional)</label>
        <textarea class="lnch-textarea" data-f="headers" rows="2" placeholder='{"Authorization":"Bearer …"}'>${esc(jsonText(row.headers))}</textarea>
      </div>
    `;
  }

  function pageTools() {
    const data = L.tools || null;
    const cfg = (data && data.config) || { mcp: [], http: [] };
    const servers = (data && data.servers) || [];
    const tools = (data && data.tools) || [];
    const plugins = (data && data.plugins) || [];
    const errorFor = (name) => {
      const row = servers.find((item) => item.name === name && !item.ok);
      return row ? row.error || "failed to start" : "";
    };
    const toolsFor = (name) => {
      const row = servers.find((item) => item.name === name);
      return (row && row.tools) || [];
    };
    return `
      <div class="lnch-note">
        <b>Bring your own tools</b>
        <span>MCP servers, HTTP tools and Python plugins are added to the same tool list the model already uses.
        Everything here runs on this PC: the manifests and calls go straight out, never through the paid proxy lane.</span>
      </div>

      <div class="lnch-section-title first"><h2>Active tools</h2><span>${esc(tools.length)} available</span></div>
      <div class="lnch-card pad">
        ${tools.length
          ? `<div class="lnch-mem-chips static">${tools.map((tool) => `<span class="lnch-mem-chip on" title="${esc(tool.description || tool.name)}">${esc(tool.name)} <span class="lnch-tag">${esc(toolSource(tool.source || tool.name))}</span></span>`).join("")}</div>`
          : '<p class="lnch-help">No external tools loaded yet. Add a server below, or drop a plugin file into the folder.</p>'}
      </div>

      <div class="lnch-section-title"><h2>MCP servers</h2><span>stdio or streamable HTTP</span></div>
      <div class="lnch-card pad">
        ${(cfg.mcp || []).length
          ? (cfg.mcp || []).map((row, i) => {
              const err = errorFor(row.name || `mcp${i}`);
              const names = toolsFor(row.name || `mcp${i}`);
              return `
                <details class="lnch-mem-record" style="margin-bottom:10px" ${err ? "open" : ""}>
                  <summary style="cursor:pointer;margin-bottom:8px">
                    <b>${esc(row.name || "unnamed")}</b>
                    <span class="lnch-tag">${esc(row.transport === "http" ? "http" : "stdio")}</span>
                    ${err ? `<span class="lnch-tag" style="color:var(--cds-danger,#e06)">error</span>` : names.length ? `<span class="lnch-tag">${names.length} tool(s)</span>` : ""}
                  </summary>
                  ${err ? `<p class="lnch-help" style="color:var(--cds-danger,#e06)">${esc(err)}</p>` : ""}
                  <div data-mcp-row data-index="${i}">${mcpRowFields(row)}</div>
                  <div class="lnch-actions-row">
                    <button type="button" class="lnch-btn ghost" data-action="tools-test" data-kind="mcp" data-index="${i}" ${preview() ? "disabled" : ""}>Test</button>
                    <button type="button" class="lnch-btn ghost" data-action="tools-remove" data-kind="mcp" data-index="${i}" ${preview() ? "disabled" : ""}>Remove</button>
                  </div>
                </details>
              `;
            }).join("")
          : '<p class="lnch-help">No MCP servers configured.</p>'}
        <div class="lnch-actions-row" style="margin-top:10px">
          <button type="button" class="lnch-btn primary" data-action="tools-save" ${preview() ? "disabled" : ""}>Save servers</button>
          <button type="button" class="lnch-btn ghost" data-action="tools-reload" ${preview() ? "disabled" : ""}>Reload</button>
        </div>
      </div>

      <div class="lnch-section-title"><h2>Add an MCP server</h2><span>discovered tools appear above</span></div>
      <div class="lnch-card pad" id="tools-new-mcp">
        ${mcpRowFields({ transport: "stdio" })}
        <div class="lnch-actions-row">
          <button type="button" class="lnch-btn primary" data-action="tools-add" data-kind="mcp" ${preview() ? "disabled" : ""}>Add server</button>
        </div>
      </div>

      <div class="lnch-section-title"><h2>HTTP tools</h2><span>POST name + arguments to your endpoint</span></div>
      <div class="lnch-card pad">
        ${(cfg.http || []).length
          ? (cfg.http || []).map((row, i) => `
              <details class="lnch-mem-record" style="margin-bottom:10px" open>
                <summary style="cursor:pointer;margin-bottom:8px"><b>${esc(row.name || "unnamed")}</b> <span class="lnch-tag">http</span></summary>
                <div data-http-row data-index="${i}">
                  <div class="lnch-field"><label>Name</label><input class="lnch-input" data-f="name" value="${esc(row.name || "")}" /></div>
                  <div class="lnch-field"><label>URL</label><input class="lnch-input" data-f="url" value="${esc(row.url || "")}" placeholder="http://127.0.0.1:9000/tool" /></div>
                  <div class="lnch-field"><label>Description</label><input class="lnch-input" data-f="description" value="${esc(row.description || "")}" /></div>
                  <div class="lnch-field"><label>Parameters (JSON schema)</label><textarea class="lnch-textarea" data-f="parameters" rows="3">${esc(jsonText(row.parameters))}</textarea></div>
                  <div class="lnch-field"><label>Headers (JSON, optional)</label><textarea class="lnch-textarea" data-f="headers" rows="2">${esc(jsonText(row.headers))}</textarea></div>
                </div>
                <div class="lnch-actions-row">
                  <button type="button" class="lnch-btn ghost" data-action="tools-test" data-kind="http" data-index="${i}" ${preview() ? "disabled" : ""}>Test</button>
                  <button type="button" class="lnch-btn ghost" data-action="tools-remove" data-kind="http" data-index="${i}" ${preview() ? "disabled" : ""}>Remove</button>
                </div>
              </details>
            `).join("")
          : '<p class="lnch-help">No HTTP tools configured.</p>'}
        <div class="lnch-actions-row" style="margin-top:10px">
          <button type="button" class="lnch-btn primary" data-action="tools-save" ${preview() ? "disabled" : ""}>Save tools</button>
        </div>
      </div>

      <div class="lnch-section-title"><h2>Add an HTTP tool</h2><span>your endpoint, your schema</span></div>
      <div class="lnch-card pad" id="tools-new-http">
        <div class="lnch-field"><label>Name</label><input class="lnch-input" data-f="name" placeholder="notes_search" /></div>
        <div class="lnch-field"><label>URL</label><input class="lnch-input" data-f="url" placeholder="http://127.0.0.1:9000/tool" /></div>
        <div class="lnch-field"><label>Description</label><input class="lnch-input" data-f="description" placeholder="Search my notes by keyword" /></div>
        <div class="lnch-field"><label>Parameters (JSON schema)</label><textarea class="lnch-textarea" data-f="parameters" rows="3" placeholder='{"type":"object","properties":{"query":{"type":"string"}},"required":["query"]}'></textarea></div>
        <div class="lnch-field"><label>Headers (JSON, optional)</label><textarea class="lnch-textarea" data-f="headers" rows="2" placeholder='{"Authorization":"Bearer …"}'></textarea></div>
        <div class="lnch-actions-row">
          <button type="button" class="lnch-btn primary" data-action="tools-add" data-kind="http" ${preview() ? "disabled" : ""}>Add tool</button>
        </div>
      </div>

      <div class="lnch-section-title"><h2>Plugins</h2><span>${esc(plugins.length)} loaded</span></div>
      <div class="lnch-card pad">
        <p class="lnch-help">A plugin is one <code>.py</code> file with a <code>TOOLS</code> list and a <code>run(name, args)</code> function. Drop files in the folder and press Reload.</p>
        <div class="lnch-copy-row">
          <input class="lnch-input" readonly value="${esc((data && data.pluginsDir) || "")}" />
          <button type="button" class="lnch-btn" data-action="open" data-target="plugins" ${preview() ? "disabled" : ""}>${icon("folder")}Open</button>
        </div>
        ${plugins.length
          ? `<div class="lnch-mem-chips static" style="margin-top:10px">${plugins.map((plugin) => `<span class="lnch-mem-chip on">${esc(plugin.file)} · ${esc(plugin.tools)} tool(s)</span>`).join("")}</div>`
          : ""}
      </div>
    `;
  }

  function postDate(value) {
    const raw = String(value || "").trim();
    if (!raw) return "unknown";
    const when = new Date(raw);
    if (Number.isNaN(when.getTime())) return raw;
    return when.toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function pageOnemin() {
    const info = L.onemin;
    const running = Boolean(info?.running);
    const status = String(info?.status || (running ? "starting" : "idle"));
    const busyText =
      status === "starting" ? "starting\u2026"
      : status === "stopping" ? "stopping\u2026"
      : status === "done" ? "finished"
      : running ? "running" : "idle";
    const note = String(info?.note || "");
    const error = String(info?.lastError || "");
    const accounts = Array.isArray(info?.accounts) ? info.accounts : [];
    const mailFarm = Boolean(info?.mailProvision);
    const hasDynv6 = Boolean(info?.hasDynv6);
    const hasForwardEmail = Boolean(info?.hasForwardEmail);
    const ready = mailFarm || (hasDynv6 && hasForwardEmail);
    const auto = oneminAuto() || {};
    const autoEnabled = auto.enabled !== false;
    const autoUsed = Number(auto.used) || 0;
    const autoBusy = Boolean(auto.creating || auto.startup?.status === "creating");
    const autoEstimate = auto.estimate || null;
    const creditText = (value) => {
      const n = Number(value);
      return Number.isFinite(n) && value !== null && value !== undefined ? `${n.toLocaleString("en-US")} credits` : "";
    };
    const accountRows = accounts.length
      ? accounts
          .map((row) => {
            const credit = creditText(row.credit);
            const bits = [
              row.plan || "",
              row.status || "",
              credit,
              row.hasApiKey ? `API key \u2022\u2022\u2022\u2022${row.apiKeyTail}` : "no API key",
              row.verifiedLogin ? "login verified" : "login not checked",
            ].filter(Boolean);
            return `
              <div class="lnch-path">
                <span class="lnch-path-label" title="${esc(row.mailbox || row.email || "")}">${esc(row.email || "")}</span>
                <span class="lnch-path-value">${esc(bits.join(" \u00b7 "))}${row.zone ? ` \u00b7 ${esc(row.zone)}` : ""}</span>
                <button type="button" class="lnch-btn danger mini" data-action="onemin-delete-account" data-email="${esc(row.email || "")}" ${preview() ? "disabled" : ""}>Delete</button>
              </div>
            `;
          })
          .join("")
      : `<p class="lnch-help">No 1min.ai accounts created from this tab yet.</p>`;

    return `
      <div class="lnch-settings">
        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Create an account</h2><span>${esc(busyText)}</span></div>
          <p class="lnch-help">One run signs up and verifies a 1min.ai account end to end. Bundled <b>MailFarm</b> mints a fresh address on a live <b>*.dynv6.net</b> domain (backed by a throwaway inboxes.com inbox; it creates the dynv6 account/key and domain first on a clean install). Then it drives the selected 1min.ai browser exit (default: local Chromium through the Proxy tab route; optionally Bright Data CDP with a fresh session), solves the Tencent slider, POSTs the 1min.ai signup, reads the \u201cPassword to log in to 1min.AI\u201d mail from MailFarm, and logs in once to verify the account and record its credits. 1min.ai API and media calls always go direct.</p>
          <div class="lnch-lane-meta">
            <span class="lnch-tag ${running ? "" : "bad"}">1min.ai ${esc(busyText)}</span>
            <span class="lnch-tag">${esc(info?.sourceLabel || "Proxy tab route")} \u00b7 ${esc(info?.routeMode || "direct")}</span>
            ${info?.activeProxy ? `<span class="lnch-tag">exit ${esc(info.activeProxy)}</span>` : ""}
          </div>
          ${note ? `<p class="lnch-help" style="margin-top:10px">${esc(note)}</p>` : ""}
          ${error ? `<p class="lnch-help bad" style="margin-top:10px">${esc(error)}</p>` : ""}
          ${!mailFarm && !hasDynv6 ? `<p class="lnch-help warn" style="margin-top:10px">dynv6 credentials are missing from the 1min.ai state folder.</p>` : ""}
          ${!mailFarm && !hasForwardEmail ? `<p class="lnch-help warn" style="margin-top:10px">Forward Email session cookies are missing from the 1min.ai state folder.</p>` : ""}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn primary" data-action="onemin-run" ${preview() || running || !ready ? "disabled" : ""}>${icon("play")}Create account</button>
            <button type="button" class="lnch-btn" data-action="onemin-stop" ${preview() || !running ? "disabled" : ""}>${icon("stop")}Stop</button>
            <button type="button" class="lnch-btn ghost" data-action="refresh" ${preview() ? "disabled" : ""}>${icon("refresh")}Refresh</button>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Auto-create when a model costs more</h2><span>${autoEnabled ? "On" : "Off"}</span></div>
          <p class="lnch-help">${esc(auto.note || (autoEnabled
            ? "When the 1min.ai model picked in the Create tab costs more per request than your best saved account can cover, a fresh account is created automatically, its API key is checked, and only then is it used first."
            : "Off: nothing is created unless you press Create account above."))}</p>
          <div class="lnch-path"><span class="lnch-path-label">Today</span><span class="lnch-path-value">${autoUsed} auto-created accounts today${auto.cooldownSeconds ? ` \u00b7 next try in ${Number(auto.cooldownSeconds)}s` : ""}</span></div>
          ${auto.startup?.note ? `<p class="lnch-help">${esc(auto.startup.note)}</p>` : ""}
          ${autoEstimate ? `<div class="lnch-path"><span class="lnch-path-label">Selected model</span><span class="lnch-path-value">${esc(autoEstimate.label || autoEstimate.model || "")} \u00b7 about ${Number(autoEstimate.credits || 0).toLocaleString("en-US")} credits per request vs ${Number(auto.balance?.credits || 0).toLocaleString("en-US")} available</span></div>` : ""}
          ${auto.lastError ? `<p class="lnch-help bad">${esc(auto.lastError)}</p>` : ""}
          <div class="lnch-actions-row" style="margin-top:10px">
            <button type="button" class="lnch-btn ${autoEnabled ? "ghost" : "primary"}" data-action="onemin-auto-toggle" ${preview() || autoBusy ? "disabled" : ""}>${autoBusy ? `<span class="lnch-spinner" aria-hidden="true"></span>Creating\u2026` : autoEnabled ? "Turn off" : "Turn on"}</button>
            <button type="button" class="lnch-btn ghost" data-action="onemin-auto-retry" ${preview() || autoBusy ? "disabled" : ""}>${icon("refresh")}Check now</button>
            <button type="button" class="lnch-btn ghost" data-action="goto-settings" ${preview() ? "disabled" : ""}>${icon("settings")}Control room</button>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Browser route</h2><span>${esc(info?.sourceLabel || "not configured")}</span></div>
          <p class="lnch-help">${info?.mode === "brightdata"
            ? "Bright Data is switched on for 1min.ai: every run connects to its remote Scraping Browser with a fresh <b>-session-&lt;hex&gt;</b> exit so each signup gets a new IP."
            : "Every run launches a local Chromium through the route saved on the <b>Proxy</b> tab. Change it there, or turn on Bright Data for 1min.ai on the Bright Data tab to use its remote browser instead."}</p>
          <div class="lnch-path"><span class="lnch-path-label">Exit</span><span class="lnch-path-value" title="${esc(info?.routeNote || "No browser exit configured")}">${esc(info?.sourceLabel || info?.routeNote || "No browser exit configured")}</span></div>
          <div class="lnch-path"><span class="lnch-path-label">Mail relay</span><span class="lnch-path-value" title="${mailFarm ? "Bundled MailFarm -> live *.dynv6.net inbox" : "dynv6.net -> Forward Email -> inboxes.com"}">${mailFarm ? "Bundled MailFarm" : "dynv6.net -> Forward Email"}</span></div>
          <div class="lnch-actions-row" style="margin-top:8px">
            <button type="button" class="lnch-btn ghost" data-action="goto-proxy" ${preview() ? "disabled" : ""}>${icon("external")}Proxy route</button>
          </div>
          <div class="lnch-path"><span class="lnch-path-label">Mail status</span><span class="lnch-path-value" title="${mailFarm ? "MailFarm handles the address and inbox (dynv6 + VoidCaptcha on the MailFarm tab)" : `${hasDynv6 ? "dynv6 ready" : "dynv6 missing"} / ${hasForwardEmail ? "Forward Email ready" : "Forward Email missing"}`}">${mailFarm ? "MailFarm ready" : `${hasDynv6 ? "dynv6 ready" : "dynv6 missing"} / ${hasForwardEmail ? "Forward Email ready" : "Forward Email missing"}`}</span></div>
          <div class="lnch-actions-row" style="margin-top:8px">
            <button type="button" class="lnch-btn ghost" data-action="goto-brightdata" ${preview() ? "disabled" : ""}>${icon("external")}Bright Data settings</button>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Chat &amp; media service</h2><span>${info?.lane?.up ? "1min.ai bridge up" : "bridge stopped"}</span></div>
          <p class="lnch-help">Each saved account with an API key becomes a rotating key for the <b>1min.ai</b> chat service and the Create tab's image, video and audio models. The bridge fails over to the next key when one is rate limited, rejected or out of credits.</p>
          <div class="lnch-lane-meta">
            <span class="lnch-tag ${info?.lane?.up ? "" : "bad"}">1min.ai chat ${esc(info?.lane?.up ? "online" : info?.lane?.state || "down")}</span>
            <span class="lnch-tag">${Number(info?.apiKeyCount || 0)} API key${Number(info?.apiKeyCount || 0) === 1 ? "" : "s"}</span>
            ${info?.lane?.port ? `<span class="lnch-tag">port ${esc(String(info.lane.port))}</span>` : ""}
          </div>
          <div class="lnch-actions-row" style="margin-top:10px">
            <button type="button" class="lnch-btn ghost" data-action="onemin-refresh-keys" ${preview() ? "disabled" : ""}>${icon("refresh")}Refresh API keys</button>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Accounts</h2><span>${accounts.length ? `${accounts.length} recent` : "none yet"}</span></div>
          ${accountRows}
          <p class="lnch-help" style="margin-top:10px">1min.ai credentials, the mailbox and the zone are stored in this app\u2019s data folder${info?.stateDir ? ` (${esc(info.stateDir)})` : ""}, so they survive app updates. Deleting removes the saved row from this app; it does not delete the remote account.</p>
        </div>

        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Run log</h2><span>${running ? "live output" : "last run"}</span></div>
          <details class="lnch-runlog" data-log="onemin"${L.openLogs.onemin ? " open" : ""}>
            <summary><span>Show 1min.ai log</span><span>${running ? "updating\u2026" : "saved"}</span></summary>
            <pre class="lnch-log">${esc(info?.log || "1min.ai has not written anything yet.")}</pre>
          </details>
        </div>
      </div>
    `;
  }

  function pageViktor() {
    const info = L.viktor;
    const running = Boolean(info?.running);
    const status = String(info?.status || (running ? "starting" : "idle"));
    const busyText =
      status === "starting" ? "starting\u2026"
      : status === "stopping" ? "stopping\u2026"
      : status === "done" ? "finished"
      : running ? "running" : "idle";
    const note = String(info?.note || "");
    const error = String(info?.lastError || "");
    const accounts = Array.isArray(info?.accounts) ? info.accounts : [];
    const lane = info?.lane || {};
    const laneUp = Boolean(lane.up);
    const healthyCount = Number(info?.healthyCount || 0);
    const deadCount = accounts.filter((row) =>
      !row.hasToken || row.expired || ["dead", "banned", "expired", "rejected"].includes(String(row.status || "").toLowerCase())
    ).length;
    const hasMailfarm = Boolean(info?.hasMailfarm);
    const ready = Boolean(info?.folder) && Boolean(info?.node) && hasMailfarm;
    const auto = info?.auto || host()?.viktorAuto || {};
    const autoEnabled = auto.enabled !== false;
    const autoNote = String(auto.note || "When every saved Viktor login runs out of funds, a fresh Viktor account is created automatically with MailFarm + Edge.");
    const lowFunds = Number(lane.lowFunds ?? auto.lowFunds ?? 0);
    const funded = Number(lane.funded ?? auto.healthy ?? lane.healthy ?? 0);
    const autoCooldown = Number(auto.cooldownSeconds || 0);
    const autoCard = `
        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Auto-create on low funds</h2><span>${autoEnabled ? "On" : "Off"}</span></div>
          <p class="lnch-help">${esc(autoNote)}</p>
          <div class="lnch-lane-meta">
            <span class="lnch-tag ${laneUp ? "" : "bad"}">${funded} funded login${funded === 1 ? "" : "s"}</span>
            <span class="lnch-tag ${lowFunds ? "warn" : ""}">${lowFunds} out of funds</span>
            ${autoEnabled && autoCooldown ? `<span class="lnch-tag warn">cooldown ${autoCooldown}s</span>` : ""}
            ${auto.lastCreatedEmail ? `<span class="lnch-tag">last created: ${esc(auto.lastCreatedEmail)}</span>` : ""}
          </div>
          ${auto.lastError ? `<p class="lnch-help bad" style="margin-top:10px">${esc(auto.lastError)}</p>` : ""}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn ${autoEnabled ? "ghost" : "primary"}" data-action="viktor-auto-toggle" ${preview() ? "disabled" : ""}>${autoEnabled ? "Turn off auto-create" : "Turn on auto-create"}</button>
            <button type="button" class="lnch-btn ghost" data-action="viktor-auto-retry" ${preview() || !autoEnabled || running || auto.running ? "disabled" : ""}>Create now</button>
          </div>
          <p class="lnch-help" style="margin-top:10px">When the chat bridge reports that every saved login is out of funds (HTTP 402 or a credit/subscription error), the host starts one Viktor signup at a time and waits 45 seconds between attempts. Drained logins are skipped by the bridge until a new account is ready.</p>
        </div>
`;
    const accountRows = accounts.length
      ? accounts
          .map((row) => {
            const bits = [
              row.status || "",
              row.hasToken ? "login saved" : "no login saved",
              row.expired ? "login expired" : "login valid",
              row.tokenExpiresAt ? `expires ${postDate(row.tokenExpiresAt)}` : "",
              row.loggedInAt ? `at ${postDate(row.loggedInAt)}` : "",
            ].filter(Boolean);
            return `
              <div class="lnch-path">
                <span class="lnch-path-label" title="${esc(row.email || "")}">${esc(row.email || "")}</span>
                <span class="lnch-path-value">${esc(bits.join(" \u00b7 "))}${row.note ? ` \u00b7 ${esc(row.note)}` : ""}</span>
                <button type="button" class="lnch-btn danger mini" data-action="viktor-delete-account" data-email="${esc(row.email || "")}" ${preview() ? "disabled" : ""}>Delete</button>
              </div>`;
          })
          .join("")
      : '<p class="lnch-help">No Viktor accounts saved yet. Press Create account to make one.</p>';
    return `
      <div class="lnch-settings">
        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Viktor</h2><span>${laneUp ? "service online" : esc(lane.state || "service down")}</span></div>
          <p class="lnch-help">Viktor is the AI employee at viktor.com. One run creates an account end to end: it asks the bundled <b>MailFarm</b> API for a fresh realistic address on a live <b>*.dynv6.net</b> domain, runs a normal Microsoft Edge window over CDP <b>off-screen with no visible window or taskbar button</b> (no automation flags), walks the signup/intro, reads the six-character sign-in code from the MailFarm mailbox, enters it after a human pause, and saves the bearer JWT it receives after verification. <b>Viktor always connects directly and never uses the Proxy tab or Bright Data</b>; Verisoul refuses proxied and headless sessions. If signup is refused or rate-limited, turn on your own VPN in Windows and keep the Proxy tab on Direct.</p>
          <div class="lnch-lane-meta">
            <span class="lnch-tag ${hasMailfarm ? "" : "bad"}">MailFarm ${hasMailfarm ? "API online" : "API offline"}</span>
            <span class="lnch-tag ${info?.node ? "" : "bad"}">${info?.node ? "Node.js ready" : "Node.js missing"}</span>
            <span class="lnch-tag ${laneUp ? "" : "bad"}">Viktor bridge ${laneUp ? `online \u00b7 port ${esc(String(lane.port || ""))}` : esc(lane.state || "down")}</span>
            <span class="lnch-tag">${healthyCount} healthy login${healthyCount === 1 ? "" : "s"}</span>
          </div>
          ${lane.note ? `<p class="lnch-help" style="margin-top:10px">${esc(lane.note)}</p>` : ""}
          ${lane.lastError ? `<p class="lnch-help bad" style="margin-top:10px">${esc(lane.lastError)}</p>` : ""}
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Create an account</h2><span>${esc(busyText)}</span></div>
          <p class="lnch-help">A native Edge window runs off-screen on this PC (no visible window, taskbar button or tray popup) and connects directly, never through a proxy. Solve nothing yourself: the lane reads the signup code from MailFarm and enters it automatically after a human-plausible pause. Keep the PC awake until run status says finished.</p>
          <div class="lnch-lane-meta">
            <span class="lnch-tag ${running ? "" : "bad"}">Viktor ${esc(busyText)}</span>
            <span class="lnch-tag">${esc(info?.sourceLabel || "Local Edge (native CDP)")}</span>
          </div>
          ${note ? `<p class="lnch-help" style="margin-top:10px">${esc(note)}</p>` : ""}
          ${error ? `<p class="lnch-help bad" style="margin-top:10px">${esc(error)}</p>` : ""}
          ${!hasMailfarm ? '<p class="lnch-help warn" style="margin-top:10px">MailFarm local API is not answering at 127.0.0.1:8765. It ships with freeclaude and starts with the host; restart freeclaude if this persists.</p>' : ""}
          ${!info?.node ? '<p class="lnch-help warn" style="margin-top:10px">The bundled Node.js runtime was not found. Reinstall freeclaude (no separate Node.js install is needed).</p>' : ""}
          ${String(info?.proxyNote || "").trim() ? `<p class="lnch-help" style="margin-top:10px">${esc(info.proxyNote)}</p>` : ""}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn primary" data-action="viktor-run" ${preview() || running || !ready ? "disabled" : ""}>${icon("play")}Create account</button>
            <button type="button" class="lnch-btn" data-action="viktor-stop" ${preview() || !running ? "disabled" : ""}>${icon("stop")}Stop</button>
            <button type="button" class="lnch-btn ghost" data-action="refresh" ${preview() ? "disabled" : ""}>${icon("refresh")}Refresh</button>
          </div>
        </div>

        ${autoCard}

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Viktor chat service</h2><span>${laneUp ? "running" : esc(lane.state || "stopped")}</span></div>
          <p class="lnch-help">The local bridge turns each saved Viktor login into the <b>Viktor</b> model in the chat picker. It opens a Viktor app-chat thread over the signed-in session, sends your message, watches the thread WebSocket for the assistant reply, and streams it back to chat.</p>
          <div class="lnch-lane-meta">
            <span class="lnch-tag ${laneUp ? "" : "bad"}">${laneUp ? `port ${esc(String(lane.port || ""))}` : "service stopped"}</span>
            <span class="lnch-tag">${Number(lane.healthy || 0)} healthy</span>
            <span class="lnch-tag">${Number(lane.keys || 0)} login${Number(lane.keys || 0) === 1 ? "" : "s"} loaded</span>
          </div>
          ${lane.note ? `<p class="lnch-help" style="margin-top:10px">${esc(lane.note)}</p>` : ""}
          ${lane.lastError ? `<p class="lnch-help bad" style="margin-top:10px">${esc(lane.lastError)}</p>` : ""}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn primary" data-action="viktor-refresh-keys" ${preview() || !accounts.length || running ? "disabled" : ""}>${icon("refresh")}Check logins &amp; start/refresh service</button>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Accounts</h2><span>${accounts.length ? `${accounts.length} saved${deadCount ? ` \u00b7 ${deadCount} dead` : ""}` : "none yet"}</span></div>
          <div class="lnch-actions-row" style="margin-bottom:10px">
            <button type="button" class="lnch-btn danger" data-action="viktor-delete-dead" ${preview() || !deadCount ? "disabled" : ""}>Delete dead accounts${deadCount ? ` (${deadCount})` : ""}</button>
          </div>
          ${accountRows}
          <p class="lnch-help" style="margin-top:10px">Viktor logins are stored in this app's data folder${info?.stateDir ? ` (${esc(info.stateDir)})` : ""}. Deleting removes the saved login from this app; it does not delete the remote Viktor account. Viktor tokens last about 14 days; once expired, create a new account.</p>
        </div>

        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Run log</h2><span>${running ? "live output" : "last run"}</span></div>
          <details class="lnch-runlog" data-log="viktor"${L.openLogs.viktor ? " open" : ""}>
            <summary><span>Show Viktor signup log</span><span>${running ? "updating\u2026" : "saved"}</span></summary>
            <pre class="lnch-log">${esc(info?.log || "Viktor has not written anything yet.")}</pre>
          </details>
          <details class="lnch-runlog" data-log="viktor-bridge"${L.openLogs["viktor-bridge"] ? " open" : ""}>
            <summary><span>Show Viktor chat service log</span><span>bridge output</span></summary>
            <pre class="lnch-log">${esc(info?.bridgeLog || "The Viktor bridge has not written anything yet.")}</pre>
          </details>
        </div>
      </div>
    `;
  }

  function pageMailfarm() {
    const info = L.mailfarm || {};
    const online = Boolean(info.online);
    const dyn = info.dynv6 || {};
    const job = info.job || null;
    const jobStatus = String(job?.status || "");
    const jobKind = String(job?.kind || "");
    const jobActive = jobStatus === "queued" || jobStatus === "running";
    const hasToken = Boolean(dyn.hasToken);
    const tokenValid = dyn.tokenValid;
    const hasAccount = Boolean(dyn.hasAccount);
    const hasVoid = Boolean(dyn.hasVoidcaptcha);
    const apiReady = online && dyn.available !== false;
    const canStart = apiReady && !jobActive;
    const domains = Array.isArray(info.domains) ? info.domains : [];
    const liveDomains = domains.filter((row) => row.verdict === "live");
    const retryDomains = domains.filter(
      (row) => (row.verdict === "pending" || row.verdict === "error") && row.resumable !== false
    );
    const jobLabel =
      jobStatus === "running" || jobStatus === "queued" ? (job?.label || "Working\u2026")
      : jobStatus === "done" ? "Finished"
      : jobStatus === "failed" ? "Failed"
      : jobStatus === "cancelled" ? "Stopped"
      : "Idle";
    const jobTagClass = jobActive ? "" : jobStatus === "failed" ? "bad" : jobStatus === "done" ? "" : "warn";
    const keyTag = !online
      ? '<span class="lnch-tag bad">MailFarm offline</span>'
      : dyn.available === false
      ? '<span class="lnch-tag bad">API needs an update</span>'
      : hasToken && tokenValid === true
      ? `<span class="lnch-tag">dynv6 key valid${dyn.zones !== undefined ? ` \u00b7 ${esc(String(dyn.zones))} zones` : ""}</span>`
      : hasToken && tokenValid === false
      ? '<span class="lnch-tag bad">dynv6 key rejected</span>'
      : hasToken
      ? '<span class="lnch-tag warn">dynv6 key saved \u00b7 not checked</span>'
      : '<span class="lnch-tag bad">No dynv6 key</span>';
    const registerNote = hasAccount
      ? `<span class="lnch-tag">dynv6 account ${esc(dyn.email || "")}</span>`
      : '<span class="lnch-tag warn">no dynv6 account saved</span>';
    const voidNote = hasVoid
      ? '<span class="lnch-tag">VoidCaptcha key saved</span>'
      : '<span class="lnch-tag warn">VoidCaptcha key missing</span>';
    let keyHelp = "";
    if (!online) {
      keyHelp = `<p class="lnch-help warn" style="margin-top:10px">${esc(info.error || "MailFarm's local API is not answering at 127.0.0.1:8765. It ships with freeclaude and starts with the host; restart freeclaude if this persists.")}</p>`;
    } else if (dyn.available === false) {
      keyHelp = `<p class="lnch-help warn" style="margin-top:10px">${esc(dyn.error || "MailFarm is running an older API without the dynv6 endpoints. Restart it with the updated build.")}</p>`;
    } else {
      if (hasToken && tokenValid === false) {
        keyHelp = '<p class="lnch-help warn" style="margin-top:10px">The saved dynv6 key was rejected. Press <b>Create / refresh dynv6 key</b>: MailFarm logs in with the saved dynv6 account and mints a new API key.</p>';
      } else if (!hasToken && hasAccount) {
        keyHelp = '<p class="lnch-help warn" style="margin-top:10px">No dynv6 key is saved, but the dynv6 login is. Press <b>Create / refresh dynv6 key</b> to log in and mint one.</p>';
      } else if (!hasToken && !hasAccount) {
        keyHelp = '<p class="lnch-help warn" style="margin-top:10px">MailFarm has no dynv6 account yet. It can sign up on a throwaway inbox and mint a key; that needs a VoidCaptcha API key (for dynv6\u2019s signup reCAPTCHA) saved below or in MailFarm\u2019s Settings.</p>';
      } else if (hasToken && tokenValid === true) {
        keyHelp = '<p class="lnch-help" style="margin-top:10px">MailFarm has a working dynv6 API key, so Viktor signups can mint fresh addresses on live <b>*.dynv6.net</b> domains and you can create a new domain below.</p>';
      }
      if (dyn.error) keyHelp += `<p class="lnch-help bad" style="margin-top:8px">${esc(dyn.error)}</p>`;
    }
    const domainRows = domains.length
      ? domains
          .map((row) => {
            const verdict = String(row.verdict || "unknown");
            const addresses = Array.isArray(row.addresses) ? row.addresses : [];
            const bitClass = verdict === "live" ? "" : verdict === "blocked" ? "bad" : "warn";
            const lastError = String(row.lastError || "");
            const canRetry = verdict !== "live" && verdict !== "blocked" && row.resumable !== false;
            const title = (addresses.length ? addresses.join("\n") : (row.inbox || ""))
              + (lastError ? `\n${lastError}` : "");
            const rowLine = `
              <div class="lnch-path">
                <span class="lnch-path-label" title="${esc(row.domain || "")}">${esc(row.domain || "")}</span>
                <span class="lnch-path-value" title="${esc(title)}">${verdict} \u00b7 ${addresses.length} address${addresses.length === 1 ? "" : "es"}${row.inbox ? ` \u00b7 inbox ${esc(row.inbox)}` : ""}</span>
                <span class="lnch-tag ${bitClass}">${esc(verdict)}</span>
                ${canRetry ? `<button type="button" class="lnch-btn mini" data-action="mailfarm-verify" data-domain="${esc(row.domain || "")}" ${preview() || jobActive ? "disabled" : ""}>${jobActive ? "Busy\u2026" : "Retry"}</button>` : ""}
              </div>`;
            const errorLine = lastError && verdict !== "live"
              ? `<p class="lnch-help ${verdict === "error" ? "bad" : "warn"}" style="margin:0 0 8px 88px;font-size:10.6px">${esc(lastError)}</p>`
              : "";
            return rowLine + errorLine;
          })
          .join("")
      : `<p class="lnch-help">${online ? "No MailFarm domains yet. Create one below." : "MailFarm domains appear here once its API is online."}</p>`;
    const jobLog = Array.isArray(job?.log) ? job.log.join("\n") : "";
    const jobResult = job?.result || {};
    const jobMessage =
      jobStatus === "done"
        ? jobKind === "domain"
          ? `Domain ready: ${jobResult.domain || ""}${jobResult.address ? ` \u00b7 ${jobResult.address}` : ""}`
          : jobKind === "dynv6"
          ? "dynv6 API key is ready."
          : (job.message || "Job finished.")
        : jobStatus === "failed"
        ? (job.error || job.message || "MailFarm job failed.")
        : jobStatus === "cancelled"
        ? (job.message || "Job stopped.")
        : jobStatus === "running" || jobStatus === "queued"
        ? (job.progress || job.message || "Working\u2026")
        : "";
    const createDisabled = preview() || !canStart || !hasToken || !hasAccount;
    return `
      <div class="lnch-settings">
        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>MailFarm relay</h2><span>${online ? "API online" : "API offline"}</span></div>
          <p class="lnch-help">MailFarm gives every 1min.ai and Viktor signup a throwaway <b>inboxes.com</b> mailbox behind a catch-all <b>*.dynv6.net</b> domain relayed by Forward Email. On a clean install it registers its own dynv6 account with your <b>VoidCaptcha key</b>, mints the dynv6 API key and provisions a live domain. This page drives MailFarm\u2019s own dynv6 logic through its local API at <b>${esc(info.api || "http://127.0.0.1:8765")}</b>; it does not duplicate the signup or provisioning code.</p>
          <div class="lnch-lane-meta">
            <span class="lnch-tag ${online ? "" : "bad"}">MailFarm API ${online ? "online" : "offline"}</span>
            ${keyTag}
            ${registerNote}
            ${voidNote}
            <span class="lnch-tag">${liveDomains.length} live domain${liveDomains.length === 1 ? "" : "s"}</span>
            ${retryDomains.length ? `<span class="lnch-tag warn">${retryDomains.length} awaiting DNS \u00b7 retry reuses the same domain</span>` : ""}
          </div>
          ${keyHelp}
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>dynv6 API key</h2><span>${jobActive && jobKind === "dynv6" ? esc(jobLabel) : hasToken ? (tokenValid === false ? "rejected" : "ready") : "missing"}</span></div>
          <p class="lnch-help">MailFarm checks the saved key against dynv6 first. If it is missing or rejected it logs in with the saved dynv6 account and mints a fresh API token; with no account at all it registers a new dynv6 user on a throwaway inbox and confirms it in a real browser (VoidCaptcha key required).</p>
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn primary" data-action="mailfarm-ensure" ${preview() || !canStart ? "disabled" : ""}>${icon("refresh")}Create / refresh dynv6 key</button>
            ${jobActive ? `<button type="button" class="lnch-btn danger" data-action="mailfarm-cancel" ${preview() ? "disabled" : ""}>${icon("stop")}Stop job</button>` : ""}
          </div>
          <form id="mailfarm-key-form" autocomplete="off">
            <div class="lnch-field" style="margin-top:14px">
              <label for="mailfarm-voidcaptcha">VoidCaptcha API key <span style="font-weight:400">(only needed when MailFarm has to register a brand-new dynv6 account)</span></label>
              <input class="lnch-input" id="mailfarm-voidcaptcha" type="password" placeholder="${hasVoid ? "Saved \u2014 type a new key to replace it" : "Paste a VoidCaptcha API key"}" spellcheck="false" ${preview() ? "disabled" : ""} />
            </div>
            <div class="lnch-actions-row" style="margin-top:10px">
              <button type="button" class="lnch-btn" data-action="mailfarm-save-key" ${preview() ? "disabled" : ""}>Save VoidCaptcha key</button>
              <button type="button" class="lnch-btn ghost" data-action="mailfarm-clear-key" ${preview() || !hasVoid ? "disabled" : ""}>Clear saved key</button>
            </div>
          </form>
          <p class="lnch-help" style="margin-top:10px">The VoidCaptcha key is stored in MailFarm\u2019s <b>settings.json</b>. Get a key at <b>voidcaptcha.com/signup</b> if MailFarm needs to create a new dynv6 account from scratch.</p>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Create a domain</h2><span>${liveDomains.length} live</span></div>
          <p class="lnch-help">Mint a new <b>&lt;label&gt;.dynv6.net</b> zone inside MailFarm: it creates the dynv6 zone, publishes Forward Email MX + <b>forward-email</b> TXT records, waits for DNS, and registers the zone so 1min.ai and Viktor signups can mint addresses on it. Fresh dynv6 zones can take several minutes to appear at public DNS resolvers. If a zone is still pending or errored, entering the same label &mdash; or pressing <b>Retry</b> in the Domains list &mdash; resumes that zone and reuses its inbox and address instead of creating a new one. A live dynv6 key is required (refresh it above first if it is missing or rejected).</p>
          <form id="mailfarm-domain-form" autocomplete="off">
            <div class="lnch-field" style="margin-top:12px">
              <label for="mailfarm-domain-label">Domain label or full name</label>
              <input class="lnch-input" id="mailfarm-domain-label" type="text" placeholder="e.g. shop (becomes shop.dynv6.net)" spellcheck="false" ${preview() ? "disabled" : ""} />
            </div>
            <div class="lnch-actions-row" style="margin-top:12px">
              <button type="button" class="lnch-btn primary" data-action="mailfarm-create-domain" ${createDisabled ? "disabled" : ""}>${icon("play")}Create domain</button>
              ${jobActive && jobKind === "domain" ? `<button type="button" class="lnch-btn danger" data-action="mailfarm-cancel" ${preview() ? "disabled" : ""}>${icon("stop")}Stop job</button>` : ""}
            </div>
          </form>
          ${!hasToken ? '<p class="lnch-help warn" style="margin-top:10px">MailFarm has no dynv6 key yet. Create or refresh it above before making a domain.</p>' : ""}
          ${hasToken && tokenValid === false ? '<p class="lnch-help warn" style="margin-top:10px">The saved dynv6 key is rejected. Refresh it above before making a domain.</p>' : ""}
          ${!online ? '<p class="lnch-help warn" style="margin-top:10px">MailFarm is bundled with freeclaude but its API is not answering at 127.0.0.1:8765. Restart freeclaude.</p>' : ""}
        </div>

        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Job</h2><span>${esc(jobLabel)}</span></div>
          ${job ? `
          <div class="lnch-lane-meta">
            <span class="lnch-tag ${jobTagClass}">${esc(job.label || job.kind || "MailFarm job")}</span>
            <span class="lnch-tag ${jobTagClass}">${esc(jobStatus)}</span>
            ${job.finishedAt ? `<span class="lnch-tag">finished ${esc(job.finishedAt)}</span>` : ""}
          </div>
          ${jobMessage ? `<p class="lnch-help ${jobStatus === "failed" ? "bad" : ""}" style="margin-top:10px">${esc(jobMessage)}</p>` : ""}
          <details class="lnch-runlog" data-log="mailfarm-job"${jobActive || jobStatus === "failed" ? " open" : ""}>
            <summary><span>Show job log</span><span>${jobActive ? "updating\u2026" : "saved"}</span></summary>
            <pre class="lnch-log">${esc(jobLog || "No job output yet.")}</pre>
          </details>` : `<p class="lnch-help">${online ? "No MailFarm job has run yet." : "The MailFarm API is offline, so no job can start."}</p>`}
        </div>

        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Domains</h2><span>${domains.length ? `${domains.length} total \u00b7 ${liveDomains.length} live` : "none"}</span></div>
          ${domainRows}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn ghost" data-action="refresh" ${preview() ? "disabled" : ""}>${icon("refresh")}Refresh</button>
          </div>
        </div>
      </div>
    `;
  }

  function pageBrightdata() {
    const info = L.brightdata || host()?.brightdata || {};
    const defaults = info.defaults || {};
    const last = info.lastTest || null;
    const testAt = last?.at ? postDate(new Date(Number(last.at) * 1000).toISOString()) : "";
    const useOnemin = Boolean(info.useForOnemin);
    const routeLabel = proxyRoute(String(info.routeMode || "direct")).label;
    return `
      <div class="lnch-settings">
        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Bright Data \u00b7 1min.ai only</h2><span>${useOnemin ? "on for 1min.ai" : "off \u00b7 Proxy tab used"}</span></div>
          <p class="lnch-help">Bright Data is the remote Chromium the <b>1min.ai tab</b> drives over CDP for signups, logins and API-key refreshes. <b>Nothing else uses it</b>: Viktor, chat and the Create tab never touch Bright Data. With the switch off, 1min.ai launches a local Chromium through the route saved on the <b>Proxy</b> tab (currently <b>${esc(routeLabel)}</b>).</p>
          <label class="lnch-check">
            <input type="checkbox" id="bd-use-onemin" data-brightdata-toggle ${useOnemin ? "checked" : ""} ${preview() ? "disabled" : ""} />
            <span><b>Use Bright Data for 1min.ai</b> \u2014 off uses the default Proxy tab route</span>
          </label>
          <div class="lnch-lane-meta" style="margin-top:8px">
            <span class="lnch-tag ${useOnemin ? "" : "bad"}">${useOnemin ? "Bright Data CDP" : "Proxy tab route"}</span>
            <span class="lnch-tag">1min.ai only</span>
          </div>
        </div>

        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Scraping Browser endpoint</h2><span>${info.configured ? "configured" : "not configured"}</span></div>
          <p class="lnch-help">Each 1min.ai run appends a fresh <b>-session-&lt;hex&gt;</b> when rotation is on, so every signup leaves through a new exit IP. These fields are only read when the switch above is on.</p>
          <form id="brightdata-form" autocomplete="off">
            <div class="lnch-field">
              <label for="bd-user">Zone username</label>
              <input class="lnch-input" id="bd-user" type="text" value="${esc(info.user || defaults.user || "")}" placeholder="${esc(defaults.user || "brd-customer-...-zone-...")}" spellcheck="false" ${preview() ? "disabled" : ""} />
              <p>Use the full Scraping Browser username, such as <code>brd-customer-...-zone-...</code>. Do not include a <code>-session-</code> suffix here; freeclaude adds one per run.</p>
            </div>
            <div class="lnch-field">
              <label for="bd-password">Zone password</label>
              <div class="lnch-token-row">
                <input class="lnch-input" id="bd-password" type="password" value="" placeholder="${info.hasPassword ? "Saved \u2014 leave blank to keep it" : "Bright Data zone password"}" ${preview() ? "disabled" : ""} />
                <button type="button" class="lnch-btn ghost" data-action="toggle-token" data-target="bd-password" ${preview() ? "disabled" : ""}>Show</button>
              </div>
            </div>
            <div class="lnch-grid-fields">
              <div class="lnch-field">
                <label for="bd-host">CDP host and port</label>
                <input class="lnch-input" id="bd-host" type="text" value="${esc(info.host || defaults.host || "brd.superproxy.io:9222")}" placeholder="brd.superproxy.io:9222" spellcheck="false" ${preview() ? "disabled" : ""} />
              </div>
              <div class="lnch-field">
                <label for="bd-country">Country (optional)</label>
                <input class="lnch-input" id="bd-country" type="text" value="${esc(info.country || "")}" placeholder="us" maxlength="2" spellcheck="false" ${preview() ? "disabled" : ""} />
                <p>Two-letter country code appended as <code>-country-xx</code>; leave blank for any exit.</p>
              </div>
            </div>
            <label class="lnch-check">
              <input type="checkbox" id="bd-rotate" ${info.rotate === false ? "" : "checked"} ${preview() ? "disabled" : ""} />
              <span>Use a fresh session id on every run</span>
            </label>
            <div class="lnch-actions-row" style="margin-top:12px">
              <button type="button" class="lnch-btn primary" data-action="brightdata-save" ${preview() ? "disabled" : ""}>Save Bright Data settings</button>
              <button type="button" class="lnch-btn" data-action="brightdata-test" ${preview() ? "disabled" : ""}>Test CDP</button>
              <button type="button" class="lnch-btn ghost" data-action="refresh" ${preview() ? "disabled" : ""}>${icon("refresh")}Refresh</button>
            </div>
          </form>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Endpoint</h2><span>${info.configured ? "ready for 1min.ai" : "needs credentials"}</span></div>
          <div class="lnch-path"><span class="lnch-path-label">CDP URL</span><span class="lnch-path-value" title="${esc(info.endpoint || "")}">${esc(info.endpoint || "not configured")}</span></div>
          <div class="lnch-path"><span class="lnch-path-label">Username</span><span class="lnch-path-value">${esc(info.user || "missing")}</span></div>
          <div class="lnch-path"><span class="lnch-path-label">Host</span><span class="lnch-path-value">${esc(info.host || "missing")}</span></div>
          <div class="lnch-path"><span class="lnch-path-label">Country</span><span class="lnch-path-value">${info.country ? esc(info.country) : "any"}</span></div>
          <div class="lnch-path"><span class="lnch-path-label">Rotation</span><span class="lnch-path-value">${info.rotate === false ? "off \u00b7 fixed session" : "fresh session every run"}</span></div>
          <p class="lnch-help" style="margin-top:10px">The password is stored with Windows DPAPI for this account. The saved settings are read by the host when the 1min.ai tab starts a run and the switch is on.</p>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Route test</h2><span>${last ? (last.ok ? "working" : "failed") : "not tested"}</span></div>
          ${last
            ? `<div class="lnch-path"><span class="lnch-path-label">Result</span><span class="lnch-path-value ${last.ok ? "" : "bad"}">${last.ok ? `exit IP ${esc(last.ip || "unknown")}` : esc(last.error || "connection failed")}</span></div>
               <div class="lnch-path"><span class="lnch-path-label">Timing</span><span class="lnch-path-value">${Number.isFinite(Number(last.ms)) ? `${esc(last.ms)} ms` : "\u2014"}${testAt ? ` \u00b7 ${esc(testAt)}` : ""}</span></div>`
            : `<p class="lnch-help">Press <b>Test CDP</b> to open one Bright Data browser page, load <code>api.ipify.org</code>, and report the exit IP.</p>`}
          <p class="lnch-help" style="margin-top:10px">A test can take several seconds while Bright Data starts a new remote browser session.</p>
        </div>

        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>How 1min.ai uses it</h2><span>one run, one exit</span></div>
          <div class="lnch-facts">
            <div><b>Only 1min.ai browser lane</b><span>Bright Data is used only for the 1min.ai tab's signup, login and key-refresh browser (when this switch is on). Viktor never uses Bright Data or any proxy: it always connects directly from this PC. Chat requests and 1min.ai API/media calls do not use Bright Data.</span></div>
            <div><b>Fresh session per run</b><span>With rotation on, the host appends <code>-session-&lt;8 hex&gt;</code> to the zone username for every run, so each signup exits from a new Bright Data IP.</span></div>
            <div><b>Remote Chromium</b><span>The Tencent slider is solved inside the Bright Data browser session; the API requests are sent from that same page so the captcha ticket and IP match.</span></div>
            <div><b>Off by default</b><span>When the switch is off, 1min.ai uses the Proxy tab route (Direct, Proxy list, Crawlbase or Custom) with a local Chromium.</span></div>
          </div>
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn ghost" data-action="goto-proxy" ${preview() ? "disabled" : ""}>${icon("external")}Proxy tab</button>
            <button type="button" class="lnch-btn ghost" data-action="goto-onemin" ${preview() ? "disabled" : ""}>${icon("external")}Open 1min.ai tab</button>
          </div>
        </div>
      </div>
    `;
  }

  function pageSettings() {
    const theme = window.FreeclaudeTheme;
    const mode = theme?.mode || "dark";
    const info = host();
    const paths = info?.paths || {};
    const laneRows = focusLanes();
    const upCount = laneRows.filter((row) => row.up).length;
    const cap = proxy();
    const freePool = Number(cap.free?.pool) || 0;
    const freeNote = String(cap.free?.note || "");
    const boot = bootstrapInfo() || {};
    const onemAuto = oneminAuto() || {};
    const cbAuto = crawlbaseAuto() || {};
    const autoEnabled = onemAuto.enabled !== false;
    const autoUsed = Number(onemAuto.used) || 0;
    const autoBusy = Boolean(onemAuto.creating || onemAuto.startup?.status === "creating");
    const autoEstimate = onemAuto.estimate || null;
    const cbStatus = String(cbAuto.status || "idle");
    const cbNote = String(cbAuto.note || "No Crawlbase token has been checked yet.");
    const bootRunning = Boolean(boot.running || cbAuto.running || autoBusy);

    return `
      <div class="lnch-settings">
        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Control room</h2><span>${bootRunning ? "checking\u2026" : "background checks"}</span></div>
          <div class="lnch-facts">
            <div><b>Startup check</b><span id="lnch-bootstrap-note">${esc(boot.note || "Startup checks have not run yet.")}</span></div>
            <div><b>Crawlbase token</b><span id="lnch-cb-note">${esc(cbNote)}${cbAuto.tokenTail ? ` (ends ${esc(cbAuto.tokenTail)})` : ""}</span></div>
            <div><b>1min.ai auto-create</b><span>${autoEnabled ? `On \u00b7 ${autoUsed} created today` : "Off"}${onemAuto.note ? ` \u00b7 ${esc(onemAuto.note)}` : ""}</span></div>
            <div><b>Viktor auto-create</b><span>${(info?.viktorAuto?.enabled ?? true) ? "On" : "Off"}${info?.viktorAuto?.note ? ` \u00b7 ${esc(info.viktorAuto.note)}` : ""}</span></div>
          </div>
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn" data-action="bootstrap-run" ${preview() || bootRunning ? "disabled" : ""}>${bootRunning ? `<span class="lnch-spinner" aria-hidden="true"></span>Checking\u2026` : `${icon("refresh")}Run startup checks`}</button>
            <button type="button" class="lnch-btn ghost" data-action="goto-proxy" ${preview() ? "disabled" : ""}>${icon("external")}Open Proxy</button>
          </div>
          <p class="lnch-help">Runs in the background after launch: a saved Crawlbase token is only tested unless it is missing or broken, and healthy 1min.ai accounts are only validated. A fresh 1min.ai account is added only when the chosen model costs more than your credits.</p>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>1min.ai auto-create</h2><span>${autoEnabled ? "On" : "Off"}</span></div>
          <p class="lnch-help">${esc(onemAuto.note || "When the chosen 1min.ai model costs more than the best saved account can cover, a fresh 1min.ai account is created and verified first.")}</p>
          <div class="lnch-path"><span class="lnch-path-label">Today</span><span class="lnch-path-value">${autoUsed} auto-created accounts today${onemAuto.cooldownSeconds ? ` \u00b7 next try in ${Number(onemAuto.cooldownSeconds)}s` : ""}</span></div>
          ${autoEstimate ? `<div class="lnch-path"><span class="lnch-path-label">Last quote</span><span class="lnch-path-value">${esc(autoEstimate.label || autoEstimate.model || "")} \u00b7 about ${Number(autoEstimate.credits || 0).toLocaleString("en-US")} credits per request</span></div>` : ""}
          ${onemAuto.lastError ? `<p class="lnch-help bad">${esc(onemAuto.lastError)}</p>` : ""}
          <div class="lnch-actions-row" style="margin-top:10px">
            <button type="button" class="lnch-btn ${autoEnabled ? "ghost" : "primary"}" data-action="onemin-auto-toggle" ${preview() ? "disabled" : ""}>${autoBusy ? `<span class="lnch-spinner" aria-hidden="true"></span>Working\u2026` : autoEnabled ? "Turn off auto-create" : "Turn on auto-create"}</button>
            <button type="button" class="lnch-btn ghost" data-action="onemin-auto-retry" ${preview() || autoBusy ? "disabled" : ""}>Check now</button>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Appearance</h2><span>Claude</span></div>
          <div class="lnch-theme active">
            <span class="theme-swatch" style="--swatch:#d97757;--swatch-2:#f0b49c"></span>
            <span>Claude \u00b7 one theme</span>
          </div>
          <div class="lnch-field" style="margin:14px 0 0">
            <label>Mode</label>
            <div class="lnch-filter" id="lnch-mode">
              <button type="button" data-mode="light" class="${mode === "light" ? "active" : ""}">Day</button>
              <button type="button" data-mode="dark" class="${mode === "dark" ? "active" : ""}">Night</button>
            </div>
            <p>One layout, two moods. The same switch sits at the bottom of the chat sidebar and on Ctrl+J.</p>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Host</h2><span>this window</span></div>
          <form id="host-form" autocomplete="off">
            <label class="lnch-check">
              <input type="checkbox" id="host-start" ${(info?.startOnLaunch ?? true) ? "checked" : ""} ${preview() ? "disabled" : ""} />
              <span>Start the accounts when freeclaude opens</span>
            </label>
            <label class="lnch-check">
              <input type="checkbox" id="host-chat" ${(info?.openChatOnLaunch ?? true) ? "checked" : ""} ${preview() ? "disabled" : ""} />
              <span>Open the chat window on launch</span>
            </label>
            <div class="lnch-field">
              <label>Chat server</label>
              <p>${esc(info?.chatUrl || "Not reporting a port yet.")}</p>
            </div>
            <div class="lnch-actions-row">
              <button type="button" class="lnch-btn primary" data-action="save-host" ${preview() ? "disabled" : ""}>Save settings</button>
              <button type="button" class="lnch-btn danger" data-action="quit" ${preview() ? "disabled" : ""}>${icon("power")}Quit freeclaude</button>
            </div>
            <p class="lnch-help" style="margin-top:10px">Quitting stops the accounts. Closing the chat window also stops them after a few seconds.</p>
          </form>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Proxy</h2><span>${esc(proxyRoute(String(cap.mode || "direct")).label)}</span></div>
          <div class="lnch-path"><span class="lnch-path-label">Route</span><span class="lnch-path-value">${esc(proxyRoute(String(cap.mode || "direct")).label)} \u00b7 ${esc(cap.mode === "pool" ? (freePool ? `${freePool} free exits` : "free list") : cap.mode === "crawlbase" ? (cap.crawlbase?.hasToken ? `${esc(cap.crawlbase.host || "smartproxy.crawlbase.com")}:${esc(cap.crawlbase.port || "8012")}` : "token needed") : cap.mode === "custom" ? (cap.configured ? `${cap.host}:${cap.port}` : "not configured") : "this PC")}</span></div>
          <p class="lnch-help">${cap.mode === "pool"
            ? "Free shared exits are downloaded when an account starts. They are often slow or dead and can see traffic."
            : cap.mode === "crawlbase"
              ? "Your Crawlbase Smart AI Proxy token, used by the 1min.ai browser and chat requests. The token is stored with Windows DPAPI."
              : cap.mode === "custom"
                ? "Your own exit, used by the 1min.ai browser and chat requests. The password is stored with Windows DPAPI."
                : "No proxy. The service uses this PC\u2019s IP, which gives five guest messages a day."}</p>
          ${cap.mode === "pool" && freeNote ? `<p class="lnch-help ${freePool ? "" : "bad"}">${esc(freeNote)}</p>` : ""}
          <div class="lnch-actions-row">
            <button type="button" class="lnch-btn ${cap.mode === "direct" ? "primary" : ""}" data-action="goto-proxy" ${preview() ? "disabled" : ""}>${icon("external")}Manage proxy</button>
          </div>
          <div class="lnch-actions-row" style="margin-top:10px">
            <a class="lnch-btn ghost" href="https://crawlbase.com/" target="_blank" rel="noreferrer">${icon("external")}Open Crawlbase</a>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Files</h2><span>where things live</span></div>
          ${[
            ["Data", paths.data],
            ["Bridge home", paths.bridge],
            ["Bridge code", paths.bridgeCode],
            ["Node", paths.node],
            ["UI", paths.ui],
            ["Host log", paths.hostLog],
            ["Bridge log", paths.bridgeLog],
          ].filter(([, value]) => value).map(([label, value]) => `
            <div class="lnch-path">
              <span class="lnch-path-label">${esc(label)}</span>
              <span class="lnch-path-value" title="${esc(value)}">${esc(value)}</span>
            </div>
          `).join("") || '<p class="lnch-help">The desktop host is not attached.</p>'}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn" data-action="open" data-target="data" ${preview() ? "disabled" : ""}>${icon("folder")}Open data folder</button>
            <button type="button" class="lnch-btn ghost" data-action="open" data-target="logs" ${preview() ? "disabled" : ""}>${icon("folder")}Open logs</button>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Accounts</h2><span>${upCount} of ${laneRows.length} running</span></div>
          ${laneRows.map((row) => `
            <div class="lnch-path">
              <span class="lnch-path-label">${esc(row.label || row.id)}</span>
              <span class="lnch-path-value">${row.up ? "running" : "stopped"}${row.accounts === undefined ? "" : ` \u00b7 ${esc(row.accounts)} account${Number(row.accounts) === 1 ? "" : "s"}`}</span>
            </div>`).join("") || '<p class="lnch-help">The desktop host is not attached.</p>'}
          <p class="lnch-help" style="margin-top:10px">Viktor starts and stops from the Viktor page; 1min.ai accounts from the 1min.ai page.</p>
        </div>

        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Host log</h2><span>${esc(paths.bridgeLog || "live output")}</span></div>
          <details class="lnch-runlog" data-log="host"${L.openLogs.host ? " open" : ""}>
            <summary><span>Show host log</span><span>${L.log ? "saved" : "empty"}</span></summary>
            <pre class="lnch-log" id="lnch-log">${esc(L.log || "The bridge has not written a log yet.")}</pre>
          </details>
          <div class="lnch-actions-row" style="margin-top:10px">
            <button type="button" class="lnch-btn" data-action="refresh-log" ${preview() ? "disabled" : ""}>${icon("refresh")}Refresh log</button>
            <button type="button" class="lnch-btn ghost" data-action="open" data-target="logs" ${preview() ? "disabled" : ""}>${icon("folder")}Open log folder</button>
          </div>
        </div>
      </div>

      <div class="lnch-section-title"><h2>About</h2><span>unofficial</span></div>
      <div class="lnch-note">
        <b>freeclaude</b> is an independent, unofficial client. It is not affiliated with, endorsed by, or supported by Anthropic, OpenAI, Google, Moonshot, xAI, Z.ai or Alibaba. Model and product names belong to their owners and are used only to describe compatibility. You supply the access; the app connects to it locally.
     </div>
    `;
  }

  function pageHelp() {
    const info = host();
    const paths = info?.paths || {};
    const report = String(L.statusReport || "");
    return `
      <div class="lnch-settings">
        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Status report</h2><span>${L.statusReportAt ? `generated ${esc(L.statusReportAt)}` : "for sharing or bug reports"}</span></div>
          <p class="lnch-help">Builds a copyable report with the app version, paths, proxy route, account and service status, setup progress and the latest logs. Tokens, passwords, API keys and DPAPI blobs are left out, and email addresses are masked.</p>
          <div class="lnch-actions-row" style="margin-top:10px">
            <button type="button" class="lnch-btn primary" data-action="status-report" ${preview() ? "disabled" : ""}>${L.statusReportBusy ? `<span class="lnch-spinner" aria-hidden="true"></span>Generating\u2026` : `${icon("copy")}Generate status report`}</button>
            <button type="button" class="lnch-btn" data-action="copy" data-copy="${esc(report)}" ${report ? "" : "disabled"}>${icon("copy")}Copy report</button>
            <button type="button" class="lnch-btn ghost" data-action="download-report" ${report ? "" : "disabled"}>${icon("down")}Download .txt</button>
          </div>
          ${report ? `<pre class="lnch-log lnch-report" id="status-report-text">${esc(report)}</pre>` : `<p class="lnch-help" style="margin-top:10px">No report generated yet. Press Generate status report when you need one.</p>`}
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>How setup works</h2><span>5 steps</span></div>
          <div class="lnch-step done"><span class="lnch-step-num">1</span><div class="lnch-step-main"><b>Check the proxy route (optional)</b><small>Direct + your own VPN is recommended; no proxy account is required and Viktor never uses a proxy. If a saved Crawlbase or Custom route is missing credentials or fails its test, Setup switches to Direct and keeps your saved settings.</small></div></div>
          <div class="lnch-step done"><span class="lnch-step-num">2</span><div class="lnch-step-main"><b>Set up MailFarm (pauses for VoidCaptcha)</b><small>Setup checks for a saved VoidCaptcha API key and stops here if one is missing. Once saved, MailFarm creates or refreshes its own dynv6 account and API key, a live *.dynv6.net domain and its readable inbox &mdash; no extra MailFarm install or credentials required.</small></div></div>
          <div class="lnch-step done"><span class="lnch-step-num">3</span><div class="lnch-step-main"><b>Create a 1min.ai account</b><small>A fresh MailFarm address is minted on the live domain, then a 1min.ai account is created, verified via the emailed password and its API key saved. Healthy saved accounts are reused. 1min.ai serves the Create tab only.</small></div></div>
          <div class="lnch-step done"><span class="lnch-step-num">4</span><div class="lnch-step-main"><b>Create a Viktor account</b><small>If no usable Viktor login is saved, one is created through MailFarm + native Edge running off-screen and always direct (never proxied). Viktor is the chat lane.</small></div></div>
          <div class="lnch-step done"><span class="lnch-step-num">5</span><div class="lnch-step-main"><b>Check accounts + start services</b><small>Saved 1min.ai keys are tested and refreshed only when broken, then the 1min.ai and Viktor services are started or restarted.</small></div></div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Common fixes</h2><span>quick checks</span></div>
          <div class="lnch-facts">
            <div><b>Proxy route failing?</b><span>The Proxy tab is optional: keep <em>Direct</em> and turn on your own VPN in Windows if chat or 1min.ai is refused or rate-limited. Crawlbase, the free Proxy list and Custom exits remain available; a failing Crawlbase token is deleted on the Proxy page and Setup falls back to Direct automatically. Viktor never uses a proxy.</span></div>
            <div><b>1min.ai account missing?</b><span>Open the 1min.ai page and press Create account, or run Setup again. Healthy saved accounts are reused, not recreated. 1min.ai serves the Create tab only.</span></div>
            <div><b>Viktor not starting?</b><span>Open the Viktor page, check MailFarm and the account rows, then use Create account or the Refresh service button. Dead accounts can be removed from the same page; out-of-funds logins are replaced automatically when auto-create is on.</span></div>
            <div><b>Setup paused at MailFarm?</b><span>Paste a VoidCaptcha API key on the Setup page (or the MailFarm page), save it, then press Retry setup. Get a key at voidcaptcha.com/signup.</span></div>
            <div><b>Something else broken?</b><span>Press <em>Run startup checks</em> on Settings. It only provisions things that are missing or broken. Generate a status report above if you need to ask for help.</span></div>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Folders and logs</h2><span>where things live</span></div>
          ${[
            ["Data", paths.data],
            ["Host log", paths.hostLog],
            ["UI", paths.ui],
          ].filter(([, value]) => value).map(([label, value]) => `
            <div class="lnch-path">
              <span class="lnch-path-label">${esc(label)}</span>
              <span class="lnch-path-value" title="${esc(value)}">${esc(value)}</span>
            </div>`).join("") || '<p class="lnch-help">The desktop host is not attached.</p>'}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn" data-action="open" data-target="data" ${preview() ? "disabled" : ""}>${icon("folder")}Open data folder</button>
            <button type="button" class="lnch-btn ghost" data-action="open" data-target="logs" ${preview() ? "disabled" : ""}>${icon("folder")}Open logs</button>
            <button type="button" class="lnch-btn ghost" data-action="goto-settings" ${preview() ? "disabled" : ""}>${icon("settings")}Open Settings</button>
          </div>
          <p class="lnch-help" style="margin-top:10px">Version ${esc(info?.version || "unknown")}. The app is an independent, unofficial client and is not affiliated with Anthropic, OpenAI, Viktor, 1min.ai, Crawlbase or Bright Data.</p>
        </div>
      </div>
    `;
  }

  /* ----------------------------------------------------------------- shell */

  function render() {
    const box = root();
    if (!box || box.hidden) return;
    const pages = {
      setup: pageSetup,
      lanes: pageProxy,
        onemin: pageOnemin,
      viktor: pageViktor,
      mailfarm: pageMailfarm,
      brightdata: pageBrightdata,
      models: pageModels,
      tools: pageTools,
      settings: pageSettings,
      help: pageHelp,
    };
    const page = NAV.find((row) => row.id === L.page) || NAV[0];
    el("lnch-eyebrow").textContent =
      page.group === "Start here" ? "Start here"
      : page.group === "Support" ? "Support \u00b7 help"
      : "Settings \u00b7 control room";
    el("lnch-title").textContent = page.label;
    el("lnch-actions").innerHTML = `
      <button type="button" class="lnch-btn ghost" data-action="refresh">${icon("refresh")}Refresh</button>
      <button type="button" class="lnch-btn" data-action="close" title="Back to chat">${icon("back")}Close</button>
    `;
    // A background load, Refresh or route switch rebuilds this panel. Keep
    // whatever is already typed in the proxy and MailFarm forms so credentials
    // cannot be wiped halfway through entering them.
    const typed = {};
    document
      .querySelectorAll("#lnch-body #proxy-form input, #lnch-body #proxy-form textarea, #lnch-body #mailfarm-key-form input, #lnch-body #mailfarm-domain-form input")
      .forEach((node) => {
        if (node.id) typed[node.id] = node.value;
      });
    el("lnch-body").innerHTML = previewNote() + notice() + (pages[L.page] || pageProxy)();
    Object.entries(typed).forEach(([id, value]) => {
      if (!value) return;
      const node = el(id);
      if (node && !node.value) node.value = value;
    });
    box.querySelectorAll("details[data-log]").forEach((details) => {
      details.addEventListener("toggle", () => {
        L.openLogs[details.dataset.log || "log"] = details.open;
      });
    });
    paintNav();
    paintStatus();
    wire();
  }

  function paintNav() {
    const nav = el("lnch-nav");
    if (!nav) return;
    let group = "";
    nav.innerHTML = NAV.map((row) => {
      const label = row.group && row.group !== group
        ? `<div class="lnch-nav-label">${esc(row.group)}</div>`
        : "";
      group = row.group || group;
      return `${label}<button type="button" data-page="${row.id}" class="${row.id === L.page ? "active" : ""}">${icon(row.icon)}${row.label}</button>`;
    }).join("");
  }

  function paintStatus() {
    const online = L.state?.network?.online;
    const status = el("lnch-status");
    if (!status) return;
    const badge = laneBadge();
    status.innerHTML = `
      <span class="lnch-status-item"><span class="dot ${badge.dot}"></span><b>${esc(badge.label)}</b></span>
      <span class="lnch-status-item"><b>${countModels()}</b> model families</span>
      <span class="lnch-status-item"><span class="dot ${online === false ? "bad" : "ok"}"></span>${online === false ? "no internet" : "internet ok"}</span>
      ${preview() ? '<span class="lnch-status-item preview-item"><b>preview data</b></span>' : ""}
      <span class="lnch-status-spacer"></span>
      <span class="lnch-status-item">freeclaude \u00b7 independent client</span>
    `;
  }

  function wire() {
    const scope = root();
    if (!scope) return;
    scope.onclick = (event) => {
      const themeButton = event.target.closest("[data-theme-id]");
      if (themeButton) {
        window.FreeclaudeTheme?.set(themeButton.dataset.themeId);
        render();
        return;
      }
      const modeButton = event.target.closest("#lnch-mode [data-mode]");
      if (modeButton) {
        window.FreeclaudeTheme?.setMode(modeButton.dataset.mode);
        render();
        return;
      }
      const filter = event.target.closest("[data-filter]");
      if (filter) {
        L.laneFilter = filter.dataset.filter;
        render();
        return;
      }
      const routeButton = event.target.closest("[data-route]");
      if (routeButton) {
        L.proxyMode = routeButton.dataset.route;
        L.proxyTest = null;
        render();
        return;
      }
      const action = event.target.closest("[data-action]");
      if (!action) return;
      const kind = action.dataset.action;

      if (kind === "refresh") {
        if (L.page === "lanes") load();
        else load();
      }
      else if (kind === "refresh-log") loadLog();
      else if (kind === "close" || kind === "chat") closeLauncher();
      else if (kind === "setup-start") setupStart(action);
      else if (kind === "setup-stop") setupStop(action);
      else if (kind === "setup-save-voidcaptcha") setupSaveVoidcaptcha(action);
      else if (kind === "setup-chat") {
        closeLauncher();
        document.getElementById("view-chat")?.click();
      }
      else if (kind === "save-proxy") saveProxy(action);
      else if (kind === "clear-proxy") clearProxy(action);
      else if (kind === "toggle-token") {
        const input = el(action.dataset.target || "px-token");
        if (input) {
          const show = input.type === "password";
          input.type = show ? "text" : "password";
          action.textContent = show ? "Hide" : "Show";
        }
      }
      else if (kind === "test-route") testProxyRoute(action);
      else if (kind === "onemin-run") oneminRun(action);
      else if (kind === "onemin-stop") oneminStop(action);
      else if (kind === "onemin-refresh-keys") oneminRefreshKeys(action);
      else if (kind === "onemin-delete-account") oneminDeleteAccount(action.dataset.email || "", action);
      else if (kind === "onemin-auto-toggle") oneminAutoToggle(action);
      else if (kind === "onemin-auto-retry") oneminAutoRetry(action);
      else if (kind === "viktor-run") viktorRun(action);
      else if (kind === "viktor-stop") viktorStop(action);
      else if (kind === "viktor-refresh-keys") viktorRefreshKeys(action);
      else if (kind === "viktor-delete-account") viktorDeleteAccount(action.dataset.email || "", action);
      else if (kind === "viktor-delete-dead") viktorDeleteDead(action);
      else if (kind === "viktor-auto-toggle") viktorAutoToggle(action);
      else if (kind === "viktor-auto-retry") viktorAutoRetry(action);
      else if (kind === "mailfarm-ensure") mailfarmEnsure(action);
      else if (kind === "mailfarm-cancel") mailfarmCancel(action);
      else if (kind === "mailfarm-save-key") mailfarmSaveKey(action, false);
      else if (kind === "mailfarm-clear-key") mailfarmSaveKey(action, true);
      else if (kind === "mailfarm-create-domain") mailfarmCreateDomain(action);
      else if (kind === "mailfarm-verify") mailfarmVerify(action);
      else if (kind === "crawlbase-get") crawlbaseGet(action);
      else if (kind === "crawlbase-cancel") crawlbaseCancel(action);
      else if (kind === "bootstrap-run") bootstrapRun(action);
      else if (kind === "brightdata-save") brightdataSave(action);
      else if (kind === "brightdata-test") brightdataTest(action);
      else if (kind === "goto-onemin") {
        L.page = "onemin";
        L.notice = "";
        L.noticeKind = "";
        render();
        load();
      }
      else if (kind === "goto-brightdata") {
        L.page = "brightdata";
        L.notice = "";
        L.noticeKind = "";
        render();
        load();
      }
      else if (kind === "goto-mailfarm") {
        L.page = "mailfarm";
        L.notice = "";
        L.noticeKind = "";
        render();
        load();
      }
      else if (kind === "repair") repairAll(action);
      else if (kind === "goto-proxy") {
        L.page = "lanes";
        L.notice = "";
        L.noticeKind = "";
        render();
        load();
      }
      else if (kind === "goto-models") {
        L.page = "models";
        L.notice = "";
        L.noticeKind = "";
        render();
        load();
      }
      else if (kind === "goto-settings") {
        L.page = "settings";
        L.notice = "";
        L.noticeKind = "";
        render();
        load();
      }
      else if (kind === "save-host") saveHost(action);
      else if (kind === "status-report") generateStatusReport(action);
      else if (kind === "download-report") downloadStatusReport();
      else if (kind === "tools-save") toolsSave();
      else if (kind === "tools-add") toolsAdd(action.dataset.kind || "mcp");
      else if (kind === "tools-remove") toolsRemove(action.dataset.kind || "mcp", Number.parseInt(action.dataset.index, 10));
      else if (kind === "tools-test") toolsTest(action.dataset.kind || "mcp", Number.parseInt(action.dataset.index, 10));
      else if (kind === "tools-reload") toolsReload();
      else if (kind === "open") openTarget(action);
      else if (kind === "quit") quitApp(action);
      else if (kind === "copy") copyText(action.dataset.copy || "", action);
    };
    scope.onsubmit = (event) => event.preventDefault();
    scope.onchange = (event) => {
      const bdToggle = event.target.closest("[data-brightdata-toggle]");
      if (bdToggle) brightdataToggle(bdToggle);
    };

    const search = el("lnch-search");
    if (search) {
      search.oninput = () => {
        L.query = search.value;
        const hasFocus = document.activeElement === search;
        const at = search.selectionStart;
        render();
        if (hasFocus) {
          const next = el("lnch-search");
          next?.focus();
          try { next?.setSelectionRange(at, at); } catch { /* ignore */ }
        }
      };
    }
  }

  /* --------------------------------------------------------------- actions */

  async function setupSaveVoidcaptcha(button) {
    if (preview()) return previewAction(button);
    const input = el("setup-voidcaptcha");
    const key = String(input?.value || "").trim();
    if (!key) {
      L.notice = "Paste a VoidCaptcha API key first.";
      L.noticeKind = "bad";
      render();
      return;
    }
    await busy(button, "Saving\u2026", async () => {
      try {
        const saved = await post("/api/host/mailfarm/settings", { voidcaptcha_key: key });
        if (saved?.mailfarm) L.mailfarm = saved.mailfarm;
        const started = await post("/api/host/setup/start", {});
        if (started?.setup) L.setup = started.setup;
        L.notice = "VoidCaptcha key saved. Setup is continuing from MailFarm.";
        L.noticeKind = "ok";
      } catch (error) {
        L.notice = error.message || "The VoidCaptcha key could not be saved.";
        L.noticeKind = "bad";
      }
    });
    render();
    pollSetup();
  }

  async function setupStart(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Starting\u2026", async () => {
      try {
        const result = await post("/api/host/setup/start", {});
        if (result?.setup) L.setup = result.setup;
        L.notice = result?.message || "Setup started.";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "Setup could not start.";
        L.noticeKind = "bad";
      }
    });
    render();
    pollSetup();
  }

  async function setupStop(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Stopping\u2026", async () => {
      try {
        const result = await post("/api/host/setup/stop", {});
        if (result?.setup) L.setup = result.setup;
        L.notice = "Setup stopped.";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "Setup did not respond.";
        L.noticeKind = "bad";
      }
    });
    render();
    load();
  }

  function pollSetup() {
    clearTimeout(L.setupPoll);
    const tick = async () => {
      if (L.page !== "setup") {
        L.setupPoll = 0;
        return;
      }
      await load();
      const info = L.setup;
      if (info?.running) {
        L.setupPoll = setTimeout(tick, 3000);
        return;
      }
      L.setupPoll = 0;
      if (info?.status === "done") {
        L.notice = info.note || "Setup finished. Chat is ready.";
        L.noticeKind = "ok";
      } else if (info?.status === "blocked") {
        L.notice = info.note || "Setup paused for your input.";
        L.noticeKind = "";
      } else if (info?.status === "failed") {
        L.notice = info.lastError || info.note || "Setup needs attention. Press the button to retry.";
        L.noticeKind = "bad";
      }
      render();
    };
    L.setupPoll = setTimeout(tick, 1200);
  }

  async function oneminRun(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Starting\u2026", async () => {
      try {
        const result = await post("/api/host/onemin/run", {});
        if (result?.onemin) L.onemin = result.onemin;
        L.notice = result?.message || "1min.ai run started.";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "1min.ai could not start.";
        L.noticeKind = "bad";
      }
    });
    render();
    pollOnemin();
  }

  async function oneminRefreshKeys(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Refreshing\u2026", async () => {
      try {
        const result = await post("/api/host/onemin/accounts", { action: "refresh-keys" });
        if (result?.onemin) L.onemin = result.onemin;
        L.notice = result?.message || "1min.ai API keys refreshed.";
        L.noticeKind = result?.ok === false ? "bad" : "ok";
      } catch (error) {
        L.notice = error.message || "Could not refresh 1min.ai API keys.";
        L.noticeKind = "bad";
      }
    });
    render();
    load();
  }

  async function oneminStop(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Stopping\u2026", async () => {
      try {
        const result = await post("/api/host/onemin/stop", {});
        if (result?.onemin) L.onemin = result.onemin;
        L.notice = "1min.ai run stop requested.";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "1min.ai did not respond.";
        L.noticeKind = "bad";
      }
    });
    render();
    load();
  }

  async function oneminDeleteAccount(email, button) {
    if (preview()) return previewAction(button);
    if (!email) return;
    const ok = await fcConfirm(
      `Delete ${email} from this app? This removes the saved 1min.ai credentials from this app; it does not delete the remote account.`,
      { title: "Delete 1min.ai account", confirmLabel: "Delete account", danger: true },
    );
    if (!ok) return;
    await busy(button, "Deleting\u2026", async () => {
      try {
        const result = await post("/api/host/onemin/accounts", { action: "delete", email });
        if (result?.onemin) L.onemin = result.onemin;
        L.notice = result?.message || "Account deleted.";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "Could not delete the 1min.ai account.";
        L.noticeKind = "bad";
      }
    });
    render();
  }

  function pollOnemin() {
    clearTimeout(L.oneminPoll);
    const tick = async () => {
      if (L.page !== "onemin") {
        L.oneminPoll = 0;
        return;
      }
      await load();
      const info = L.onemin;
      if (info?.running) {
        L.oneminPoll = setTimeout(tick, 5000);
        return;
      }
      L.oneminPoll = 0;
      if (info?.status === "done") {
        L.notice = info.note || "1min.ai account created and login verified.";
        L.noticeKind = "ok";
      } else if (info?.lastError) {
        L.notice = info.lastError;
        L.noticeKind = "bad";
      }
      render();
    };
    L.oneminPoll = setTimeout(tick, 1500);
  }

  async function viktorRun(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Starting\u2026", async () => {
      try {
        const result = await post("/api/host/viktor/run", {});
        if (result?.viktor) L.viktor = result.viktor;
        L.notice = result?.message || "Viktor run started.";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "Viktor could not start.";
        L.noticeKind = "bad";
      }
    });
    render();
    pollViktor();
  }

  async function viktorStop(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Stopping\u2026", async () => {
      try {
        const result = await post("/api/host/viktor/stop", {});
        if (result?.viktor) L.viktor = result.viktor;
        L.notice = "Viktor run stopping\u2026";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "Viktor could not stop.";
        L.noticeKind = "bad";
      }
    });
    render();
    pollViktor();
  }

  async function viktorRefreshKeys(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Checking\u2026", async () => {
      try {
        const result = await post("/api/host/viktor/accounts", { action: "refresh-keys" });
        if (result?.viktor) L.viktor = result.viktor;
        L.notice = result?.message || "Viktor logins checked.";
        L.noticeKind = result?.errors?.length ? "bad" : "ok";
      } catch (error) {
        L.notice = error.message || "Viktor logins could not be checked.";
        L.noticeKind = "bad";
      }
    });
    render();
    await load();
  }

  async function viktorDeleteAccount(email, button) {
    if (preview()) return previewAction(button);
    if (!email) return;
    const ok = await fcConfirm(
      `Delete ${email} from Viktor? This removes its saved login from this app; it does not delete the remote Viktor account.`,
      { title: "Delete Viktor account", confirmLabel: "Delete account", danger: true },
    );
    if (!ok) return;
    await busy(button, "Deleting\u2026", async () => {
      try {
        const result = await post("/api/host/viktor/accounts", { action: "delete", email });
        if (result?.viktor) L.viktor = result.viktor;
        L.notice = result?.message || "Viktor account deleted.";
        L.noticeKind = "ok";
      } catch (error) {
        L.notice = error.message || "The Viktor account could not be deleted.";
        L.noticeKind = "bad";
      }
    });
    render();
    await load();
  }

  async function viktorDeleteDead(button) {
    if (preview()) return previewAction(button);
    const ok = await fcConfirm(
      "Delete all dead or expired Viktor logins from this app? This removes their saved credentials; it does not delete the remote accounts.",
      { title: "Delete dead Viktor accounts", confirmLabel: "Delete dead accounts", danger: true },
    );
    if (!ok) return;
    await busy(button, "Deleting\u2026", async () => {
      try {
        const result = await post("/api/host/viktor/accounts", { action: "delete-dead" });
        if (result?.viktor) L.viktor = result.viktor;
        L.notice = result?.message || "Dead Viktor accounts deleted.";
        L.noticeKind = "ok";
      } catch (error) {
        L.notice = error.message || "The dead Viktor accounts could not be deleted.";
        L.noticeKind = "bad";
      }
    });
    render();
    await load();
  }

  function pollViktor() {
    clearTimeout(L.viktorPoll);
    const tick = async () => {
      if (L.page !== "viktor") {
        L.viktorPoll = 0;
        return;
      }
      await load();
      const info = L.viktor;
      if (info?.running) {
        L.viktorPoll = setTimeout(tick, 4000);
        return;
      }
      L.viktorPoll = 0;
      if (info?.status === "done") {
        L.notice = info.note || "Viktor account created.";
        L.noticeKind = "ok";
      } else if (info?.lastError) {
        L.notice = info.lastError;
        L.noticeKind = "bad";
      }
      render();
    };
    L.viktorPoll = setTimeout(tick, 1500);
  }

  async function viktorAutoToggle(button) {
    if (preview()) return previewAction(button);
    const current = L.viktor?.auto || host()?.viktorAuto || {};
    const enabled = current.enabled === false;
    await busy(button, "Saving\u2026", async () => {
      try {
        const result = await post("/api/host/viktor/auto", { enabled });
        if (result?.auto) {
          if (L.viktor) L.viktor.auto = result.auto;
          if (L.host) L.host.viktorAuto = result.auto;
        }
        L.notice = result?.message || "Viktor auto-create setting saved.";
        L.noticeKind = "ok";
      } catch (error) {
        L.notice = error.message || "The Viktor auto-create setting could not be saved.";
        L.noticeKind = "bad";
      }
    });
    render();
    load();
  }

  async function viktorAutoRetry(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Starting\u2026", async () => {
      try {
        const result = await post("/api/host/viktor/auto/retry", {});
        if (result?.auto && L.viktor) L.viktor.auto = result.auto;
        L.notice = result?.message || "Viktor auto-create check requested.";
        L.noticeKind = result?.started ? "" : "bad";
      } catch (error) {
        L.notice = error.message || "Viktor auto-create could not start.";
        L.noticeKind = "bad";
      }
    });
    render();
    await load();
    if (L.viktor?.running) pollViktor();
  }

  async function mailfarmEnsure(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Starting\u2026", async () => {
      try {
        const result = await post("/api/host/mailfarm/dynv6", {});
        if (result?.mailfarm) L.mailfarm = result.mailfarm;
        L.notice = result?.message || "MailFarm is creating or refreshing the dynv6 key.";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "MailFarm could not start the dynv6 key job.";
        L.noticeKind = "bad";
      }
    });
    render();
    pollMailfarm();
  }

  async function mailfarmCancel(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Stopping\u2026", async () => {
      try {
        const result = await post("/api/host/mailfarm/cancel", {});
        if (result?.mailfarm) L.mailfarm = result.mailfarm;
        L.notice = result?.message || "Stopping the MailFarm job\u2026";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "MailFarm did not stop the job.";
        L.noticeKind = "bad";
      }
    });
    render();
    pollMailfarm();
  }

  async function mailfarmSaveKey(button, clear) {
    if (preview()) return previewAction(button);
    const input = el("mailfarm-voidcaptcha");
    const key = clear ? "" : String(input?.value || "").trim();
    if (!clear && !key) {
      L.notice = "Paste a VoidCaptcha API key first.";
      L.noticeKind = "bad";
      render();
      return;
    }
    await busy(button, clear ? "Clearing\u2026" : "Saving\u2026", async () => {
      try {
        const result = await post("/api/host/mailfarm/settings", { voidcaptcha_key: key });
        if (result?.mailfarm) L.mailfarm = result.mailfarm;
        L.notice = result?.message || (clear ? "VoidCaptcha key cleared." : "VoidCaptcha key saved.");
        L.noticeKind = "ok";
      } catch (error) {
        L.notice = error.message || "The VoidCaptcha key could not be saved.";
        L.noticeKind = "bad";
      }
    });
    render();
  }

  async function mailfarmCreateDomain(button) {
    if (preview()) return previewAction(button);
    const input = el("mailfarm-domain-label");
    const label = String(input?.value || "").trim();
    if (!label) {
      L.notice = "Enter a domain label first, like shop.";
      L.noticeKind = "bad";
      render();
      return;
    }
    await busy(button, "Starting\u2026", async () => {
      try {
        const result = await post("/api/host/mailfarm/domain", { domain: label });
        if (result?.mailfarm) L.mailfarm = result.mailfarm;
        L.notice = result?.message || "MailFarm is creating the domain\u2026";
        L.noticeKind = "";
        const field = el("mailfarm-domain-label");
        if (field) field.value = "";
      } catch (error) {
        L.notice = error.message || "MailFarm could not start the domain job.";
        L.noticeKind = "bad";
      }
    });
    render();
    pollMailfarm();
  }

  async function mailfarmVerify(button) {
    if (preview()) return previewAction(button);
    const domain = String(button?.dataset?.domain || "").trim();
    await busy(button, "Retrying\u2026", async () => {
      try {
        const payload = domain ? { domain } : {};
        const result = await post("/api/host/mailfarm/verify", payload);
        if (result?.mailfarm) L.mailfarm = result.mailfarm;
        L.notice = result?.message || (domain ? `Retrying ${domain}\u2026` : "Checking domain DNS\u2026");
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "MailFarm could not verify the domain.";
        L.noticeKind = "bad";
      }
    });
    render();
    pollMailfarm();
  }

  function pollMailfarm() {
    clearTimeout(L.mailfarmPoll);
    const tick = async () => {
      if (L.page !== "mailfarm") {
        L.mailfarmPoll = 0;
        return;
      }
      await load();
      const job = L.mailfarm?.job;
      const active = job && ["queued", "running"].includes(String(job.status || ""));
      if (active) {
        L.mailfarmPoll = setTimeout(tick, 1800);
        return;
      }
      L.mailfarmPoll = 0;
      if (job?.status === "done") {
        const r = job.result || {};
        L.notice = job.kind === "domain"
          ? `Domain ready: ${r.domain || ""}${r.address ? ` \u00b7 ${r.address}` : ""}`
          : "dynv6 API key is ready.";
        L.noticeKind = "ok";
      } else if (job?.status === "failed") {
        L.notice = job.error || job.message || "MailFarm job failed.";
        L.noticeKind = "bad";
      } else if (job?.status === "cancelled") {
        L.notice = job.message || "MailFarm job stopped.";
        L.noticeKind = "";
      }
      render();
    };
    L.mailfarmPoll = setTimeout(tick, 1500);
  }

  async function crawlbaseGet(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Starting\u2026", async () => {
      // On the Proxy page the button finishes the whole step: token saved,
      // tested and set as the active Crawlbase route.  From Setup it only
      // mints the token; Setup's next step plugs the route in.
      const activate = L.page === "lanes";
      const result = await post("/api/host/crawlbase/get", { activate });
      if (result?.crawlbase && L.host) {
        L.host.crawlbase = result.crawlbase;
        if (L.host.proxy?.crawlbase && typeof result.crawlbase.hasToken === "boolean") {
          L.host.proxy.crawlbase.hasToken = result.crawlbase.hasToken;
          if (result.crawlbase.tokenTail) L.host.proxy.crawlbase.tokenTail = result.crawlbase.tokenTail;
        }
      }
      L.notice = result?.crawlbase?.running
        ? "Getting a Crawlbase Smart AI Proxy token in the background\u2026"
        : result?.message || result?.crawlbase?.note || "Crawlbase token request finished.";
      L.noticeKind = result?.crawlbase?.status === "failed" ? "bad" : "";
    });
    render();
    if (L.host?.crawlbase?.running) pollCrawlbase();
    else load();
  }

  async function crawlbaseCancel(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Stopping\u2026", async () => {
      const result = await post("/api/host/crawlbase/cancel", {});
      if (result?.crawlbase && L.host) L.host.crawlbase = result.crawlbase;
      L.notice = result?.message || "Crawlbase token automation stopped.";
      L.noticeKind = "";
    });
    render();
  }

  async function bootstrapRun(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Checking\u2026", async () => {
      const result = await post("/api/host/bootstrap", { force: true });
      if (result?.bootstrap && L.host) L.host.bootstrap = result.bootstrap;
      L.notice = "Startup checks running in the background\u2026";
      L.noticeKind = "";
    });
    render();
    pollSettings();
    if (L.host?.crawlbase?.running || L.host?.crawlbase?.status === "working") pollCrawlbase();
  }

  async function oneminAutoToggle(button) {
    if (preview()) return previewAction(button);
    const current = oneminAuto();
    const enabled = !(current?.enabled !== false);
    await busy(button, "Saving\u2026", async () => {
      const result = await post("/api/host/onemin/auto", { enabled });
      if (result?.auto && L.host) L.host.oneminAuto = result.auto;
      L.notice = result?.message || (enabled ? "Auto-create turned on." : "Auto-create turned off.");
      L.noticeKind = "ok";
      await load();
    });
  }

  async function oneminAutoRetry(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Checking\u2026", async () => {
      const result = await post("/api/host/onemin/auto/retry", {});
      if (result?.auto && L.host) L.host.oneminAuto = result.auto;
      L.notice = result?.message || "Re-checking the chosen model against your 1min.ai credits.";
      L.noticeKind = "";
    });
    render();
    pollSettings();
  }

  async function brightdataSave(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Saving\u2026", async () => {
      try {
        const result = await post("/api/host/brightdata/save", {
          user: readValue("bd-user"),
          password: readValue("bd-password"),
          host: readValue("bd-host"),
          country: readValue("bd-country"),
          rotate: readChecked("bd-rotate"),
          useForOnemin: readChecked("bd-use-onemin"),
        });
        if (result?.brightdata) L.brightdata = result.brightdata;
        L.notice = result?.message || "Bright Data settings saved.";
        L.noticeKind = "ok";
      } catch (error) {
        L.notice = error.message || "Bright Data settings could not be saved.";
        L.noticeKind = "bad";
      }
    });
    render();
    load();
  }

  async function brightdataToggle(input) {
    if (preview()) return previewAction(input);
    const on = Boolean(input.checked);
    try {
      const result = await post("/api/host/brightdata/toggle", { useForOnemin: on });
      if (result?.brightdata) L.brightdata = result.brightdata;
      L.notice = result?.message || (on
        ? "Bright Data is now used for 1min.ai."
        : "1min.ai now uses the default Proxy tab route.");
      L.noticeKind = "ok";
    } catch (error) {
      input.checked = !on;
      L.notice = error.message || "The Bright Data switch could not be saved.";
      L.noticeKind = "bad";
    }
    render();
    load();
  }

  async function brightdataTest(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Testing\u2026", async () => {
      try {
        const result = await post("/api/host/brightdata/test", {});
        if (result?.brightdata) L.brightdata = result.brightdata;
        else if (L.brightdata && result?.lastTest) L.brightdata = { ...L.brightdata, lastTest: result.lastTest };
        L.notice = result?.message || (result?.lastTest?.ok ? "Bright Data CDP works." : "Bright Data CDP test failed.");
        L.noticeKind = result?.lastTest?.ok ? "ok" : "bad";
      } catch (error) {
        L.notice = error.message || "The Bright Data CDP test did not finish.";
        L.noticeKind = "bad";
      }
    });
    render();
    load();
  }

  async function repairAll(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Fixing\u2026", async () => {
      try {
        const result = await post("/api/host/repair", {});
        L.repair = result;
        L.notice = result?.message || "Fix all finished.";
        L.noticeKind = "ok";
      } catch (error) {
        L.notice = error.message || "Fix all did not finish.";
        L.noticeKind = "bad";
      }
    });
    render();
    await load();
  }

  function readValue(id) {
    const node = el(id);
    return node ? String(node.value ?? "").trim() : "";
  }

  function readChecked(id) {
    const node = el(id);
    return Boolean(node && node.checked);
  }

  async function saveProxy(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Saving\u2026", async () => {
      const mode = String(L.proxyMode || proxy().mode || "direct");
      const body = { mode };
      if (mode === "crawlbase") {
        body.host = readValue("px-cb-host");
        body.port = readValue("px-cb-port");
        const token = el("px-cb-token")?.value || "";
        if (token.trim()) body.token = token.trim();
      } else if (mode === "custom") {
        body.host = readValue("px-host");
        body.port = readValue("px-port");
        body.username = readValue("px-username");
        const password = el("px-password")?.value || "";
        if (password) body.password = password;
        body.tls = readChecked("px-tls");
        body.rotateOnDead = readChecked("px-rotate");
      }
      L.host = await post("/api/host/proxy", body);
      L.proxyMode = "";
      L.proxyTest = null;
      const after = host();
      const anyUp = Boolean((L.state?.lanes || []).some((lane) => lane.up));
      const saved = String(after?.proxy?.mode || mode);
      let notice = "";
      let kind = "ok";
      if (saved === "direct") {
        notice = anyUp
          ? "Direct saved. Restart the service to use this PC\u2019s IP."
          : "Direct saved. The service will use this PC\u2019s IP.";
      } else if (saved === "pool") {
        notice = anyUp
          ? "Proxy list saved. Restart the service to download the current list."
          : "Proxy list saved. Start the service to download the current list.";
      } else if (saved === "crawlbase") {
        const cb = after?.proxy?.crawlbase || {};
        const ready = Boolean(cb.hasToken);
        notice = !ready
          ? "Crawlbase selected, but the token is missing."
          : anyUp
            ? `Crawlbase saved (${cb.host || "smartproxy.crawlbase.com"}:${cb.port || "8012"}). Restart the service to use it.`
            : `Crawlbase saved (${cb.host || "smartproxy.crawlbase.com"}:${cb.port || "8012"}). Start the service to use it.`;
        kind = ready ? "ok" : "bad";
      } else {
        notice = anyUp
          ? "Custom exit saved. Restart the service to use it."
          : "Custom exit saved. Start the service to use it.";
      }
      L.notice = notice;
      L.noticeKind = kind;
      await load();
      render();
    });
  }

  async function clearProxy(button) {
    if (preview()) return previewAction(button);
    const ok = await fcConfirm(
      "Clear the saved proxy route and its credentials? The service will use this PC\u2019s IP.",
      {
        title: "Clear the proxy route",
        confirmLabel: "Clear route",
        danger: true,
      },
    );
    if (!ok) return;
    await busy(button, "Clearing\u2026", async () => {
      const wasUp = Boolean((L.state?.lanes || []).some((lane) => lane.up));
      L.host = await post("/api/host/proxy/clear", {});
      L.proxyMode = "";
      L.proxyTest = null;
      L.notice = wasUp
        ? "Proxy cleared. Restart the service to use this PC\u2019s IP."
        : "Proxy cleared. The service will use this PC\u2019s IP.";
      L.noticeKind = "";
      await load();
      render();
    });
  }

  async function testProxyRoute(button) {
    if (preview()) return previewAction(button);
    const mode = String(L.proxyMode || proxy().mode || "direct");
    L.proxyTest = { mode, text: "Testing the saved route\u2026", kind: "" };
    render();
    await busy(button, "Testing\u2026", async () => {
      // Save whatever is on screen first, so the test checks it rather than an
      // older saved credential.
      if (mode === "crawlbase" || mode === "custom") {
        const body = { mode };
        if (mode === "crawlbase") {
          body.host = readValue("px-cb-host");
          body.port = readValue("px-cb-port");
          const token = el("px-cb-token")?.value || "";
          if (token.trim()) body.token = token.trim();
        } else {
          body.host = readValue("px-host");
          body.port = readValue("px-port");
          body.username = readValue("px-username");
          const password = el("px-password")?.value || "";
          if (password) body.password = password;
          body.tls = readChecked("px-tls");
          body.rotateOnDead = readChecked("px-rotate");
        }
        L.host = await post("/api/host/proxy", body);
        L.proxyMode = "";
      }
      const out = await post("/api/host/proxy/test", { mode });
      if (out.ok) {
        const credits = out.credits ? ` \u00b7 ${out.credits} credits left` : "";
        const tried = Number(out.tried) > 1 ? ` \u00b7 ${out.tried} tried` : "";
        L.proxyTest = {
          mode,
          text: `HTTP ${out.status} \u00b7 exit ${out.ip} \u00b7 ${out.ms} ms${credits}${tried}`,
          kind: "ok",
        };
        L.notice = `The route answered from ${out.ip}.`;
        L.noticeKind = "ok";
      } else {
        const detail = out.detail || `HTTP ${out.status}`;
        L.proxyTest = { mode, text: `Failed: ${detail}`, kind: "bad" };
        L.notice = `The route test failed: ${detail}`;
        L.noticeKind = "bad";
      }
      await load();
      render();
    });
  }

  /* ----------------------------------------------------------------- tools */

  function splitArgs(text) {
    const out = [];
    const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let match;
    while ((match = re.exec(String(text || "")))) out.push(match[1] ?? match[2] ?? match[3]);
    return out;
  }

  function readJsonField(node, label) {
    const raw = String((node && node.value) || "").trim();
    if (!raw) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`${label} is not valid JSON.`);
    }
  }

  function fieldOf(card, name) {
    return card ? card.querySelector(`[data-f="${name}"]`) : null;
  }

  function collectMcpRow(card) {
    if (!card) return null;
    const name = String((fieldOf(card, "name") || {}).value || "").trim();
    if (!name) return null;
    const transport = String((fieldOf(card, "transport") || {}).value || "stdio");
    const row = { name, transport: transport === "http" ? "http" : "stdio", enabled: true };
    if (row.transport === "http") {
      const url = String((fieldOf(card, "url") || {}).value || "").trim();
      if (url) row.url = url;
    } else {
      const command = String((fieldOf(card, "command") || {}).value || "").trim();
      if (command) row.command = command;
      const args = splitArgs((fieldOf(card, "args") || {}).value);
      if (args.length) row.args = args;
    }
    const env = readJsonField(fieldOf(card, "env"), `${name} env`);
    if (env && typeof env === "object") row.env = env;
    const headers = readJsonField(fieldOf(card, "headers"), `${name} headers`);
    if (headers && typeof headers === "object") row.headers = headers;
    return row;
  }

  function collectHttpRow(card) {
    if (!card) return null;
    const name = String((fieldOf(card, "name") || {}).value || "").trim();
    if (!name) return null;
    const row = {
      name,
      enabled: true,
      url: String((fieldOf(card, "url") || {}).value || "").trim(),
      description: String((fieldOf(card, "description") || {}).value || "").trim(),
    };
    const params = readJsonField(fieldOf(card, "parameters"), `${name} parameters`);
    if (params && typeof params === "object") row.parameters = params;
    const headers = readJsonField(fieldOf(card, "headers"), `${name} headers`);
    if (headers && typeof headers === "object") row.headers = headers;
    return row;
  }

  function collectConfiguredMcp() {
    return [...root().querySelectorAll("[data-mcp-row]")]
      .map(collectMcpRow)
      .filter(Boolean);
  }

  function collectConfiguredHttp() {
    return [...root().querySelectorAll("[data-http-row]")]
      .map(collectHttpRow)
      .filter(Boolean);
  }

  async function saveTools(mcp, http, okMessage) {
    try {
      const result = await post("/api/host/tools/save", { mcp, http });
      if (result) L.tools = result;
      L.notice = okMessage;
      L.noticeKind = "ok";
    } catch (error) {
      L.notice = error.message || "Could not save the tool settings.";
      L.noticeKind = "bad";
    }
    await load();
  }

  async function toolsSave() {
    try {
      await saveTools(collectConfiguredMcp(), collectConfiguredHttp(), "Tool settings saved.");
    } catch (error) {
      L.notice = error.message || "Could not save the tool settings.";
      L.noticeKind = "bad";
      render();
    }
  }

  async function toolsAdd(kind) {
    const isMcp = kind === "mcp";
    const card = el(isMcp ? "tools-new-mcp" : "tools-new-http");
    try {
      const row = isMcp ? collectMcpRow(card) : collectHttpRow(card);
      if (!row) {
        L.notice = "Give the tool a name first.";
        L.noticeKind = "bad";
        render();
        return;
      }
      const mcp = collectConfiguredMcp();
      const http = collectConfiguredHttp();
      if (isMcp) mcp.push(row);
      else http.push(row);
      await saveTools(mcp, http, isMcp ? "MCP server added." : "HTTP tool added.");
    } catch (error) {
      L.notice = error.message || "Could not add that tool.";
      L.noticeKind = "bad";
      render();
    }
  }

  async function toolsRemove(kind, index) {
    const mcp = collectConfiguredMcp();
    const http = collectConfiguredHttp();
    const list = kind === "mcp" ? mcp : http;
    if (index < 0 || index >= list.length) return;
    list.splice(index, 1);
    await saveTools(mcp, http, "Tool removed.");
  }

  async function toolsTest(kind, index) {
    // Test what is on screen, so a fix can be checked before saving it.
    const card = root().querySelector(`[data-${kind}-row][data-index="${index}"]`);
    let row = null;
    try {
      row = kind === "mcp" ? collectMcpRow(card) : collectHttpRow(card);
    } catch (error) {
      L.notice = error.message || "That row is not valid.";
      L.noticeKind = "bad";
      render();
      return;
    }
    if (!row) {
      const rows = kind === "mcp"
        ? (L.tools && L.tools.config && L.tools.config.mcp) || []
        : (L.tools && L.tools.config && L.tools.config.http) || [];
      row = rows[index];
    }
    if (!row) return;
    try {
      const result = await post("/api/host/tools/test", { kind, row });
      if (result && result.ok) {
        const found = (result.tools || []).join(", ");
        L.notice = found ? `Connected. Tools: ${found}` : (result.detail ? `Reached the endpoint: ${result.detail}` : "Connected.");
        L.noticeKind = "ok";
      } else {
        L.notice = (result && result.detail) || "The test failed.";
        L.noticeKind = "bad";
      }
    } catch (error) {
      L.notice = error.message || "The test failed.";
      L.noticeKind = "bad";
    }
    render();
  }

  async function toolsReload() {
    try {
      const result = await post("/api/host/tools/reload", {});
      if (result) L.tools = result;
      L.notice = "Tools reloaded.";
      L.noticeKind = "ok";
    } catch (error) {
      L.notice = error.message || "Could not reload the tools.";
      L.noticeKind = "bad";
    }
    await load();
  }

  async function saveHost(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Saving\u2026", async () => {
      const view = await post("/api/host/settings", {
        startOnLaunch: readChecked("host-start"),
        openChatOnLaunch: readChecked("host-chat"),
      });
      L.host = view;
      L.notice = "Host settings saved.";
      L.noticeKind = "ok";
      await load();
      render();
    });
  }

  async function generateStatusReport(button) {
    if (preview()) return previewAction(button);
    if (L.statusReportBusy) return;
    L.statusReportBusy = true;
    render();
    try {
      const response = await fetch("/api/host/status-report", { cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data?.error?.message || "Could not generate the status report.");
      }
      L.statusReport = String(data.text || "");
      const when = data.generatedAt ? new Date(data.generatedAt) : new Date();
      L.statusReportAt = Number.isNaN(when.getTime()) ? String(data.generatedAt || "") : when.toLocaleString();
      L.notice = L.statusReport
        ? `Status report ready (${Number(data.bytes || L.statusReport.length).toLocaleString()} characters). Secrets are omitted.`
        : "The status report was empty.";
      L.noticeKind = L.statusReport ? "ok" : "bad";
    } catch (error) {
      L.notice = error.message || "Could not generate the status report.";
      L.noticeKind = "bad";
    } finally {
      L.statusReportBusy = false;
    }
    render();
  }

  function downloadStatusReport() {
    if (!L.statusReport) return;
    try {
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
      const blob = new Blob([L.statusReport], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `freeclaude-status-${stamp}.txt`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      L.notice = "Status report downloaded.";
      L.noticeKind = "ok";
    } catch (error) {
      L.notice = "Could not download the report: " + (error.message || "browser refused");
      L.noticeKind = "bad";
    }
    render();
  }

  async function openTarget(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Opening\u2026", async () => {
      await post("/api/host/open", { target: button.dataset.target || "" });
    });
  }

  async function quitApp(button) {
    if (preview()) return previewAction(button);
    const ok = await fcConfirm("Quit freeclaude and stop its accounts?", {
      title: "Quit freeclaude",
      confirmLabel: "Quit",
      danger: true,
    });
    if (!ok) return;
    L.closing = true;
    L.notice = "Closing freeclaude\u2026";
    L.noticeKind = "";
    render();
    try {
      await fetch("/api/quit", { method: "POST" });
    } catch {
      /* the server may go away before it answers */
    }
  }

  function previewAction(button) {
    if (!button) return;
    const was = button.innerHTML;
    button.textContent = "Available in the desktop app";
    setTimeout(() => { if (button.isConnected) button.innerHTML = was; }, 1600);
  }

  /* ------------------------------------------------------------- lifecycle */

  function openLauncher(page) {
    const box = root();
    if (!box) return;
    if (typeof closePicker === "function") closePicker();
    L.page = page || L.page || "setup";
    L.notice = "";
    L.noticeKind = "";
    box.hidden = false;
    document.body.classList.add("launcher-open");
    render();
    load().then(() => {
      if (L.page === "setup" && L.setup?.running && !L.setupPoll) pollSetup();
      if (L.page === "onemin" && L.onemin?.running && !L.oneminPoll) pollOnemin();
      if (L.page === "viktor" && L.viktor?.running && !L.viktorPoll) pollViktor();
    });
    setTimeout(() => el("lnch-nav")?.querySelector("button")?.focus(), 40);
  }

  function closeLauncher() {
    const box = root();
    if (!box) return;
    box.hidden = true;
    document.body.classList.remove("launcher-open");
    document.getElementById("input")?.focus();
  }

  function toggleLauncher() {
    const box = root();
    if (!box) return;
    if (box.hidden) openLauncher("setup");
    else closeLauncher();
  }

  window.FreeclaudeLauncher = {
    open: openLauncher,
    close: closeLauncher,
    toggle: toggleLauncher,
    refresh: load,
    get page() { return L.page; },
  };

  document.addEventListener("keydown", (event) => {
    const box = root();
    if (!box || box.hidden) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closeLauncher();
    }
  });

  document.addEventListener("click", (event) => {
    const nav = event.target.closest("#lnch-nav [data-page]");
    if (nav) {
      L.page = nav.dataset.page;
      L.notice = "";
      L.noticeKind = "";
      render();
      load().then(() => {
        if (L.page === "setup" && L.setup?.running && !L.setupPoll) pollSetup();
          if (L.page === "onemin" && L.onemin?.running && !L.oneminPoll) pollOnemin();
        if (L.page === "viktor" && L.viktor?.running && !L.viktorPoll) pollViktor();
      });
      return;
    }
    if (event.target.closest("#lnch-back")) closeLauncher();
  });

  window.addEventListener("DOMContentLoaded", () => {
    const box = root();
    if (!box) return;
    paintNav();
    el("lnch-back")?.addEventListener("click", closeLauncher);
    load();
  });
})();
