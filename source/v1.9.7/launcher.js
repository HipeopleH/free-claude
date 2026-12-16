"use strict";

/* freeclaude - the control center.

   This is not a second app. It is a panel inside the same chat window and it
   talks to the desktop host over the same loopback server. Saving a proxy
   exit, starting the lane, changing the port and reading the bridge log are
   real host calls, not links to another window. */

(function () {
  const L = {
    page: "lanes",
    state: null,
    host: null,
    log: "",
    query: "",
    laneFilter: "all",
    loading: false,
    notice: "",
    noticeKind: "",
    openConn: "",
    closing: false,
    loadQueued: false,
    connections: null,
    tools: null,
    proxyMode: "",
    proxyTest: null,
    infinall: null,
    infBusy: "",
    gptree: null,
    gptreePoll: 0,
    apimodels: null,
    apimodelsPoll: 0,
  };

  const esc = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const icon = (name) => {
    const paths = {
      lanes: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M3.5 9h17M8 4.5v15"/>',
      models: '<path d="M12 3.2l1.9 5.3 5.3 1.9-5.3 1.9L12 17.6l-1.9-5.3L4.8 10.4l5.3-1.9z"/>',
      connections: '<path d="M9 12a3 3 0 0 1 3-3h3a4 4 0 0 1 0 8h-1.5"/><path d="M15 12a3 3 0 0 1-3 3H9a4 4 0 0 1 0-8h1.5"/>',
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
      folder: '<path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
      power: '<path d="M12 3.5v8"/><path d="M7 6.2a8 8 0 1 0 10 0"/>',
      down: '<path d="M6 9.5l6 6 6-6"/>',
    };
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${paths[name] || ""}</svg>`;
  };

  const NAV = [
    { id: "lanes", label: "Proxy", icon: "lanes" },
    { id: "infinall", label: "Infinall", icon: "brain" },
    { id: "gptree", label: "GPTree", icon: "tree" },
    { id: "apimodels", label: "APIModels", icon: "models" },
    { id: "models", label: "Models", icon: "models" },
    { id: "connections", label: "Connections", icon: "connections" },
    { id: "tools", label: "Tools", icon: "tools" },
    { id: "settings", label: "Settings", icon: "settings" },
  ];

  const root = () => document.getElementById("launcher");
  const el = (id) => document.getElementById(id);
  const preview = () => Boolean(window.FREECLAUDE_PREVIEW);
  const host = () => L.host || null;

  function previewNote() {
    if (!preview()) return "";
    return `<div class="lnch-note preview-note">
      <b>Preview data</b>
      <span>The desktop host is not attached. These model names are a sample; start freeclaude desktop for the live model catalogue, lane status and settings.</span>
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
    const name = "Lanes";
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
      simplyproxies: { username: "", host: "proxy.simplyproxies.com", port: "6889", count: 0, hasPassword: false },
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
      if (L.page === "connections") {
        jobs.push({
          key: "connections",
          run: () => fetch("/api/connections", { cache: "no-store" })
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
      if (L.page === "infinall") {
        jobs.push({
          key: "infinall",
          run: () => fetch("/api/host/infinall", { cache: "no-store" })
            .then((res) => (res.ok ? res.json() : null))
            .catch(() => null),
        });
      }
      if (L.page === "gptree") {
        jobs.push({
          key: "gptree",
          run: () => fetch("/api/host/gptree", { cache: "no-store" })
            .then((res) => (res.ok ? res.json() : null))
            .catch(() => null),
        });
      }
      if (L.page === "apimodels") {
        jobs.push({
          key: "apimodels",
          run: () => fetch("/api/host/apimodels", { cache: "no-store" })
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
          else if (job.key === "connections" && value.ok) L.connections = value;
          else if (job.key === "tools" && value.ok) L.tools = value;
          else if (job.key === "infinall" && value.ok) L.infinall = value.infinall || null;
          else if (job.key === "gptree" && value.ok) L.gptree = value.gptree || null;
          else if (job.key === "apimodels" && value.ok) L.apimodels = value.apimodels || null;
          // Show the host as soon as it answers; /api/state can be slower and
          // must not leave the proxy page on its built-in default.
          if (job.key === "host") render();
          return value;
        }),
      );
    } finally {
      L.loading = false;
      render();
      if (L.loadQueued) {
        L.loadQueued = false;
        load();
      }
    }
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
    { id: "simplyproxies", label: "SimplyProxies", short: "SimplyProxies" },
    { id: "custom", label: "Custom", short: "custom" },
  ];

  function proxyRoute(mode) {
    return PROXY_ROUTES.find((row) => row.id === mode) || PROXY_ROUTES[0];
  }

  function pageProxy() {
    const row = lane();
    const badge = laneBadge();
    const up = badge.up;
    const error = laneError();
    const models = host()?.models || (row?.models || []).length || 0;
    const cap = proxy();
    const stats = session();
    const savedMode = String(cap.mode || "direct");
    const mode = String(L.proxyMode || savedMode);
    const route = proxyRoute(mode);
    const custom = cap.custom || {};
    const sp = cap.simplyproxies || {};
    const freePool = Number(cap.free?.pool) || 0;
    const freeNote = String(cap.free?.note || "");
    const perRequest = String(cap.rotateMode || "messages") === "request";
    const savedFree = Boolean(cap.free?.enabled);
    const test = L.proxyTest && L.proxyTest.mode === mode ? L.proxyTest : null;
    const tags = [
      `<span class="lnch-tag ${badge.dot === "ok" ? "" : "bad"}">${esc(badge.short)}</span>`,
      `<span class="lnch-tag">${models} model${models === 1 ? "" : "s"}</span>`,
    ];
    if (stats.ip) tags.push(`<span class="lnch-tag">exit ${esc(stats.ip)}</span>`);
    if (perRequest) tags.push('<span class="lnch-tag">new IP per request</span>');
    else if (stats.limit) tags.push(`<span class="lnch-tag">${esc(stats.used ?? 0)}/${esc(stats.limit)} messages this IP</span>`);
    if (mode === "pool") tags.push(`<span class="lnch-tag ${freePool ? "" : "warn"}">${freePool ? `${freePool} free exits` : "free proxy list"}</span>`);
    else if (mode === "direct") tags.push('<span class="lnch-tag warn">this PC\u2019s IP</span>');
    else if (mode === "simplyproxies") {
      tags.push(`<span class="lnch-tag ${Number(sp.count) ? "" : "warn"}">${Number(sp.count) ? `${esc(sp.host || "proxy.simplyproxies.com")}:${esc(sp.port || "6889")}` : "endpoint needed"}</span>`);
      if (!sp.username || !sp.hasPassword) tags.push('<span class="lnch-tag warn">credentials needed</span>');
    }
    else if (mode === "custom" && !cap.configured) tags.push('<span class="lnch-tag warn">exit needed</span>');
    if (stats.missingProxy) tags.push('<span class="lnch-tag bad">proxy required</span>');

    const routeHelp = mode === "direct"
      ? "Uses this PC\u2019s IP. Some providers rate-limit an address; switch to Proxy list or a paid route when they do."
      : mode === "pool"
        ? "Downloads public HTTP proxies when the lane starts and keeps the ones that answer. They are shared, often slow or dead, and can see traffic."
        : mode === "simplyproxies"
          ? "Your SimplyProxies account over its TLS endpoint (port 6889). The IP rotates upstream on each new session and every lane \u2014 Infinall, GPTree and APIModels \u2014 reads this route."
          : "Your own exit, with a username and password. Tick TLS when the provider requires HTTPS to the proxy itself.";

    const directPanel = `
      <div class="lnch-facts" style="margin-top:12px">
        <div><b>No proxy</b><span>The lane chats from this PC\u2019s address. That is the five-message daily limit, with no third party in the middle.</span></div>
      </div>
    `;

    const poolPanel = `
      <p class="lnch-help">The list is fetched when the lane starts, not when you save. Dead entries are dropped; if none answer, the lane says so and stays direct.</p>
      ${freeNote ? `<p class="lnch-help ${freePool ? "" : "bad"}">${esc(freeNote)}</p>` : ""}
      ${mode === "pool" && !savedFree ? '<p class="lnch-help">Save this route, then start the lane to download the current list.</p>' : ""}
    `;

    const simplyproxiesPanel = `
      <form id="proxy-form" autocomplete="off">
        <div class="lnch-grid-fields">
          <div class="lnch-field">
            <label for="px-sp-username">Username</label>
            <input class="lnch-input" id="px-sp-username" type="text" value="${esc(sp.username)}" placeholder="SimplyProxies username" spellcheck="false" ${preview() ? "disabled" : ""} />
          </div>
          <div class="lnch-field">
            <label for="px-sp-password">Password</label>
            <div class="lnch-token-row">
              <input class="lnch-input" id="px-sp-password" type="password" value="" placeholder="${sp.hasPassword ? "Saved \u2014 leave blank to keep it" : "SimplyProxies password"}" ${preview() ? "disabled" : ""} />
              <button type="button" class="lnch-btn ghost" data-action="toggle-token" data-target="px-sp-password" ${preview() ? "disabled" : ""}>Show</button>
            </div>
          </div>
        </div>
        <div class="lnch-grid-fields">
          <div class="lnch-field">
            <label for="px-sp-host">Host</label>
            <input class="lnch-input" id="px-sp-host" type="text" value="${esc(sp.host || "proxy.simplyproxies.com")}" placeholder="proxy.simplyproxies.com" spellcheck="false" ${preview() ? "disabled" : ""} />
          </div>
          <div class="lnch-field">
            <label for="px-sp-port">Port</label>
            <input class="lnch-input" id="px-sp-port" type="text" inputmode="numeric" value="${esc(sp.port || "6889")}" placeholder="6889" ${preview() ? "disabled" : ""} />
          </div>
        </div>
        <span class="lnch-help">Use the <b>TLS / HTTP</b> port from the SimplyProxies dashboard (6889 in the sample). Port 6890 is SOCKS5 and is not used here. Connections to the proxy itself are encrypted with TLS.</span>
        <div class="lnch-actions-row">
          <button type="button" class="lnch-btn" data-action="test-route" ${preview() ? "disabled" : ""}>Test route</button>
          <span class="lnch-help ${test?.kind || ""}" id="px-test-result">${test ? esc(test.text) : ""}</span>
        </div>
      </form>
      <p class="lnch-help">Saved with Windows DPAPI. One route serves every lane.</p>
    `;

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
        <p class="lnch-help">The password is stored with Windows DPAPI for this account. IP-only proxies without a username and password are not supported. One route serves every lane.</p>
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
          ${mode === "direct" ? directPanel : ""}
          ${mode === "pool" ? poolPanel : ""}
          ${mode === "simplyproxies" ? simplyproxiesPanel : ""}
          ${mode === "custom" ? customPanel : ""}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn primary" data-action="save-proxy" ${preview() ? "disabled" : ""}>${icon("copy")}Save route</button>
            <button type="button" class="lnch-btn ghost" data-action="clear-proxy" ${preview() || (mode === "direct" && savedMode === "direct" && !cap.simplyproxies?.count && !cap.hasPassword) ? "disabled" : ""}>Clear</button>
          </div>
        </div>
      </div>

      <div class="lnch-section-title"><h2>Get a proxy</h2><span>opens in your browser</span></div>
      <div class="lnch-card pad">
        <div class="lnch-facts">
          <div><b>SimplyProxies</b><span>Paid rotating exits. Create credentials in the SimplyProxies dashboard and paste the username and password above \u2014 the TLS endpoint is port 6889.</span></div>
          <div><b>All lanes, one route</b><span>Infinall, GPTree and APIModels read the same saved route. Saving it restarts a running Infinall lane so the new exits take effect.</span></div>
          <div><b>Temp mail</b><span>A disposable inbox if you need an address to sign up with.</span></div>
        </div>
        <p class="lnch-help">Some providers refuse proxy ranges. If a chat stops with a proxy refusal, switch route and retry; the panel names the exact reason.</p>
        <p class="lnch-help">SimplyProxies forwards your connection directly, so it can see this chat\u2019s traffic. Use your own account and respect its connection cap.</p>
        <div class="lnch-actions-row" style="margin-top:12px">
          <a class="lnch-btn" href="https://simplyproxies.com/" target="_blank" rel="noreferrer">${icon("external")}Open SimplyProxies</a>
          <a class="lnch-btn ghost" href="https://temp.tf" target="_blank" rel="noreferrer">${icon("external")}Temp mail</a>
        </div>
      </div>

      <div class="lnch-section-title"><h2>How the route is used</h2><span>every lane</span></div>
      <div class="lnch-card pad">
        <div class="lnch-facts">
          <div><b>One saved route</b><span>Infinall, GPTree and APIModels read the route above. There is one proxy setup, not several.</span></div>
          ${mode === "simplyproxies"
            ? '<div><b>Rotating exit</b><span>A new session gets a fresh address from SimplyProxies and keeps it for the life of that session.</span></div>'
            : mode === "pool"
              ? '<div><b>Shared exits</b><span>The app picks a different public proxy for each new session. They are free, shared and often unreliable.</span></div>'
              : mode === "custom"
                ? '<div><b>Your exit</b><span>The app uses the host and credentials you saved and rotates only when that exit dies.</span></div>'
                : '<div><b>This PC\u2019s IP</b><span>No third party sits in the middle. Providers see this machine\u2019s address and may rate-limit it.</span></div>'}
          <div><b>Encrypted at rest</b><span>Passwords are sealed with Windows DPAPI for this account.</span></div>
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
      ? "every live lane"
      : (lanes.find((row) => row.id === L.laneFilter)?.label || L.laneFilter);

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
        ${families.map(modelRow).join("") || '<div class="lnch-empty">No model matches that.</div>'}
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

  const APPS = [
    {
      id: "opencode",
      name: "OpenCode",
      sub: "config file provider",
      text: "freeclaude adds a provider to opencode.json and fills in every model from the live list.",
      steps: [
        "Press Connect \u2014 freeclaude writes the provider and keeps a timestamped backup.",
        "Restart OpenCode and choose freeclaude as the provider.",
        "Leave the key as loopback; the lane does not check it.",
        "To do it by hand instead, paste the block below.",
      ],
      snippet: opencodeConfig,
    },
    {
      id: "cursor",
      name: "Cursor",
      sub: "custom OpenAI base URL",
      text: "Cursor accepts an OpenAI-compatible base URL for chat models. Tab completion stays on Cursor's own model.",
      steps: [
        "Open Settings \u2192 Models \u2192 OpenAI API key.",
        `Enter any non-empty key, then set the base URL to ${baseUrl()}.`,
        "Add your preferred model from the live list and select it in chat.",
      ],
    },
    {
      id: "cline",
      name: "Cline",
      sub: "VS Code agent",
      text: "Use the OpenAI Compatible provider with the lane URL.",
      steps: [
        "Open Cline settings and choose OpenAI Compatible.",
        `Set Base URL to ${baseUrl()} and API key to freeclaude.`,
        "Pick your preferred model from the live list.",
      ],
    },
    {
      id: "roo",
      name: "Roo Code",
      sub: "VS Code agent",
      text: "The same OpenAI Compatible provider screen as Cline.",
      steps: [
        "Choose OpenAI Compatible in Roo Code.",
        `Set Base URL to ${baseUrl()} and API key to freeclaude.`,
        "Use the model id shown on the Models page.",
      ],
    },
    {
      id: "continue",
      name: "Continue",
      sub: "IDE assistant",
      text: "freeclaude adds a model entry to config.yaml and keeps a backup.",
      steps: [
        "Press Connect \u2014 freeclaude writes the model block and keeps a timestamped backup.",
        "Reload the Continue extension.",
        "The key can be any non-empty value; only the base URL matters.",
        "To do it by hand instead, paste the entry below.",
      ],
      snippet: continueConfig,
    },
    {
      id: "aider",
      name: "Aider",
      sub: "terminal pair programmer",
      text: "freeclaude writes the OpenAI base URL, key and model into .aider.conf.yml.",
      steps: [
        "Press Connect \u2014 freeclaude writes .aider.conf.yml and keeps a timestamped backup.",
        "Start Aider in a new terminal.",
        "The key can be any non-empty value; only the base URL matters.",
        "To do it by hand instead, paste the block below.",
      ],
      snippet: aiderConfig,
    },
    {
      id: "zed",
      name: "Zed",
      sub: "editor agent",
      text: "Zed accepts an OpenAI-compatible provider, but it keeps the key in the OS keychain, so the last step is inside Zed.",
      steps: [
        "Open Agent Settings \u2192 LLM Providers \u2192 Add Provider.",
        "Choose OpenAI-compatible and set the API URL to the value above.",
        "Pick a model from the Models page, then enter any non-empty key (Zed stores it in the OS keychain, not settings.json).",
      ],
    },
    {
      id: "kilo",
      name: "Kilo Code",
      sub: "VS Code agent",
      text: "OpenAI Compatible provider with the lane URL. Good for long agent runs.",
      steps: [
        "Choose OpenAI Compatible in Kilo Code.",
        `Set Base URL to ${baseUrl()} and API key to freeclaude.`,
        "Select your preferred model.",
      ],
    },
  ];

  const LATER = [
    ["Claude Code", "Anthropic API shape", "Speaks the Anthropic Messages API, not OpenAI chat completions. It needs a translation lane before it can use this endpoint directly."],
    ["Codex CLI", "Responses API only", "Current Codex only speaks the Responses API. This lane serves chat completions, so config.toml cannot attach it."],
    ["Windsurf", "no custom endpoint", "Cascade does not expose a custom OpenAI base URL, so the lane cannot be attached yet."],
  ];

  const AUTO_APPS = new Set(["opencode", "continue", "aider"]);

  const CONN_STATUS = {
    connected: ["Connected", "ok"],
    update: ["Update needed", "warn"],
    ready: ["Ready to connect", ""],
    not_installed: ["App not detected", "muted"],
    error: ["Config unreadable", "bad"],
    unsupported: ["Manual setup", "muted"],
    loading: ["Checking\u2026", "muted"],
  };

  function connInfo(id) {
    const apps = (L.connections && L.connections.apps) || {};
    return apps[id] || null;
  }

  function connBadge(info) {
    const [label, kind] = CONN_STATUS[info ? info.status : "loading"] || CONN_STATUS.loading;
    return `<span class="lnch-conn-state ${kind}">${esc(label)}</span>`;
  }

  function connActionLabel(info) {
    if (!info) return "Connect";
    if (info.status === "connected") return "Update config";
    if (info.status === "update") return "Update config";
    if (info.status === "not_installed") return "Connect anyway";
    return "Connect";
  }

  function connCard(app, auto) {
    const info = connInfo(app.id);
    const open = L.openConn === app.id;
    const path = (info && info.path) || "";
    const message = (info && info.message) || "";
    const reason = (info && info.reason) || "";
    const broken = Boolean(info && info.status === "error");
    return `
      <div class="lnch-conn ${open ? "open" : ""}">
        <div class="lnch-conn-head">
          <span class="lnch-conn-icon">${esc(app.name.slice(0, 1))}</span>
          <div class="lnch-conn-title-wrap"><div class="lnch-conn-title">${esc(app.name)}</div><div class="lnch-conn-sub">${esc(app.sub)}</div></div>
          ${connBadge(info)}
        </div>
        <p>${esc(app.text)}</p>
        ${auto && path ? `<div class="lnch-conn-path" title="${esc(path)}">${esc(path)}</div>` : ""}
        ${auto && broken && message ? `<div class="lnch-conn-alert">${esc(message)}</div>` : ""}
        ${!auto && reason ? `<div class="lnch-conn-alert quiet">${info && info.installed ? "Detected on this PC. " : ""}${esc(reason)}</div>` : ""}
        <div class="lnch-conn-foot">
          ${auto ? `<button type="button" class="lnch-btn" data-action="connect" data-app="${esc(app.id)}" ${broken ? "disabled" : ""}>${icon("connections")}${esc(connActionLabel(info))}</button>` : ""}
          <button type="button" class="lnch-btn ghost" data-conn="${esc(app.id)}">${open ? "Hide details" : "Details"}${icon("down")}</button>
        </div>
        ${open ? connDetail(app) : ""}
      </div>
    `;
  }

  function connDetail(app) {
    const snippet = app.snippet ? app.snippet() : "";
    return `
      <div class="lnch-conn-detail">
        <ol>${app.steps.map((step) => `<li>${esc(step)}</li>`).join("")}</ol>
        ${snippet ? `<pre class="lnch-code">${esc(snippet)}</pre>` : ""}
        <div class="lnch-actions-row">
          <button type="button" class="lnch-btn ghost" data-action="copy" data-copy="${esc(baseUrl())}">${icon("copy")}Copy base URL</button>
          <button type="button" class="lnch-btn ghost" data-action="copy" data-copy="${esc(modelKey())}">${icon("copy")}Copy an example id</button>
          ${snippet ? `<button type="button" class="lnch-btn ghost" data-action="copy" data-copy="${esc(snippet)}">${icon("copy")}Copy config</button>` : ""}
        </div>
      </div>
    `;
  }

  function pageConnections() {
    const up = focusLanes().some((row) => row.up);
    const auto = APPS.filter((app) => AUTO_APPS.has(app.id));
    const manual = APPS.filter((app) => !AUTO_APPS.has(app.id));
    const rows = Object.values((L.connections && L.connections.apps) || {});
    const connected = rows.filter((row) => row.status === "connected").length;
    return `
      <div class="lnch-section-title first"><h2>freeclaude endpoint</h2><span>${up ? "running" : "stopped"}</span></div>
      <div class="lnch-card pad">
        <p class="lnch-help" style="font-size:12px;color:var(--cds-text-secondary)">Every app below accepts an OpenAI-compatible endpoint and can share this one lane. The apps in One-click setup are edited by freeclaude itself: it finds the config file, merges a freeclaude provider and leaves a timestamped backup beside it. Apps under Manual setup keep their settings somewhere a file edit cannot reach, so those stay copy-and-paste.</p>
        <div class="lnch-field" style="margin:0">
          <label>Base URL</label>
          <div class="lnch-copy-row">
            <input class="lnch-input" readonly value="${esc(baseUrl())}" />
            <button type="button" class="lnch-btn" data-action="copy" data-copy="${esc(baseUrl())}">${icon("copy")}Copy</button>
          </div>
        </div>
      </div>

      <div class="lnch-section-title"><h2>One-click setup</h2><span>${L.connections ? `${connected} connected` : "detecting config files\u2026"}</span></div>
      <div class="lnch-grid-2">
        ${auto.map((app) => connCard(app, true)).join("")}
      </div>

      <div class="lnch-section-title"><h2>Manual setup</h2><span>settings live outside editable files</span></div>
      <div class="lnch-grid-2">
        ${manual.map((app) => connCard(app, false)).join("")}
      </div>

      <div class="lnch-section-title"><h2>Not yet</h2><span>no OpenAI-compatible endpoint</span></div>
      <div class="lnch-grid-2">
        ${LATER.map(([name, sub, text]) => `
          <div class="lnch-conn">
            <div class="lnch-conn-head">
              <span class="lnch-conn-icon">${esc(name.slice(0, 1))}</span>
              <div><div class="lnch-conn-title">${esc(name)}</div><div class="lnch-conn-sub">${esc(sub)}</div></div>
            </div>
            <p>${esc(text)}</p>
          </div>
        `).join("")}
      </div>
    `;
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

  function infinallLane() {
    const rows = (L.state?.lanes || []).filter((row) => row.id === "infinall");
    return rows[0] || null;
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

  function pageInfinall() {
    const info = L.infinall;
    const lane = infinallLane();
    const up = info ? Boolean(info.up) : Boolean(lane?.up);
    const state = String(info?.state || (up ? "up" : "down"));
    const email = String(info?.email || "");
    const has = Boolean(email);
    const models = (lane?.models || []).length;
    const port = info?.port || lane?.port || 8794;
    const base = `http://127.0.0.1:${port}/v1`;
    const down = info ? Boolean(info.serversDown) : true;
    const downReason = String(info?.disabledReason || "Infinall servers are down right now. Account creation and model selection are paused until they come back.");
    const note = String(info?.lastError || lane?.note || info?.note || "");
    const stateText =
      state === "starting" ? "starting\u2026"
      : state === "stopping" ? "stopping\u2026"
      : state === "failed" ? "stopped"
      : up ? "running" : "stopped";

    return `
      <div class="lnch-settings">
        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Account</h2><span>${has ? "ready" : "none yet"}</span></div>
          ${down ? `<p class="lnch-help warn" style="margin-bottom:10px">${esc(downReason)}</p>` : ""}
          ${has
            ? `
              <div class="lnch-path"><span class="lnch-path-label">Email</span><span class="lnch-path-value" title="${esc(email)}">${esc(email)}</span></div>
              <div class="lnch-path"><span class="lnch-path-label">User ID</span><span class="lnch-path-value" title="${esc(info?.userId || "")}">${esc(info?.userId || "unknown")}</span></div>
              <div class="lnch-path"><span class="lnch-path-label">Created</span><span class="lnch-path-value">${esc(postDate(info?.createdAt))}</span></div>
              <div class="lnch-path"><span class="lnch-path-label">Session</span><span class="lnch-path-value">${info?.hasSession ? "saved \u00b7 renews automatically" : "missing \u00b7 generate again"}</span></div>
              <p class="lnch-help" style="margin-top:10px">The sign-in cookie is kept in this app's data folder. The bridge renews the 15-minute access token on its own, so this account keeps working while it stays signed in.</p>
            `
            : `
              <p class="lnch-help">No Infinall account yet. Generate one and it is created, signed in, and stored here automatically \u2014 no email address, password, or form to fill in.</p>
              <p class="lnch-help">The generator opens Infinall's sign-up, reads a six-digit code from a disposable inbox, and saves the session cookie. It usually takes 20\u201360 seconds.</p>
            `}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn primary" data-action="inf-generate" ${preview() || down ? "disabled" : ""}>${icon("play")}${has ? "Generate a new account" : "Generate account"}</button>
            ${has ? `<button type="button" class="lnch-btn ghost" data-action="inf-restart" ${preview() ? "disabled" : ""}>${icon("refresh")}Restart lane</button>` : ""}
          </div>
          ${info && !info.proxyConfigured
            ? `<p class="lnch-help warn" style="margin-top:10px">Infinall's edge rejects this PC's IP, so signup needs a proxy. Set a route on the Proxy page first \u2014 the generator will use its first exit.</p>`
            : ""}
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Lane</h2><span>${esc(stateText)}</span></div>
          <div class="lnch-lane-meta">
            <span class="lnch-tag ${up ? "" : "bad"}">Infinall ${esc(stateText)}</span>
            <span class="lnch-tag">${models || 7} models</span>
            <span class="lnch-tag">port ${esc(port)}</span>
          </div>
          ${note ? `<p class="lnch-help ${state === "failed" ? "bad" : ""}" style="margin-top:10px">${esc(note)}</p>` : ""}
          <p class="lnch-help" style="margin-top:10px">Infinall appears as its own lane in the chat model picker. Its models speak the same local API as every other lane, so apps like OpenCode, Continue and Aider can use it too.</p>
          <div class="lnch-actions-row" style="margin-top:12px">
            ${up
              ? `<button type="button" class="lnch-btn" data-action="inf-stop" ${preview() ? "disabled" : ""}>${icon("stop")}Stop lane</button>
                 <button type="button" class="lnch-btn" data-action="inf-restart" ${preview() ? "disabled" : ""}>${icon("refresh")}Restart</button>`
              : `<button type="button" class="lnch-btn primary" data-action="inf-start" ${preview() ? "disabled" : ""}>${icon("play")}Start lane</button>`}
            <button type="button" class="lnch-btn ghost" data-action="copy" data-copy="${esc(base)}">${icon("copy")}Copy base URL</button>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Proxy</h2><span>${info?.proxyConfigured ? `${info.proxyCount || 0} exit${Number(info.proxyCount) === 1 ? "" : "s"}` : "this PC"}</span></div>
          <p class="lnch-help">Infinall uses the shared route \u2014 one proxy setup for every lane.</p>
          <div class="lnch-path"><span class="lnch-path-label">Route</span><span class="lnch-path-value">${esc(proxyRoute(String(info?.proxyMode || proxy().mode || "direct")).label)} \u00b7 ${info?.proxyConfigured ? `${info.proxyCount || 0} saved exit${Number(info.proxyCount) === 1 ? "" : "s"}` : "no proxy"}</span></div>
          <p class="lnch-help">Infinall rate-limits per address. With several exits saved, a refused turn moves to the next one instead of failing. The generator uses the first exit too.</p>
          <div class="lnch-actions-row">
            <button type="button" class="lnch-btn" data-action="goto-proxy" ${preview() ? "disabled" : ""}>${icon("external")}Manage proxy route</button>
          </div>
        </div>

        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Lane log</h2><span>live output</span></div>
          <pre class="lnch-log">${esc(info?.log || "The Infinall lane has not written anything yet.")}</pre>
          <div class="lnch-actions-row" style="margin-top:10px">
            <button type="button" class="lnch-btn" data-action="refresh" ${preview() ? "disabled" : ""}>${icon("refresh")}Refresh</button>
          </div>
        </div>
      </div>
    `;
  }

  function pageGptree() {
    const info = L.gptree;
    const routeLabel = proxyRoute(String(info?.mode || "direct")).label;
    const routeCount = Number(info?.routeCount || 0);
    const routeNote = String(info?.routeNote || "");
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
    const deadCount = Number(info?.deadCount || 0);
    const autoDeleteDead = Boolean(info?.autoDeleteDead);
    const ready = Boolean(info?.folder) && Boolean(info?.node);
    const lane = info?.lane || null;
    const laneUp = Boolean(lane?.up);
    const laneState = String(lane?.state || "down");

    const accountRows = accounts.length
      ? accounts
          .map(
            (row) => `
            <div class="lnch-path">
              <span class="lnch-path-label">${esc(postDate(row.savedAt))}</span>
              <span class="lnch-path-value" title="${esc(row.email)}">${esc(row.email)}</span>
              <button type="button" class="lnch-btn danger mini" data-action="gptree-delete-account" data-email="${esc(row.email)}" ${preview() ? "disabled" : ""}>Delete</button>
            </div>
            <div class="lnch-path" style="margin-top:-6px">
              <span class="lnch-path-label">status</span>
              <span class="lnch-path-value">${esc(row.status || "unknown")}${row.dead && row.deadReason ? ` \u00b7 ${esc(row.deadReason)}` : ""}${row.verified ? " \u00b7 email verified" : " \u00b7 unverified"}${row.userId ? ` \u00b7 id ${esc(row.userId)}` : ""}</span>
            </div>`,
          )
          .join("")
      : `<p class="lnch-help">No accounts created from this tab yet.</p>`;

    return `
      <div class="lnch-settings">
        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Route</h2><span>${esc(routeLabel)}</span></div>
          <p class="lnch-help">GPTree uses the shared proxy route from the Proxy page \u2014 the same route as Infinall. Change it there and the next run picks it up.</p>
          <div class="lnch-path"><span class="lnch-path-label">Route</span><span class="lnch-path-value">${esc(routeLabel)} \u00b7 ${routeCount ? `${routeCount} exit${routeCount === 1 ? "" : "s"}` : info?.mode === "pool" ? "free list" : info?.mode === "direct" ? "this PC" : "not configured"}</span></div>
          ${routeNote ? `<p class="lnch-help">${esc(routeNote)}</p>` : ""}
          <p class="lnch-help" style="margin-top:10px">${info?.mode === "direct"
            ? "A run mints the Turnstile token and registers through this PC's own address. The target often refuses registration from a residential IP, so a proxy route is usually needed."
            : "A run mints the Turnstile token in headless Chrome through the saved exit and registers through the same address. Credentialed and TLS exits go through a local relay for the browser."}</p>
          <div class="lnch-actions-row" style="margin-top:4px">
            <button type="button" class="lnch-btn ghost" data-action="goto-proxy" ${preview() ? "disabled" : ""}>${icon("external")}Manage proxy route</button>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Create an account</h2><span>${esc(busyText)}</span></div>
          <p class="lnch-help">One run creates a temp.tf mailbox, solves Turnstile in headless Chrome, registers, then opens the verification email and activates the account. Direct takes seconds; a proxy route can take one to three minutes because slow exits need time to load the page.</p>
          <div class="lnch-lane-meta">
            <span class="lnch-tag ${running ? "" : "bad"}">GPTree ${esc(busyText)}</span>
            <span class="lnch-tag">${esc(routeLabel)} route</span>
            ${info?.activeProxy ? `<span class="lnch-tag">exit ${esc(info.activeProxy)}</span>` : ""}
          </div>
          ${note ? `<p class="lnch-help" style="margin-top:10px">${esc(note)}</p>` : ""}
          ${error ? `<p class="lnch-help bad" style="margin-top:10px">${esc(error)}</p>` : ""}
          ${!ready ? `<p class="lnch-help warn" style="margin-top:10px">${!info?.node ? "Node.js was not found. Install it or set node_path in Settings." : "The GPTree files are missing from this build."}</p>` : ""}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn primary" data-action="gptree-run" ${preview() || running || !ready ? "disabled" : ""}>${icon("play")}Create account</button>
            <button type="button" class="lnch-btn" data-action="gptree-stop" ${preview() || !running ? "disabled" : ""}>${icon("stop")}Stop</button>
            <button type="button" class="lnch-btn ghost" data-action="refresh" ${preview() ? "disabled" : ""}>${icon("refresh")}Refresh</button>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Chat lane</h2><span>${laneUp ? "running" : esc(laneState)}</span></div>
          <p class="lnch-help">GPTree models show up in the chat model picker as their own lane. Your system prompt becomes a real GPTree persona on the account, and local tools are described in the turn and parsed back, so files and shell work from chat.</p>
          <div class="lnch-lane-meta">
            <span class="lnch-tag ${laneUp ? "" : "bad"}">${laneUp ? `port ${esc(lane?.port || "")}` : "lane stopped"}</span>
            <span class="lnch-tag">${lane?.account ? esc(lane.account) : "no account yet"}</span>
          </div>
          ${lane?.note ? `<p class="lnch-help" style="margin-top:10px">${esc(lane.note)}</p>` : ""}
          ${lane?.lastError ? `<p class="lnch-help bad" style="margin-top:10px">${esc(lane.lastError)}</p>` : ""}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn ${laneUp ? "" : "primary"}" data-action="gptree-lane" data-lane-action="start" ${preview() || !ready || !accounts.length ? "disabled" : ""}>${icon("play")}Start lane</button>
            <button type="button" class="lnch-btn" data-action="gptree-lane" data-lane-action="restart" ${preview() || !ready || !accounts.length ? "disabled" : ""}>${icon("refresh")}Restart</button>
            <button type="button" class="lnch-btn" data-action="gptree-lane" data-lane-action="stop" ${preview() || !laneUp ? "disabled" : ""}>${icon("stop")}Stop lane</button>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Accounts</h2><span>${accounts.length ? `${accounts.length} recent${deadCount ? ` \u00b7 ${deadCount} dead` : ""}` : "none yet"}</span></div>
          <label class="lnch-check">
            <input type="checkbox" data-auto-delete="gptree" ${autoDeleteDead ? "checked" : ""} ${preview() ? "disabled" : ""} />
            Automatically delete dead accounts
          </label>
          <p class="lnch-help">${autoDeleteDead
            ? "Dead accounts are removed automatically when GPTree rejects them or a signup fails verification."
            : "When on, GPTree accounts that are rejected or suspended, or fail signup verification, are removed from this app automatically. Off keeps them so you can review them."}</p>
          <div class="lnch-actions-row" style="margin-bottom:10px">
            <button type="button" class="lnch-btn danger" data-action="gptree-delete-dead" ${preview() || !deadCount ? "disabled" : ""}>Delete dead accounts${deadCount ? ` (${deadCount})` : ""}</button>
          </div>
          ${accountRows}
          <p class="lnch-help" style="margin-top:10px">Accounts are stored in this app's data folder${info?.stateDir ? ` (${esc(info.stateDir)})` : ""}, so they survive app updates. Deleting removes the saved credentials from this app; it does not delete the remote account.</p>
        </div>

        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Run log</h2><span>live output</span></div>
          <pre class="lnch-log">${esc(info?.log || "GPTree has not written anything yet.")}</pre>
        </div>
      </div>
    `;
  }

  function pageApimodels() {
    const info = L.apimodels;
    const routeLabel = proxyRoute(String(info?.mode || "direct")).label;
    const routeCount = Number(info?.routeCount || 0);
    const routeNote = String(info?.routeNote || "");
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
    const deadCount = Number(info?.deadCount || 0);
    const autoDeleteDead = Boolean(info?.autoDeleteDead);
    const ready = Boolean(info?.folder) && Boolean(info?.node);
    const lane = info?.lane || null;
    const laneUp = Boolean(lane?.up);
    const laneState = String(lane?.state || "down");

    const accountRows = accounts.length
      ? accounts
          .map((row) => {
            const credits =
              row.credits !== null && row.credits !== undefined && Number.isFinite(Number(row.credits))
                ? `$${Number(row.credits).toFixed(2)} credit`
                : "";
            return `
            <div class="lnch-path">
              <span class="lnch-path-label">${esc(postDate(row.savedAt))}</span>
              <span class="lnch-path-value" title="${esc(row.email)}">${esc(row.email)}</span>
              <button type="button" class="lnch-btn danger mini" data-action="apimodels-delete-account" data-email="${esc(row.email)}" ${preview() ? "disabled" : ""}>Delete</button>
            </div>
            <div class="lnch-path" style="margin-top:-6px">
              <span class="lnch-path-label">status</span>
              <span class="lnch-path-value">${esc(row.status || "unknown")}${row.dead && row.deadReason ? ` \u00b7 ${esc(row.deadReason)}` : ""}${row.claimed && credits ? ` \u00b7 ${esc(credits)}` : ""}${row.keyHint ? ` \u00b7 key ${esc(row.keyHint)}` : ""}${row.userId ? ` \u00b7 id ${esc(row.userId)}` : ""}</span>
            </div>`;
          })
          .join("")
      : `<p class="lnch-help">No APIModels accounts created from this tab yet.</p>`;

    return `
      <div class="lnch-settings">
        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Route</h2><span>${esc(routeLabel)}</span></div>
          <p class="lnch-help">APIModels uses the shared proxy route from the Proxy page \u2014 the same route as Infinall and GPTree. Change it there and the next signup picks it up.</p>
          <div class="lnch-path"><span class="lnch-path-label">Route</span><span class="lnch-path-value">${esc(routeLabel)} \u00b7 ${routeCount ? `${routeCount} exit${routeCount === 1 ? "" : "s"}` : info?.mode === "pool" ? "free list" : info?.mode === "direct" ? "this PC" : "not configured"}</span></div>
          ${routeNote ? `<p class="lnch-help">${esc(routeNote)}</p>` : ""}
          <p class="lnch-help" style="margin-top:10px">${info?.mode === "direct"
            ? "A run creates the account from this PC\u2019s own address. The $0.20 starter credit is normally once per IP, so direct is best on a fresh address; if APIModels asks for a Turnstile challenge the runner opens a hidden browser to clear it."
            : "A run signs up through the saved exit. Credentialed and TLS exits are tunnelled by the Node runner, and the $0.20 starter credit is granted to the new IP. A Turnstile challenge is solved through the same exit."}</p>
          <div class="lnch-actions-row" style="margin-top:4px">
            <button type="button" class="lnch-btn ghost" data-action="goto-proxy" ${preview() ? "disabled" : ""}>${icon("external")}Manage proxy route</button>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Create an account</h2><span>${esc(busyText)}</span></div>
          <p class="lnch-help">One run rents a temp.tf mailbox on the real outlook.com / hotmail.com pool (never a disposable domain), requests the six-digit code, finishes signup, confirms the starter credit and mints an API key. The signup is plain HTTPS; if APIModels answers <b>challenge_required</b> the runner falls back to a hidden browser for Turnstile.</p>
          <div class="lnch-lane-meta">
            <span class="lnch-tag ${running ? "" : "bad"}">APIModels ${esc(busyText)}</span>
            <span class="lnch-tag">${esc(routeLabel)} route</span>
            ${info?.activeProxy ? `<span class="lnch-tag">exit ${esc(info.activeProxy)}</span>` : ""}
          </div>
          ${note ? `<p class="lnch-help" style="margin-top:10px">${esc(note)}</p>` : ""}
          ${error ? `<p class="lnch-help bad" style="margin-top:10px">${esc(error)}</p>` : ""}
          ${!ready ? `<p class="lnch-help warn" style="margin-top:10px">${!info?.node ? "Node.js was not found. Install it or set node_path in Settings." : "The APIModels files are missing from this build."}</p>` : ""}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn primary" data-action="apimodels-run" ${preview() || running || !ready ? "disabled" : ""}>${icon("play")}Create account</button>
            <button type="button" class="lnch-btn" data-action="apimodels-stop" ${preview() || !running ? "disabled" : ""}>${icon("stop")}Stop</button>
            <button type="button" class="lnch-btn ghost" data-action="refresh" ${preview() ? "disabled" : ""}>${icon("refresh")}Refresh</button>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Chat lane</h2><span>${laneUp ? "running" : esc(laneState)}</span></div>
          <p class="lnch-help">APIModels models show up in the chat model picker as their own lane. Requests go to api.apimodels.app with a saved sk_ key; a key that is rejected or out of credit rotates to the next saved account.</p>
          <div class="lnch-lane-meta">
            <span class="lnch-tag ${laneUp ? "" : "bad"}">${laneUp ? `port ${esc(lane?.port || "")}` : "lane stopped"}</span>
            <span class="lnch-tag">${lane?.account ? esc(lane.account) : "no account yet"}</span>
          </div>
          ${lane?.note ? `<p class="lnch-help" style="margin-top:10px">${esc(lane.note)}</p>` : ""}
          ${lane?.lastError ? `<p class="lnch-help bad" style="margin-top:10px">${esc(lane.lastError)}</p>` : ""}
          <div class="lnch-actions-row" style="margin-top:12px">
            <button type="button" class="lnch-btn ${laneUp ? "" : "primary"}" data-action="apimodels-lane" data-lane-action="start" ${preview() || !ready || !accounts.length ? "disabled" : ""}>${icon("play")}Start lane</button>
            <button type="button" class="lnch-btn" data-action="apimodels-lane" data-lane-action="restart" ${preview() || !ready || !accounts.length ? "disabled" : ""}>${icon("refresh")}Restart</button>
            <button type="button" class="lnch-btn" data-action="apimodels-lane" data-lane-action="stop" ${preview() || !laneUp ? "disabled" : ""}>${icon("stop")}Stop lane</button>
          </div>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Accounts</h2><span>${accounts.length ? `${accounts.length} recent${deadCount ? ` \u00b7 ${deadCount} dead` : ""}` : "none yet"}</span></div>
          <label class="lnch-check">
            <input type="checkbox" data-auto-delete="apimodels" ${autoDeleteDead ? "checked" : ""} ${preview() ? "disabled" : ""} />
            Automatically delete dead accounts
          </label>
          <p class="lnch-help">${autoDeleteDead
            ? "Dead accounts are removed automatically when APIModels rejects a key or reports it is out of credit."
            : "When on, APIModels accounts whose key is rejected or out of credit are removed from this app automatically. Off keeps them so you can review them."}</p>
          <div class="lnch-actions-row" style="margin-bottom:10px">
            <button type="button" class="lnch-btn danger" data-action="apimodels-delete-dead" ${preview() || !deadCount ? "disabled" : ""}>Delete dead accounts${deadCount ? ` (${deadCount})` : ""}</button>
          </div>
          ${accountRows}
          <p class="lnch-help" style="margin-top:10px">API keys are stored in this app\u2019s data folder${info?.stateDir ? ` (${esc(info.stateDir)})` : ""}, so they survive app updates. Deleting removes the saved key from this app; it does not delete the remote account.</p>
        </div>

        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Run log</h2><span>live output</span></div>
          <pre class="lnch-log">${esc(info?.log || "APIModels has not written anything yet.")}</pre>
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

    return `
      <div class="lnch-settings">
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
              <span>Start the lanes when freeclaude opens</span>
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
            <p class="lnch-help" style="margin-top:10px">Quitting stops the lanes. Closing the chat window also stops them after a few seconds.</p>
          </form>
        </div>

        <div class="lnch-card pad">
          <div class="lnch-section-title first"><h2>Proxy</h2><span>${esc(proxyRoute(String(cap.mode || "direct")).label)}</span></div>
          <div class="lnch-path"><span class="lnch-path-label">Route</span><span class="lnch-path-value">${esc(proxyRoute(String(cap.mode || "direct")).label)} \u00b7 ${esc(cap.mode === "pool" ? (freePool ? `${freePool} free exits` : "free list") : cap.mode === "simplyproxies" ? (cap.simplyproxies?.count ? `${esc(cap.simplyproxies.host || "proxy.simplyproxies.com")}:${esc(cap.simplyproxies.port || "6889")}` : "credentials needed") : cap.mode === "custom" ? (cap.configured ? `${cap.host}:${cap.port}` : "not configured") : "this PC")}</span></div>
          <p class="lnch-help">${cap.mode === "pool"
            ? "Free shared exits are downloaded when the lane starts. They are often slow or dead and can see traffic."
            : cap.mode === "simplyproxies"
              ? "Your SimplyProxies account over its TLS endpoint, shared by every lane. The password is stored with Windows DPAPI."
              : cap.mode === "custom"
                ? "Your own exit, shared by every lane. The password is stored with Windows DPAPI."
                : "No proxy. The lane uses this PC\u2019s IP, which gives five guest messages a day."}</p>
          ${cap.mode === "pool" && freeNote ? `<p class="lnch-help ${freePool ? "" : "bad"}">${esc(freeNote)}</p>` : ""}
          <div class="lnch-actions-row">
            <button type="button" class="lnch-btn ${cap.mode === "direct" ? "primary" : ""}" data-action="goto-proxy" ${preview() ? "disabled" : ""}>${icon("external")}Manage proxy</button>
          </div>
          <div class="lnch-actions-row" style="margin-top:10px">
            <a class="lnch-btn ghost" href="https://simplyproxies.com/" target="_blank" rel="noreferrer">${icon("external")}Open SimplyProxies</a>
            <a class="lnch-btn ghost" href="https://temp.tf" target="_blank" rel="noreferrer">${icon("external")}Temp mail</a>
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
          <div class="lnch-section-title first"><h2>Lanes</h2><span>${upCount} of ${laneRows.length} running</span></div>
          ${laneRows.map((row) => `
            <div class="lnch-path">
              <span class="lnch-path-label">${esc(row.label || row.id)}</span>
              <span class="lnch-path-value">${row.up ? "running" : "stopped"}${row.accounts === undefined ? "" : ` \u00b7 ${esc(row.accounts)} account${Number(row.accounts) === 1 ? "" : "s"}`}</span>
            </div>`).join("") || '<p class="lnch-help">The desktop host is not attached.</p>'}
          <p class="lnch-help" style="margin-top:10px">Infinall, GPTree and APIModels start and stop from their own pages.</p>
        </div>

        <div class="lnch-card pad wide">
          <div class="lnch-section-title first"><h2>Host log</h2><span>${esc(paths.bridgeLog || "live output")}</span></div>
          <pre class="lnch-log" id="lnch-log">${esc(L.log || "The bridge has not written a log yet.")}</pre>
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

  /* ----------------------------------------------------------------- shell */

  function render() {
    const box = root();
    if (!box || box.hidden) return;
    const pages = {
      lanes: pageProxy,
      infinall: pageInfinall,
      gptree: pageGptree,
      apimodels: pageApimodels,
      models: pageModels,
      connections: pageConnections,
      tools: pageTools,
      settings: pageSettings,
    };
    const page = NAV.find((row) => row.id === L.page) || NAV[0];
    el("lnch-eyebrow").textContent = "Control center";
    el("lnch-title").textContent = page.label;
    el("lnch-actions").innerHTML = `
      <button type="button" class="lnch-btn ghost" data-action="refresh">${icon("refresh")}Refresh</button>
      <button type="button" class="lnch-btn" data-action="close" title="Back to chat">${icon("back")}Close</button>
    `;
    // A background load, Refresh or route switch rebuilds this panel. Keep
    // whatever is already typed in the proxy form so credentials cannot be
    // wiped halfway through entering them.
    const typed = {};
    document
      .querySelectorAll("#lnch-body #proxy-form input, #lnch-body #proxy-form textarea")
      .forEach((node) => {
        if (node.id) typed[node.id] = node.value;
      });
    el("lnch-body").innerHTML = previewNote() + notice() + (pages[L.page] || pageProxy)();
    Object.entries(typed).forEach(([id, value]) => {
      if (!value) return;
      const node = el(id);
      if (node && !node.value) node.value = value;
    });
    paintNav();
    paintStatus();
    wire();
  }

  function paintNav() {
    const nav = el("lnch-nav");
    if (!nav) return;
    nav.innerHTML = NAV.map((row) => `
      <button type="button" data-page="${row.id}" class="${row.id === L.page ? "active" : ""}">${icon(row.icon)}${row.label}</button>
    `).join("");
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
      const conn = event.target.closest("[data-conn]");
      if (conn) {
        L.openConn = L.openConn === conn.dataset.conn ? "" : conn.dataset.conn;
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

      if (kind === "refresh") load();
      else if (kind === "refresh-log") loadLog();
      else if (kind === "close" || kind === "chat") closeLauncher();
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
      else if (kind === "inf-generate") generateInfinall(action);
      else if (kind === "inf-start") infinallAction(action, "start");
      else if (kind === "inf-stop") infinallAction(action, "stop");
      else if (kind === "inf-restart") infinallAction(action, "restart");
      else if (kind === "gptree-run") gptreeRun(action);
      else if (kind === "gptree-stop") gptreeStop(action);
      else if (kind === "gptree-lane") gptreeLane(action, action.dataset.laneAction || "start");
      else if (kind === "gptree-delete-dead") deleteDeadAccounts("gptree", action);
      else if (kind === "gptree-delete-account") deleteAccountRow("gptree", action.dataset.email || "", action);
      else if (kind === "apimodels-run") apimodelsRun(action);
      else if (kind === "apimodels-stop") apimodelsStop(action);
      else if (kind === "apimodels-lane") apimodelsLane(action, action.dataset.laneAction || "start");
      else if (kind === "apimodels-delete-dead") deleteDeadAccounts("apimodels", action);
      else if (kind === "apimodels-delete-account") deleteAccountRow("apimodels", action.dataset.email || "", action);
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
      else if (kind === "save-host") saveHost(action);
      else if (kind === "connect") connectApp(action);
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
      const toggle = event.target.closest("[data-auto-delete]");
      if (toggle) setAutoDeleteDead(toggle);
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

  async function generateInfinall(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Generating\u2026", async () => {
      L.notice = "Creating an Infinall account \u2014 usually under a minute.";
      L.noticeKind = "";
      render();
      try {
        const result = await post("/api/host/infinall/generate", {});
        if (result?.infinall) L.infinall = result.infinall;
        L.notice = result?.message || "Infinall account created.";
        L.noticeKind = "ok";
      } catch (error) {
        L.notice = error.message || "The account could not be created.";
        L.noticeKind = "bad";
      }
    });
    render();
    load();
  }

  async function infinallAction(button, verb) {
    if (preview()) return previewAction(button);
    const labels = { start: "Starting\u2026", stop: "Stopping\u2026", restart: "Restarting\u2026" };
    await busy(button, labels[verb] || "Working\u2026", async () => {
      try {
        const result = await post("/api/host/infinall/lane", { action: verb });
        if (result?.infinall) L.infinall = result.infinall;
        const up = Boolean(result?.infinall?.up);
        L.notice = verb === "stop"
          ? "Infinall stopped."
          : up
            ? "Infinall is running."
            : (result?.infinall?.lastError || "The Infinall lane did not start. Check its log.");
        L.noticeKind = verb === "stop" ? "" : up ? "ok" : "bad";
      } catch (error) {
        L.notice = error.message || "The Infinall lane did not respond.";
        L.noticeKind = "bad";
      }
    });
    render();
    load();
  }

  async function gptreeRun(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Starting\u2026", async () => {
      try {
        const result = await post("/api/host/gptree/run", {});
        if (result?.gptree) L.gptree = result.gptree;
        L.notice = result?.message || "GPTree run started.";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "GPTree could not start.";
        L.noticeKind = "bad";
      }
    });
    render();
    pollGptree();
  }

  async function gptreeStop(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Stopping\u2026", async () => {
      try {
        const result = await post("/api/host/gptree/stop", {});
        if (result?.gptree) L.gptree = result.gptree;
        L.notice = "GPTree stopped.";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "GPTree did not respond.";
        L.noticeKind = "bad";
      }
    });
    render();
    load();
  }

  async function gptreeLane(button, action) {
    if (preview()) return previewAction(button);
    await busy(button, action === "stop" ? "Stopping\u2026" : "Starting\u2026", async () => {
      try {
        const result = await post("/api/host/gptree/lane", { action });
        if (result?.gptree) L.gptree = result.gptree;
        L.notice =
          action === "stop"
            ? "GPTree lane stopped."
            : "GPTree lane is up. Pick a GPTree model in the chat model menu.";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "The GPTree lane did not answer.";
        L.noticeKind = "bad";
      }
    });
    render();
    pollGptree();
  }

  function pollGptree() {
    clearTimeout(L.gptreePoll);
    const tick = async () => {
      if (L.page !== "gptree") {
        L.gptreePoll = 0;
        return;
      }
      await load();
      const info = L.gptree;
      const laneState = String(info?.lane?.state || "");
      if (info?.running || laneState === "starting" || laneState === "up" || info?.lane?.up) {
        L.gptreePoll = setTimeout(tick, 5000);
        return;
      }
      L.gptreePoll = 0;
      if (info?.status === "done") {
        L.notice = info.note || "Account created and verified.";
        L.noticeKind = "ok";
      } else if (info?.lastError) {
        L.notice = info.lastError;
        L.noticeKind = "bad";
      }
      render();
    };
    L.gptreePoll = setTimeout(tick, 1500);
  }

  async function apimodelsRun(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Starting\u2026", async () => {
      try {
        const result = await post("/api/host/apimodels/run", {});
        if (result?.apimodels) L.apimodels = result.apimodels;
        L.notice = result?.message || "APIModels run started.";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "APIModels could not start.";
        L.noticeKind = "bad";
      }
    });
    render();
    pollApimodels();
  }

  async function apimodelsStop(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Stopping\u2026", async () => {
      try {
        const result = await post("/api/host/apimodels/stop", {});
        if (result?.apimodels) L.apimodels = result.apimodels;
        L.notice = "APIModels stopped.";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "APIModels did not respond.";
        L.noticeKind = "bad";
      }
    });
    render();
    load();
  }

  async function apimodelsLane(button, action) {
    if (preview()) return previewAction(button);
    await busy(button, action === "stop" ? "Stopping\u2026" : "Starting\u2026", async () => {
      try {
        const result = await post("/api/host/apimodels/lane", { action });
        if (result?.apimodels) L.apimodels = result.apimodels;
        L.notice =
          action === "stop"
            ? "APIModels lane stopped."
            : "APIModels lane is up. Pick an APIModels model in the chat model menu.";
        L.noticeKind = "";
      } catch (error) {
        L.notice = error.message || "The APIModels lane did not answer.";
        L.noticeKind = "bad";
      }
    });
    render();
    pollApimodels();
  }

  function pollApimodels() {
    clearTimeout(L.apimodelsPoll);
    const tick = async () => {
      if (L.page !== "apimodels") {
        L.apimodelsPoll = 0;
        return;
      }
      await load();
      const info = L.apimodels;
      const laneState = String(info?.lane?.state || "");
      if (info?.running || laneState === "starting") {
        L.apimodelsPoll = setTimeout(tick, 5000);
        return;
      }
      L.apimodelsPoll = 0;
      if (info?.status === "done") {
        L.notice = info.note || "Account created, credit claimed and API key minted.";
        L.noticeKind = "ok";
      } else if (info?.lastError) {
        L.notice = info.lastError;
        L.noticeKind = "bad";
      }
      render();
    };
    L.apimodelsPoll = setTimeout(tick, 1500);
  }

  async function setAutoDeleteDead(input) {
    if (preview()) return previewAction(input);
    const lane = input.dataset.autoDelete || "";
    if (lane !== "gptree" && lane !== "apimodels") return;
    const enabled = Boolean(input.checked);
    input.disabled = true;
    try {
      const result = await post(`/api/host/${lane}/accounts`, { action: "auto-delete", enabled });
      if (result?.[lane]) L[lane] = result[lane];
      L.notice = result?.message || "Autodelete setting saved.";
      L.noticeKind = "";
      await load();
    } catch (error) {
      input.checked = !enabled;
      L.notice = error.message || "The autodelete setting could not be saved.";
      L.noticeKind = "bad";
    }
    render();
  }

  async function deleteDeadAccounts(lane, button) {
    if (preview()) return previewAction(button);
    const info = L[lane];
    const deadCount = Number(info?.deadCount || 0);
    const label = lane === "gptree" ? "GPTree" : "APIModels";
    const ok = await fcConfirm(
      deadCount
        ? `Delete ${deadCount} dead ${label} account${deadCount === 1 ? "" : "s"}? This removes their saved credentials from this app; it does not delete the remote accounts.`
        : `Delete all dead ${label} accounts? This removes their saved credentials from this app; it does not delete the remote accounts.`,
      {
        title: `Delete dead ${label} accounts`,
        confirmLabel: "Delete dead accounts",
        danger: true,
      },
    );
    if (!ok) return;
    await busy(button, "Deleting\u2026", async () => {
      try {
        const result = await post(`/api/host/${lane}/accounts`, { action: "delete-dead" });
        if (result?.[lane]) L[lane] = result[lane];
        L.notice = result?.message || "Dead accounts deleted.";
        L.noticeKind = "ok";
        await load();
      } catch (error) {
        L.notice = error.message || "The dead accounts could not be deleted.";
        L.noticeKind = "bad";
      }
    });
    render();
  }

  async function deleteAccountRow(lane, email, button) {
    if (preview()) return previewAction(button);
    if (!email) return;
    const label = lane === "gptree" ? "GPTree" : "APIModels";
    const ok = await fcConfirm(
      `Delete ${email} from ${label}? This removes its saved credentials from this app; it does not delete the remote account.`,
      {
        title: `Delete ${label} account`,
        confirmLabel: "Delete account",
        danger: true,
      },
    );
    if (!ok) return;
    await busy(button, "Deleting\u2026", async () => {
      try {
        const result = await post(`/api/host/${lane}/accounts`, { action: "delete", email });
        if (result?.[lane]) L[lane] = result[lane];
        L.notice = result?.message || "Account deleted.";
        L.noticeKind = "ok";
        await load();
      } catch (error) {
        L.notice = error.message || "The account could not be deleted.";
        L.noticeKind = "bad";
      }
    });
    render();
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
      if (mode === "simplyproxies") {
        body.username = readValue("px-sp-username");
        body.host = readValue("px-sp-host");
        body.port = readValue("px-sp-port");
        const password = el("px-sp-password")?.value || "";
        if (password) body.password = password;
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
          ? "Direct saved. Restart the lane to use this PC\u2019s IP."
          : "Direct saved. The lane will use this PC\u2019s IP.";
      } else if (saved === "pool") {
        notice = anyUp
          ? "Proxy list saved. Restart the lane to download the current list."
          : "Proxy list saved. Start the lane to download the current list.";
      } else if (saved === "simplyproxies") {
        const sp = after?.proxy?.simplyproxies || {};
        const ready = Boolean(sp.username && sp.hasPassword && Number(sp.count));
        notice = !ready
          ? "SimplyProxies selected, but the username, password or endpoint is missing."
          : anyUp
            ? `SimplyProxies saved (${sp.host || "proxy.simplyproxies.com"}:${sp.port || "6889"}). Restart the lane to use it.`
            : `SimplyProxies saved (${sp.host || "proxy.simplyproxies.com"}:${sp.port || "6889"}). Start the lane to use it.`;
        kind = ready ? "ok" : "bad";
      } else {
        notice = anyUp
          ? "Custom exit saved. Restart the lane to use it."
          : "Custom exit saved. Start the lane to use it.";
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
      "Clear the saved proxy route and its credentials? The lane will use this PC\u2019s IP.",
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
        ? "Proxy cleared. Restart the lane to use this PC\u2019s IP."
        : "Proxy cleared. The lane will use this PC\u2019s IP.";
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
      if (mode === "simplyproxies" || mode === "custom") {
        const body = { mode };
        if (mode === "simplyproxies") {
          body.username = readValue("px-sp-username");
          body.host = readValue("px-sp-host");
          body.port = readValue("px-sp-port");
          const password = el("px-sp-password")?.value || "";
          if (password) body.password = password;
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

  async function connectApp(button) {
    if (preview()) return previewAction(button);
    const app = button.dataset.app || "";
    if (!app) return;
    await busy(button, "Writing config\u2026", async () => {
      const result = await post("/api/host/connections", { app });
      if (result && result.view && result.view.ok) L.connections = result.view;
      const message = (result && result.message) || "Config updated.";
      const warning = (result && result.warning) || "";
      L.notice = warning ? `${message} ${warning}` : message;
      L.noticeKind = warning ? "" : "ok";
      render();
    });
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

  async function openTarget(button) {
    if (preview()) return previewAction(button);
    await busy(button, "Opening\u2026", async () => {
      await post("/api/host/open", { target: button.dataset.target || "" });
    });
  }

  async function quitApp(button) {
    if (preview()) return previewAction(button);
    const ok = await fcConfirm("Quit freeclaude and stop its lanes?", {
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
    L.page = page || L.page || "lanes";
    L.notice = "";
    L.noticeKind = "";
    box.hidden = false;
    document.body.classList.add("launcher-open");
    render();
    load().then(() => {
      if (L.page === "gptree" && L.gptree?.running && !L.gptreePoll) pollGptree();
      if (L.page === "apimodels" && (L.apimodels?.running || L.apimodels?.lane?.state === "starting") && !L.apimodelsPoll) pollApimodels();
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
    if (box.hidden) openLauncher("lanes");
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
        if (L.page === "gptree" && L.gptree?.running && !L.gptreePoll) pollGptree();
        if (L.page === "apimodels" && (L.apimodels?.running || L.apimodels?.lane?.state === "starting") && !L.apimodelsPoll) pollApimodels();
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
