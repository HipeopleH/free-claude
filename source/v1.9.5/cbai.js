/* CodeByAI — signup automation, keys and chat lane.
 *
 * Talks to desktop/codebyai/bridge.mjs on loopback (default 8797). The bridge
 * owns the account keys and runs the signup automation; this file only paints,
 * asks, and exposes window.CbaiProvider for app.js — the picker's "codebyai"
 * lane and the streaming call both come from here.
 */
(() => {
  "use strict";

  const PORT = Number(window.FREECLAUDE_CBAI_PORT || 8797);
  const BASE = `http://127.0.0.1:${PORT}`;
  const STORE = "freeclaude.codebyai";
  const PREFIX = "cbai:";

  const $ = (id) => document.getElementById(id);

  const state = {
    online: false,
    keys: [],
    keysLoaded: false,
    families: [],
    loadedAt: 0,
    job: null,
    jobTimer: 0,
    busy: false,
    lastError: "",
  };

  /* --------------------------------------------------------------- storage */

  function readStore() {
    try {
      const row = JSON.parse(localStorage.getItem(STORE) || "null");
      return row && typeof row === "object" ? row : {};
    } catch {
      return {};
    }
  }

  function writeStore(patch) {
    const next = { ...readStore(), ...patch };
    try {
      localStorage.setItem(STORE, JSON.stringify(next));
    } catch {
      /* blocked */
    }
    return next;
  }

  const port = () => {
    const saved = readStore().port;
    return Number(saved) > 0 ? Number(saved) : PORT;
  };

  // The desktop host owns the lane and may pick a different port. Ask it once;
  // when this page is served by the host the answer is same-origin, and a
  // standalone chat.html simply falls back to the default.
  let portCache = 0;
  let portAt = 0;
  // A lane restart can move the bridge to a new port. Keep the cached answer
  // short-lived (and let callers force a re-read) so the page follows it
  // instead of talking to the dead port until a full reload.
  async function resolvePort(force = false) {
    if (portCache && !force && Date.now() - portAt < 15000) return portCache;
    try {
      const res = await fetch("/api/host", { cache: "no-store" });
      if (res.ok) {
        const body = await res.json();
        const value = Number(body?.codebyai?.port);
        if (value > 0) {
          portCache = value;
          portAt = Date.now();
          return portCache;
        }
      }
    } catch {
      /* file:// or no host: use the saved/default port */
    }
    if (!portCache) portCache = port();
    portAt = Date.now();
    return portCache;
  }

  async function wakeLane() {
    if (!/^https?:$/.test(location.protocol)) return false;
    try {
      const res = await fetch("/api/host/codebyai/lane", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "start" }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  const api = async (path, init) =>
    fetch(`http://127.0.0.1:${await resolvePort()}${path}`, init);

  /* ------------------------------------------------------------------ paint */

  function toast(text) {
    let el = $("cbai-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "cbai-toast";
      el.style.cssText =
        "position:fixed;right:18px;bottom:18px;z-index:99999;padding:10px 14px;" +
        "border-radius:8px;background:#1d1d20;color:#e8e8ea;font:13px/1.4 system-ui;" +
        "box-shadow:0 6px 24px rgba(0,0,0,.35);opacity:0;transition:opacity .2s";
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.style.opacity = "1";
    clearTimeout(el._t);
    el._t = setTimeout(() => (el.style.opacity = "0"), 2400);
  }

  async function loadHealth() {
    try {
      const res = await api("/health", { cache: "no-store" });
      if (!res.ok) throw new Error("bridge offline");
      const body = await res.json();
      state.online = Boolean(body.ok);
      state.busy = Boolean(body.signingUp);
      state.lastError = "";
    } catch {
      state.online = false;
      state.lastError = "bridge offline";
    }
    return state.online;
  }

  async function loadKeys() {
    try {
      const res = await api("/keys", { cache: "no-store" });
      if (!res.ok) throw new Error(`keys HTTP ${res.status}`);
      const body = await res.json();
      if (Array.isArray(body)) {
        state.keys = body;
        state.keysLoaded = true;
      }
    } catch {
      // A restarting bridge must not look like the accounts were deleted.
      // Keep the last known list until a real answer arrives.
    }
    return state.keys;
  }

  function notifyKeys() {
    window.dispatchEvent(
      new CustomEvent("cbai:keys", { detail: { count: state.keys.length } }),
    );
  }

  // Re-read the bridge's key list without touching the model catalogue. The
  // sidebar count is driven by this so a signup, a lane restart or a bridge
  // port change updates it within seconds.
  async function refreshKeys() {
    await resolvePort(true);
    await loadHealth();
    await loadKeys();
    notifyKeys();
    return state.keys;
  }

  /* ----------------------------------------------------------- model bridge */

  function providerName(value) {
    const key = String(value || "").trim();
    if (!key) return "CodeByAI";
    const map = {
      anthropic: "Anthropic",
      claude_code: "Anthropic",
      "claude-code": "Anthropic",
      openai: "OpenAI",
      google: "Google",
      deepseek: "DeepSeek",
      xai: "xAI",
      alibaba: "Alibaba",
    };
    return map[key.toLowerCase()] || key[0].toUpperCase() + key.slice(1);
  }

  // CodeByAI publishes ids such as "claude-fable-5-2". Turn those into the
  // same friendly label the other lanes use so the picker can merge families
  // instead of listing "Claude Fable 5.2" and "claude-fable-5-2" separately.
  function modelKey(value) {
    return String(value)
      .toLowerCase()
      .replace(/^\s*claude[\s_-]+/, "")
      .replace(/[^a-z0-9]+/g, "");
  }

  function friendlyName(value) {
    const raw = String(value || "").trim();
    if (!/^claude[-_]/i.test(raw)) return raw;
    const parts = raw.replace(/^claude[-_]/i, "").split(/[-_]+/).filter(Boolean);
    // Anthropic snapshots end in a YYYYMMDD stamp; drop it so the label is the
    // model name the other lanes use.
    while (parts.length > 2 && /^\d{8}$/.test(parts[parts.length - 1])) parts.pop();
    if (
      parts.length < 2 ||
      !/^[a-z]+$/i.test(parts[0]) ||
      !parts.slice(1).every((part) => /^\d+$/.test(part))
    ) {
      return raw;
    }
    const word = parts.shift();
    return `Claude ${word[0].toUpperCase()}${word.slice(1).toLowerCase()} ${parts.join(".")}`;
  }

  /**
   * Families the picker consumes. Shape mirrors app.js slashFamily(): key,
   * name, provider, context, modes/modeList, lanes, model.
   */
  async function loadFamilies(force = false) {
    if (!force && state.families.length && Date.now() - state.loadedAt < 120000) {
      return state.families;
    }
    try {
      const res = await api("/v1/models", { cache: "no-store" });
      if (!res.ok) {
        state.families = [];
        return state.families;
      }
      const body = await res.json();
      const merged = new Map();
      for (const model of body.data || []) {
        const id = String(model?.id || "").trim();
        if (!id) continue;
        const rawName = String(model.name && model.name !== id ? model.name : id);
        const name = friendlyName(rawName);
        const key = `${PREFIX}${modelKey(rawName) || modelKey(name) || id.toLowerCase()}`;
        const context = Number(model.context) || 0;
        const available = model.available !== false;
        const mode = String(model.mode || "fast").toLowerCase() === "thinking" ? "thinking" : "fast";
        let row = merged.get(key);
        if (!row) {
          row = {
            key,
            name,
            provider: providerName(model.provider),
            description: "Through your CodeByAI key.",
            featured: false,
            context,
            available,
            modes: {},
            modeList: [],
            lanes: ["cbai"],
            model: id,
            cbaiModel: id,
          };
          merged.set(key, row);
        } else {
          if (/^claude\s/i.test(name) && !/^claude\s/i.test(row.name)) row.name = name;
          row.context = Math.max(row.context, context);
          row.available = row.available || available;
          if (available) {
            row.model = id;
            row.cbaiModel = id;
          }
        }
        row.modes[mode] = { context, available };
      }
      const rows = [...merged.values()].map((row) => {
        row.modeList = ["fast", "thinking"].filter((mode) => row.modes[mode]);
        if (!row.modeList.length) row.modeList = ["fast"];
        return row;
      });
      state.families = rows;
      state.loadedAt = Date.now();
      return rows;
    } catch {
      state.families = [];
      return state.families;
    }
  }

  /** Stream one completion from the bridge. Same contract as SlashProvider.stream. */
  async function stream(assistant, history, signal, onDelta, family) {
    const model = family?.cbaiModel || family?.model || String(family?.key || "").replace(PREFIX, "");
    const messages = (history || []).map((row) => ({
      role: row.role === "assistant" ? "assistant" : "user",
      content: String(row.content || ""),
    }));

    const res = await api("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages, stream: true }),
      signal,
    });

    if (!res.ok || !res.body) {
      let detail = "";
      let hint = "";
      let code = "";
      try {
        const body = await res.json();
        const info = body.error;
        detail = (typeof info === "string" ? info : info?.message) || body.message || "";
        hint = (typeof info === "object" && info?.hint) || "";
        code = (typeof info === "object" && info?.code) || "";
      } catch {
        detail = `HTTP ${res.status}`;
      }
      const authFailure = res.status === 401 || res.status === 403 || code === "auth";
      throw Object.assign(new Error(detail || "CodeByAI request failed"), {
        cbai: true,
        status: res.status,
        code: code || (authFailure ? "auth" : "request_failed"),
        title: authFailure ? "CodeByAI rejected its saved key" : "",
        hint:
          hint ||
          (authFailure
            ? "Open the control center, CodeByAI, and press Create account to mint a fresh key, or switch to a GPTree model."
            : ""),
      });
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const chunk = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        for (const line of chunk.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          try {
            const payload = JSON.parse(data);
            const piece = payload?.choices?.[0]?.delta?.content || "";
            if (piece) onDelta(piece);
          } catch {
            /* keepalive or non-json frame */
          }
        }
      }
    }
    return assistant;
  }

  /* ---------------------------------------------------------------- signup */

  async function startSignup() {
    if (state.busy) {
      toast("a signup is already running");
      return null;
    }
    // Inside the desktop app, let the host start the job: it wakes the lane if
    // needed and its control-center page can show the same run.
    if (/^https?:$/.test(location.protocol)) {
      const host = await fetch("/api/host/codebyai/signup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ count: 1 }),
      }).catch(() => null);
      if (host?.ok) {
        const body = await host.json().catch(() => null);
        if (body?.jobId) {
          state.job = { id: body.jobId, status: "running", logs: [] };
          state.busy = true;
          toast("CodeByAI signup started");
          pollJob();
          return body.jobId;
        }
      }
    }

    const res = await api("/signup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ count: 1 }),
    }).catch(() => null);
    if (!res || !res.ok) {
      toast("bridge offline — start codebyai/bridge.mjs");
      return null;
    }
    const body = await res.json();
    state.job = { id: body.jobId, status: "running", logs: [] };
    state.busy = true;
    toast("CodeByAI signup started");
    pollJob();
    return body.jobId;
  }

  function pollJob() {
    clearTimeout(state.jobTimer);
    if (!state.job?.id) return;
    state.jobTimer = setTimeout(async () => {
      const res = await api(`/jobs/${state.job.id}`, { cache: "no-store" }).catch(() => null);
      if (!res || !res.ok) {
        state.busy = false;
        return;
      }
      const body = await res.json();
      state.job = body;
      if (body.status === "done" || body.status === "fail") {
        state.busy = false;
        await loadKeys();
        notifyKeys();
        await loadFamilies(true);
        window.dispatchEvent(new CustomEvent("cbai:models"));
        toast(body.status === "done" ? "CodeByAI account ready" : `signup failed: ${body.error || ""}`);
        return;
      }
      pollJob();
    }, 1500);
  }

  /* ------------------------------------------------------- optional UI hook */

  function injectButton() {
    // The Accounts header (.slash-actions) is the natural home. If it is not
    // on the page yet, wait for it.
    const row = document.querySelector(".slash-actions");
    if (!row || row.querySelector("#cbai-create")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "cbai-create";
    btn.className = "slash-btn";
    btn.textContent = "Create CodeByAI account";
    btn.addEventListener("click", () => startSignup());
    row.appendChild(btn);
  }

  /* ------------------------------------------------------------------ boot */

  let lastWakeAt = 0;
  async function wakeLaneThrottled() {
    if (Date.now() - lastWakeAt < 15000) return false;
    lastWakeAt = Date.now();
    return wakeLane();
  }

  let watchTimer = 0;
  // Keep checking a cold or restarted lane in the background. The first few
  // attempts can lose the race against Node/the bridge starting; once the
  // catalogue answers, app.js is told and the picker shows CodeByAI.
  function watchLane(delay) {
    clearTimeout(watchTimer);
    watchTimer = setTimeout(async () => {
      if (state.families.length) return;
      if (!state.online) {
        await loadHealth();
        if (!state.online) await wakeLaneThrottled();
      }
      if (state.online && !state.keys.length) await loadKeys();
      const rows = await loadFamilies(true);
      if (rows.length) {
        window.dispatchEvent(new CustomEvent("cbai:models"));
        return;
      }
      watchLane(Math.min(delay + 2000, 10000));
    }, delay);
  }

  (async function init() {
    await loadHealth();
    if (!state.online) {
      // Inside the desktop app the host can start the lane for us; waiting a
      // moment is what makes the picker show CodeByAI on a cold start.
      const woke = await wakeLaneThrottled();
      if (woke) {
        for (let attempt = 0; attempt < 10 && !state.online; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 700));
          await loadHealth();
        }
      }
    }
    await loadKeys();
    notifyKeys();
    // The first catalogue fetch can lose the race against a cold lane. Retry
    // briefly, then tell app.js so an already-open picker repaints.
    let rows = await loadFamilies(true);
    for (let attempt = 0; attempt < 8 && !rows.length; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await loadHealth();
      if (!state.online) await wakeLaneThrottled();
      rows = await loadFamilies(true);
    }
    if (rows.length) window.dispatchEvent(new CustomEvent("cbai:models"));
    else watchLane(3000);
    if (typeof MutationObserver === "function") {
      new MutationObserver(injectButton).observe(document.body, { childList: true, subtree: true });
    }
    injectButton();
  })();

  // Keep the sidebar count honest while the page stays open: a signup may be
  // started from the control center, and a lane restart may change the port.
  const KEYS_REFRESH_MS = 15000;
  setInterval(() => {
    if (document.visibilityState !== "visible") return;
    refreshKeys().catch(() => {});
  }, KEYS_REFRESH_MS);
  window.addEventListener("focus", () => {
    refreshKeys().catch(() => {});
  });

  window.CbaiProvider = {
    port: () => portCache || port(),
    prefix: PREFIX,
    available: () => state.online && (state.keys.length > 0 || state.families.length > 0),
    families: () => state.families,
    keys: () => state.keys,
    loadFamilies,
    refreshKeys,
    stream,
    startSignup,
    reload: async () => {
      await resolvePort(true);
      await loadHealth();
      await loadKeys();
      notifyKeys();
      await loadFamilies(true);
      window.dispatchEvent(new CustomEvent("cbai:models"));
    },
  };
})();
