/* freeclaude preview layer.
 *
 * The chat and the control center talk to the same loopback server in the
 * desktop app. When this folder is opened on its own, or the server is not
 * attached, this file answers the same /api calls with a clearly-labelled
 * local preview. It is a shape-compatible stand-in, not a second backend:
 * the model catalogue is the real Capriole catalogue, the lane is reported
 * as stopped, and every answer says it came from the preview.
 */
(function () {
  "use strict";

  const nativeFetch = window.fetch ? window.fetch.bind(window) : null;
  const isFile = location.protocol === "file:";
  let mode = isFile ? "preview" : "live";
  let lastState = null;

  window.FREECLAUDE_PREVIEW = isFile;

  /* ------------------------------------------------------------ catalogue */

  // The models Capriole's own picker opens on. The preview cannot read the
  // live catalogue, so this mirrors the default list the bridge receives
  // (main catalog group, web-chat rows only). `id` is the exact model_key the
  // bridge expects. Premium-only rows stay listed but unavailable, just like
  // the real lane reports them.
  const CATALOGUE = [
    ["openai/gpt-6.3-astra-thinking", "GPT-6.3 Astra Thinking", "OpenAI", "thinking", "main", 872000, "OpenAI's newest frontier reasoning for your hardest projects"],
    ["openai/gpt-6.3-astra", "GPT-6.3 Astra", "OpenAI", "fast", "main", 872000, "Lighter Astra reasoning for faster responses"],
    ["openai/gpt-6.2-sol-thinking", "GPT-6.2 Sol Thinking", "OpenAI", "thinking", "main", 872000, "Efficient, versatile OpenAI reasoning for everyday work"],
    ["openai/gpt-6.2-sol", "GPT-6.2 Sol", "OpenAI", "fast", "main", 872000, "Lighter Sol reasoning for faster responses"],
    ["anthropic/claude-fable-5-2-thinking", "Fable 5.2 Thinking", "Anthropic", "thinking", "main", 1000000, "Anthropic's reasoning for the most demanding technical work", false],
    ["anthropic/claude-fable-5-2", "Fable 5.2", "Anthropic", "fast", "main", 1000000, "Lighter Fable reasoning for faster responses", false],
    ["anthropic/claude-opus-5-5-thinking", "Opus 5.5 Thinking", "Anthropic", "thinking", "main", 1000000, "Opus reasoning for long-running agentic work with visible thinking summaries", false],
    ["anthropic/claude-opus-5-5", "Opus 5.5", "Anthropic", "fast", "main", 1000000, "Efficient Opus lane for agentic coding and knowledge work", false],
    ["google/gemini-4-carbon-thinking", "Gemini 4 Carbon Thinking", "Google", "thinking", "main", 1048576, "Google's strongest reasoning for the hardest coding and research", false],
    ["google/gemini-4-neon-thinking", "Gemini 4 Neon Thinking", "Google", "thinking", "main", 1048576, "Google reasoning for complex coding and analysis", false],
    ["google/gemini-3.8-flash", "Gemini 3.8 Flash", "Google", "fast", "main", 1048576, "Fast Gemini lane for quick chart-aware answers"],
    ["xai/grok-4.7", "Grok 4.7", "xAI", "thinking", "main", 500000, "xAI's frontier model for coding, agentic tasks, and knowledge work"],
    ["zai/glm-5.4", "GLM 5.4", "Z.ai", "thinking", "main", 1000000, "Z.ai's flagship for coding and deep reasoning"],
    ["zai/glm-5.3-flash", "GLM 5.3 Flash", "Z.ai", "fast", "main", 1000000, "Low-effort Z.ai reasoning for faster responses"],
    ["moonshot/kimi-k3.1-pro-thinking", "Kimi K3.1 Pro Thinking", "Moonshot", "thinking", "main", 1048576, "Kimi's most capable reasoning for coding, 3D creation, and finance"],
    ["moonshot/kimi-k3.1-pro", "Kimi K3.1 Pro", "Moonshot", "fast", "main", 1048576, "Lower-effort Kimi K3.1 Pro for faster responses"],
    ["qwen/qwen4-max-thinking", "Qwen4-Max Thinking", "Alibaba", "thinking", "main", 1000000, "Alibaba's flagship multimodal reasoning for coding and agent tasks"],
    ["qwen/qwen4-max", "Qwen4-Max", "Alibaba", "fast", "main", 1000000, "Lighter Qwen4-Max reasoning for faster responses"],
  ].map(([id, name, vendor, modelMode, group, contextWindow, description, available = true]) => ({
    id,
    name,
    vendor,
    mode: modelMode,
    group,
    context_window: contextWindow,
    description,
    available,
    unavailable_reason: available
      ? ""
      : "Capriole Premium account required. The guest lane cannot use this model.",
  }));

  function familyKey(name) {
    return String(name).toLowerCase().replace(/[^a-z0-9]+/g, "") || String(name).toLowerCase();
  }

  function familyNameOf(name) {
    return String(name).replace(/\s*[(\-\u2013\u2014]?\s*(thinking|reasoning)\s*\)?\s*$/i, "").trim() || String(name);
  }

  // Mirrors chat_server.py _catalog so the preview has the same family,
  // mode, candidate and availability shape as the real state.
  function buildCatalog(entries) {
    const models = [];
    for (const entry of entries) {
      const name = String(entry.name || entry.id);
      const family = familyNameOf(name);
      models.push({
        lane: "capriole",
        id: entry.id,
        name,
        provider: entry.vendor || entry.owned_by || "Capriole",
        mode: entry.mode === "thinking" || entry.mode === "fast"
          ? entry.mode
          : /thinking|reasoning/i.test(name) ? "thinking" : "fast",
        family,
        familyKey: familyKey(family),
        context: Number(entry.context_window) || 0,
        description: entry.description || "",
        featured: entry.group === "main",
        available: entry.available !== false,
        reason: String(entry.unavailable_reason || ""),
      });
    }

    const byKey = new Map();
    for (const model of models) {
      let slot = byKey.get(model.familyKey);
      if (!slot) {
        slot = {
          key: model.familyKey,
          name: model.family,
          provider: model.provider,
          description: model.description,
          featured: false,
          modes: {},
          lanes: [],
          reason: "",
        };
        byKey.set(model.familyKey, slot);
      }
      slot.featured = slot.featured || model.featured;
      if (!slot.description) slot.description = model.description;
      if (!slot.reason && model.reason) slot.reason = model.reason;
      if (!slot.lanes.includes(model.lane)) slot.lanes.push(model.lane);

      const modeSlot = slot.modes[model.mode] || (slot.modes[model.mode] = { context: 0, candidates: [], available: false });
      if (!modeSlot.candidates.some((row) => row.lane === model.lane && row.id === model.id)) {
        modeSlot.candidates.push({
          lane: model.lane,
          id: model.id,
          name: model.name,
          context: model.context,
          mode: model.mode,
          available: model.available,
          reason: model.reason,
        });
      }
      modeSlot.context = Math.max(modeSlot.context, model.context);
      modeSlot.available = modeSlot.available || model.available;
    }

    const ordered = [...byKey.values()].map((slot) => {
      slot.modeList = ["fast", "thinking"].filter((modeName) => slot.modes[modeName]);
      slot.context = Math.max(0, ...Object.values(slot.modes).map((entry) => entry.context || 0));
      slot.available = Object.values(slot.modes).some((entry) => entry.available);
      slot.reason = slot.available ? "" : slot.reason;
      slot.downModes = Object.keys(slot.modes).filter((modeName) => !slot.modes[modeName].available);
      return slot;
    });

    ordered.sort((a, b) => {
      if (a.featured !== b.featured) return a.featured ? -1 : 1;
      const byProvider = a.provider.localeCompare(b.provider);
      return byProvider || a.name.localeCompare(b.name);
    });

    return { models, families: ordered };
  }

  const CATALOG = buildCatalog(CATALOGUE);

  function previewState() {
    if (!lastState) {
      lastState = {
        lanes: [{
          id: "capriole",
          label: "Capriole",
          port: 8792,
          up: false,
          accounts: null,
          failing: 0,
          models: CATALOGUE,
          note: "stopped",
          recent: [],
        }],
        models: CATALOG.models,
        families: CATALOG.families,
        network: (() => {
          const online = typeof navigator === "undefined" ? true : navigator.onLine;
          return { link: online, online, kind: online ? "online" : "offline", detail: online ? "online" : "offline", address: null };
        })(),
        preview: true,
      };
    }
    return lastState;
  }

  function previewHost() {
    const port = previewState().lanes[0].port;
    return {
      ok: true,
      app: "freeclaude",
      version: "preview",
      lane: "capriole",
      laneLabel: "Capriole",
      laneUp: false,
      models: 0,
      bridgePort: port,
      bridgeBase: `http://127.0.0.1:${port}/v1`,
      dashboard: `http://127.0.0.1:${port}/`,
      chatPort: 0,
      chatUrl: "Preview only \u2014 start the desktop app for the local chat server.",
      startOnLaunch: true,
      openChatOnLaunch: true,
      lastError: "",
      proxy: {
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
      },
      session: {},
      paths: {},
    };
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  /* --------------------------------------------------------------- helpers */

  function abortError() {
    return new DOMException("Aborted", "AbortError");
  }

  function json(status, payload) {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }

  function bodyOf(init) {
    try {
      return init && init.body ? JSON.parse(init.body) : {};
    } catch {
      return {};
    }
  }

  function isJson(response) {
    const type = response.headers.get("content-type") || "";
    return type.includes("application/json");
  }

  /* ------------------------------------------------------------ mock replies */

  const PREVIEW = "*Preview data \u2014 written locally in this window, not by Capriole.*";

  function replyFor(text) {
    const prompt = String(text || "").trim();
    const lower = prompt.toLowerCase();

    if (/^(hi|hello|hey|good morning|good evening|yo)\b/.test(lower)) {
      return [
        "Hello. This is **freeclaude**, running as a local preview.",
        "",
        "The shell is the real one: the same sidebar, thread and composer that attach to Capriole in the desktop app. Here the lane is stopped, so answers stay on this device.",
        "",
        "A few things worth opening:",
        "",
        "- **Control center** in the rail shows the Capriole lane, its endpoint and the live catalogue shape.",
        "- **Models** in the composer lists every family, fast or thinking.",
        "- The **day / night** switch sits at the bottom of the rail, or press `Ctrl+J`.",
        "",
        PREVIEW,
      ].join("\n");
    }

    if (/code|javascript|function|css|html|snippet|example/.test(lower)) {
      return [
        "Here is a small, complete example.",
        "",
        "```js",
        "async function loadState() {",
        "  const response = await fetch(\"/api/state\", { cache: \"no-store\" });",
        "  if (!response.ok) throw new Error(`HTTP ${response.status}`);",
        "  const state = await response.json();",
        "  return state.lanes.find((lane) => lane.id === \"capriole\") || null;",
        "}",
        "",
        "loadState().then((lane) => {",
        "  console.log(lane ? `Capriole on ${lane.port}` : \"No lane\");",
        "});",
        "```",
        "",
        "It keeps the shape the Python server already returns, so the same code works against the real lane.",
        "",
        PREVIEW,
      ].join("\n");
    }

    if (/capriole|bridge|rotation|rotate|proxy|guest|model|api|family|thinking/.test(lower)) {
      return [
        "**Capriole** is the only lane in this build.",
        "",
        "The desktop app runs it as a loopback bridge. The chat server reads its model list, sends a conversation to the OpenAI-compatible endpoint, and forwards the stream back to this window. The bridge owns the guest session and the exit rotation; the UI never touches proxy credentials.",
        "",
        "A few practical notes:",
        "",
        "1. Guest use is **five messages per IP per day**.",
        "2. Models arrive as families, then split into **fast** and **thinking**.",
        "3. The picker only shows what the lane actually reports.",
        "",
        "To see it live, start freeclaude desktop and open this window from the app. The preview badge disappears once `/api/state` answers.",
        "",
        PREVIEW,
      ].join("\n");
    }

    if (/what can|help|feature|freeclaude|app\b/.test(lower)) {
      return [
        "freeclaude joins the control center and the chat in one window.",
        "",
        "**Control center**",
        "",
        "- Home: lane state, endpoint, catalogue and recent turns.",
        "- Lanes: the Capriole bridge and its details.",
        "- Models: the live catalogue.",
        "- Connections: base URLs for other clients.",
        "- Settings: day / night, network notes and the unofficial notice.",
        "",
        "**Chat**",
        "",
        "- Conversations saved on this device.",
        "- Fast and thinking modes.",
        "- Streaming answers, tools and a stop button.",
        "",
        "Everything is one click apart.",
        "",
        PREVIEW,
      ].join("\n");
    }

    return [
      "I have the prompt.",
      "",
      "In the desktop app it would go to Capriole and come back as a streamed answer. In this window there is no lane attached, so the preview is answering from a fixed local script.",
      "",
      "Try one of these while you look around:",
      "",
      "- Ask about **Capriole** to see how the lane works.",
      "- Ask for **code** to see the Markdown renderer.",
      "- Open **Models** to browse the catalogue.",
      "- Press **Ctrl+J** or use the rail switch for day and night.",
      "",
      PREVIEW,
    ].join("\n");
  }

  function replyEvents(payload, signal) {
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const lastUser = [...messages].reverse().find((row) => row && row.role === "user");
    const family = CATALOG.families.find((row) => row.key === payload.family);
    const name = family ? family.name : "Fable 5.2";
    const modeName = payload.mode === "thinking" ? "thinking" : "fast";
    const context = family ? family.context : 1000000;
    const reply = replyFor(lastUser && lastUser.content);
    const tokens = reply.match(/\S+\s*/g) || [reply];
    const events = [
      { delay: 320, event: "meta", data: { lane: "capriole", laneLabel: "Capriole", name, mode: modeName, context } },
      { delay: 60, event: "notice", data: { message: "Preview data." } },
    ];

    let group = "";
    for (let index = 0; index < tokens.length; index += 1) {
      group += tokens[index];
      if (index % 3 === 2 || index === tokens.length - 1) {
        events.push({
          delay: 18,
          event: "message",
          data: { choices: [{ index: 0, delta: { content: group } }] },
        });
        group = "";
      }
    }

    events.push({
      delay: 140,
      event: "done",
      data: { retries: 0, preview: true },
    });

    return events;
  }

  function streamEvents(events, signal) {
    const encoder = new TextEncoder();
    let timer = 0;
    let index = 0;
    let closed = false;

    return new Response(new ReadableStream({
      start(controller) {
        const stop = () => {
          if (closed) return;
          closed = true;
          clearTimeout(timer);
          try { controller.error(abortError()); } catch { /* already closed */ }
        };

        const push = () => {
          if (closed) return;
          if (signal && signal.aborted) { stop(); return; }
          if (index >= events.length) {
            closed = true;
            try { controller.close(); } catch { /* already closed */ }
            return;
          }
          const item = events[index];
          index += 1;
          timer = setTimeout(() => {
            if (closed) return;
            try {
              if (item.event) controller.enqueue(encoder.encode(`event: ${item.event}\n`));
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(item.data)}\n\n`));
            } catch {
              closed = true;
              return;
            }
            push();
          }, item.delay);
        };

        if (signal) signal.addEventListener("abort", stop, { once: true });
        push();
      },
      cancel() {
        closed = true;
        clearTimeout(timer);
      },
    }), {
      status: 200,
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" },
    });
  }

  /* ----------------------------------------------------------------- routes */

  async function mockResponse(path, init) {
    const method = String((init && init.method) || "GET").toUpperCase();

    if (path === "/api/health") {
      return json(200, { ok: true, app: "freeclaude", preview: true });
    }

    if (path === "/api/state") {
      return json(200, clone(previewState()));
    }

    if (path === "/api/host") {
      return json(200, clone(previewHost()));
    }

    if (path === "/api/host/log") {
      return json(200, {
        ok: true,
        text: "Preview mode has no bridge log. Start freeclaude desktop to see real Capriole output here.",
        path: "",
      });
    }

    if (path.startsWith("/api/host/")) {
      return json(501, {
        error: {
          code: "preview",
          message: "Desktop settings are only available in the freeclaude app.",
        },
      });
    }

    if (path === "/api/ping") {
      return json(200, { ok: true, preview: true });
    }

    if (path === "/api/start-lane") {
      return json(501, {
        error: {
          code: "preview",
          message: "The Capriole bridge is only available in the desktop app.",
          hint: "Start freeclaude desktop, then open the control center.",
        },
      });
    }

    if (path === "/api/open-center") {
      return json(501, {
        error: {
          code: "preview",
          message: "The control center is a panel in this window; open it from the sidebar.",
        },
      });
    }

    if (path === "/api/approve") {
      return json(200, { ok: true, preview: true });
    }

    if (path === "/api/upload") {
      const body = bodyOf(init);
      const size = Math.round((String(body.data || "").length * 3) / 4);
      return json(200, {
        attachment: {
          id: `preview_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
          name: String(body.name || "file"),
          type: String(body.type || ""),
          size,
        },
        preview: true,
      });
    }

    if (path === "/api/extract") {
      return json(200, { items: [], preview: true });
    }

    if (path === "/api/chat" && method === "POST") {
      return streamEvents(replyEvents(bodyOf(init), init && init.signal), init && init.signal);
    }

    return json(404, { error: { code: "not_found", message: `Preview has no route for ${path}.` } });
  }

  /* ------------------------------------------------------------------ fetch */

  async function callReal(input, init) {
    if (!nativeFetch) throw new Error("fetch is not available");
    return nativeFetch(input, init);
  }

  async function route(input, init) {
    const raw = typeof input === "string" ? input : input && input.url;
    const url = String(raw || "");
    const path = url.split("?")[0];

    if (!path.startsWith("/api/")) return callReal(input, init);

    // The preview exists for opening this folder on its own (file://). In the
    // desktop app the server is the only source of truth: a failed or slow
    // call must surface as an error, never as made-up models or answers.
    if (mode === "preview") return mockResponse(path, init);
    return callReal(input, init);
  }

  if (nativeFetch) window.fetch = route;

  /* ----------------------------------------------------------- preview badge */

  function markPreview() {
    const meta = document.querySelector(".topbar-meta");
    if (!meta || meta.querySelector(".preview-badge")) return;
    const badge = document.createElement("span");
    badge.className = "meta-item preview-badge";
    badge.title = "The local bridge is not attached. Model names are real; lane status and answers are local preview data.";
    badge.textContent = "Preview data";
    meta.append(badge);
  }

  if (window.FREECLAUDE_PREVIEW) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", markPreview);
    else markPreview();
    window.addEventListener("DOMContentLoaded", markPreview);
  }
})();
