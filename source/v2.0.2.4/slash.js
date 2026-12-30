/* Accounts — slashmodel signups, keys and balances.
 *
 * Talks to desktop/slashmodel/bridge.mjs on loopback (default 8796). The bridge
 * owns the account keys and the signup process; this file only paints and asks.
 *
 * Also exposes window.SlashProvider for app.js: the picker's "slashmodel" lane
 * and the streaming call both come from here, so the chat path never has to
 * know how the bridge works.
 */
(() => {
  "use strict";

  const PORT = Number(window.FREECLAUDE_SLASH_PORT || 8796);
  const BASE = `http://127.0.0.1:${PORT}`;
  const STORE = "freeclaude.slashmodel";

  const $ = (id) => document.getElementById(id);

  const state = {
    online: false,
    keys: [],
    job: null,
    jobTimer: 0,
    families: [],
    loadedAt: 0,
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

  const api = (path, init) => fetch(`${BASE}${path}`, init);

  /* ------------------------------------------------------------------ paint */

  function toast(text) {
    const el = $("slash-toast");
    if (!el) return;
    el.textContent = text;
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(() => {
      el.hidden = true;
    }, 2200);
  }

  function paintStatus() {
    const dot = $("slash-status-dot");
    const label = $("slash-status-label");
    if (!dot || !label) return;
    const cls = state.online ? (state.keys.length ? "ok" : "warn") : "bad";
    dot.className = `slash-dot ${cls}`;
    label.textContent = state.online
      ? state.keys.length
        ? `${state.keys.length} key${state.keys.length === 1 ? "" : "s"} · bridge live`
        : "bridge live · no key yet"
      : "bridge offline";
  }

  function paintKeys() {
    const host = $("slash-keys");
    if (!host) return;
    host.innerHTML = "";

    if (!state.keys.length) {
      const empty = document.createElement("div");
      empty.className = "slash-empty";
      empty.textContent = state.online
        ? "No keys yet. Create an account — it signs up, verifies the email, claims the welcome credit and mints a key."
        : "Start the bridge (node desktop/slashmodel/bridge.mjs) and this list fills in.";
      host.append(empty);
      return;
    }

    for (const key of state.keys) {
      const row = document.createElement("div");
      row.className = "slash-key";

      const main = document.createElement("div");
      main.className = "slash-key-main";

      const label = document.createElement("div");
      label.className = "slash-key-label";
      const title = document.createElement("span");
      title.textContent = key.label || key.email || key.keyMasked;
      label.append(title);
      const pill = document.createElement("span");
      pill.className = "slash-pill";
      pill.textContent = key.source === "signup" ? "signup" : "manual";
      label.append(pill);

      const meta = document.createElement("div");
      meta.className = "slash-key-meta";
      if (key.email) {
        const email = document.createElement("span");
        email.textContent = key.email;
        meta.append(email);
      }
      const code = document.createElement("code");
      code.textContent = key.keyMasked || "—";
      meta.append(code);

      main.append(label, meta);

      const balance = document.createElement("div");
      balance.className = "slash-balance";
      balance.textContent =
        key.balance === null || key.balance === undefined ? "—" : `$${Number(key.balance).toFixed(2)}`;

      const actions = document.createElement("div");
      actions.className = "slash-key-actions";

      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "slash-btn small ghost";
      copy.textContent = "Copy";
      copy.addEventListener("click", async () => {
        const full = await revealKey(key.id);
        if (!full) return toast("Key not readable — mint a new one");
        await navigator.clipboard.writeText(full).catch(() => {});
        toast("Key copied");
      });

      const use = document.createElement("button");
      use.type = "button";
      use.className = "slash-btn small";
      use.textContent = "Use";
      use.title = "Make this key the active one for chat";
      use.addEventListener("click", () => {
        writeStore({ activeKeyId: key.id });
        toast(`Active key: ${key.label || key.email || key.id}`);
        refreshModels(true);
      });

      const del = document.createElement("button");
      del.type = "button";
      del.className = "slash-btn small ghost";
      del.textContent = "Remove";
      del.addEventListener("click", async () => {
        await api(`/keys/${encodeURIComponent(key.id)}`, { method: "DELETE" }).catch(() => {});
        await loadKeys();
      });

      actions.append(copy, use, del);
      row.append(main, balance, actions);
      host.append(row);
    }
  }

  function paintJob() {
    const card = $("slash-job-card");
    const log = $("slash-log");
    const status = $("slash-job-status");
    if (!card || !log || !status) return;

    if (!state.job) {
      card.hidden = true;
      return;
    }
    card.hidden = false;

    const job = state.job;
    status.textContent =
      job.status === "running"
        ? job.stage || "working"
        : job.status === "done"
          ? "done"
          : "failed";

    const rows = (job.logs || []).slice(-40).map((line) => {
      const clean = String(line).replace(/^\[\d+\/\d+\]\s*/, "");
      let cls = "";
      if (/CREATED|turnstile ok|balance Cost|\$0\.\d|api key/i.test(clean)) cls = "row-ok";
      else if (/FAILED|error|no api key/i.test(clean)) cls = "row-bad";
      else if (/account created|signed in|verify/i.test(clean)) cls = "row-stage";
      const div = document.createElement("div");
      div.className = cls;
      div.textContent = clean;
      return div;
    });

    log.replaceChildren(...rows);
    log.scrollTop = log.scrollHeight;
  }

  /* -------------------------------------------------------------------- api */

  async function loadHealth() {
    try {
      const res = await api("/health", { cache: "no-store" });
      state.online = res.ok;
      if (res.ok) state.health = await res.json();
    } catch {
      state.online = false;
    }
    paintStatus();
  }

  async function loadKeys() {
    try {
      const res = await api("/keys", { cache: "no-store" });
      state.keys = res.ok ? await res.json() : [];
    } catch {
      state.keys = [];
    }
    paintStatus();
    paintKeys();
  }

  async function revealKey(id) {
    try {
      const res = await api("/keys?reveal=1", { cache: "no-store" });
      if (!res.ok) return "";
      const rows = await res.json();
      return rows.find((row) => row.id === id)?.key || "";
    } catch {
      return "";
    }
  }

  function activeKeyId() {
    const saved = readStore().activeKeyId;
    if (saved && state.keys.some((row) => row.id === saved)) return saved;
    return state.keys[0]?.id || "";
  }

  async function startSignup() {
    if (state.busy) return;
    state.busy = true;
    const btn = $("slash-create");
    if (btn) btn.disabled = true;

    try {
      const res = await api("/signup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ headful: true }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.jobId) {
        toast(body.error || "Could not start the signup");
        return;
      }
      state.job = { id: body.jobId, status: "running", logs: [], stage: "starting" };
      paintJob();
      pollJob(body.jobId);
    } catch {
      toast("Bridge is not answering");
    } finally {
      state.busy = false;
      if (btn) btn.disabled = false;
    }
  }

  function pollJob(id) {
    clearTimeout(state.jobTimer);
    state.jobTimer = setTimeout(async () => {
      try {
        const res = await api(`/jobs/${encodeURIComponent(id)}`, { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const job = await res.json();
        state.job = job;
        paintJob();

        if (job.status === "running") {
          pollJob(id);
          return;
        }

        await loadKeys();
        await refreshModels(true);
        if (job.status === "done") {
          toast(job.result?.hasKey ? "Account + key ready" : "Account ready — mint a key on /keys");
        } else {
          toast(job.error || "Signup failed");
        }
      } catch {
        clearTimeout(state.jobTimer);
      }
    }, 1400);
  }

  /* ----------------------------------------------------------- model bridge */

  /**
   * Families the picker consumes. Shape mirrors app.js puterFamily(): key, name,
   * provider, context, modes/modeList, lanes, model.
   */
  async function loadFamilies(force = false) {
    if (!force && state.families.length && Date.now() - state.loadedAt < 120000) return state.families;
    try {
      const res = await api("/v1/models", { cache: "no-store" });
      if (!res.ok) {
        state.families = [];
        return state.families;
      }
      const body = await res.json();
      const rows = (body.data || []).map((model) => {
        const context = Number(model.context) || 0;
        return {
          key: `slash:${model.id}`,
          name: model.name || model.id,
          provider: providerName(model.provider),
          description: "Through your slashmodel key.",
          featured: false,
          context,
          available: true,
          modes: { fast: { context, available: true } },
          modeList: ["fast"],
          lanes: ["slash"],
          model: model.id,
        };
      });
      state.families = rows;
      state.loadedAt = Date.now();
      return rows;
    } catch {
      state.families = [];
      return state.families;
    }
  }

  function providerName(value) {
    const key = String(value || "").trim();
    if (!key) return "slashmodel";
    const map = {
      anthropic: "Anthropic",
      openai: "OpenAI",
      google: "Google",
      deepseek: "DeepSeek",
      alibaba: "Alibaba",
      meta: "Meta",
      "meta-llama": "Meta",
      mistralai: "Mistral",
      xai: "xAI",
      minimax: "MiniMax",
      moonshot: "Moonshot",
      zhipu: "Z.ai",
    };
    return map[key.toLowerCase()] || key[0].toUpperCase() + key.slice(1);
  }

  /** Stream one completion from the bridge. Same contract as streamPuter. */
  async function stream(assistant, history, signal, onDelta, family) {
    const keyId = activeKeyId();
    const model = family?.model || String(family?.key || "").replace(/^slash:/, "");
    const messages = (history || []).map((row) => ({
      role: row.role === "assistant" ? "assistant" : "user",
      content: String(row.content || ""),
    }));

    const res = await api("/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(keyId ? { "x-slash-key": keyId } : {}),
      },
      body: JSON.stringify({ model, messages, stream: true }),
      signal,
    });

    if (!res.ok || !res.body) {
      let detail = "";
      try {
        const body = await res.json();
        detail = body.error || body.message || "";
      } catch {
        detail = `HTTP ${res.status}`;
      }
      throw Object.assign(new Error(detail || "slashmodel request failed"), { slash: true });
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

  window.SlashProvider = {
    port,
    available: () => state.online && state.keys.length > 0,
    families: () => state.families,
    loadFamilies,
    stream,
    reload: async () => {
      await loadHealth();
      await loadKeys();
      await loadFamilies(true);
    },
  };

  /* ------------------------------------------------------------------- boot */

  async function refreshModels(force) {
    if (!state.online || !state.keys.length) {
      state.families = [];
      return;
    }
    await loadFamilies(force);
    window.dispatchEvent(new CustomEvent("slash:models"));
  }

  async function boot() {
    const create = $("slash-create");
    const refresh = $("slash-refresh");
    const openKeys = $("slash-open-keys");

    create?.addEventListener("click", startSignup);
    refresh?.addEventListener("click", async () => {
      await loadHealth();
      await loadKeys();
      await refreshModels(true);
      toast("Refreshed");
    });
    openKeys?.addEventListener("click", () => {
      window.open("https://slashmodel.com/keys", "_blank", "noopener");
    });

    await loadHealth();
    await loadKeys();
    await refreshModels(false);

    // A signup started in a previous session keeps streaming into the card.
    try {
      const res = await api("/health", { cache: "no-store" });
      if (res.ok) {
        const health = await res.json();
        if (health.signingUp) toast("A signup is still running");
      }
    } catch {
      /* offline */
    }

    paintJob();
  }

  window.SlashView = {
    show() {
      paintStatus();
      paintKeys();
      paintJob();
      boot().catch(() => {});
    },
    hide() {
      clearTimeout(state.jobTimer);
    },
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
