/* freeclaude preview layer.
 *
 * The chat and the control center talk to the same loopback server in the
 * desktop app. When this folder is opened on its own straight from disk
 * (file://), this file answers the same /api calls with a clearly-labelled
 * local preview. Over HTTP the desktop host is the only source of truth.
 * It is a shape-compatible stand-in, not a second backend: the model names,
 * catalogue and balance are sample rows, every lane is reported stopped, and
 * every answer says it came from the preview.
 */
(function () {
  "use strict";

  const nativeFetch = window.fetch ? window.fetch.bind(window) : null;
  const isFile = location.protocol === "file:";
  let mode = isFile ? "preview" : "live";
  let lastState = null;

  window.FREECLAUDE_PREVIEW = isFile;

  /* ------------------------------------------------------------ catalogue */

  // Sample chat rows, one per family the real picker shows. The ids are the
  // shape the bridge receives; the preview cannot read the live catalogue, so
  // these are illustrative and the launcher labels them as a sample.
  const CATALOGUE = [
    ["openai/gpt-6.3-astra-thinking", "GPT-6.3 Astra Thinking", "OpenAI", "thinking", "main", 872000, "OpenAI's newest frontier reasoning for your hardest projects"],
    ["openai/gpt-6.3-astra", "GPT-6.3 Astra", "OpenAI", "fast", "main", 872000, "Lighter Astra reasoning for faster responses"],
    ["openai/gpt-6.2-sol-thinking", "GPT-6.2 Sol Thinking", "OpenAI", "thinking", "main", 872000, "Efficient, versatile OpenAI reasoning for everyday work"],
    ["openai/gpt-6.2-sol", "GPT-6.2 Sol", "OpenAI", "fast", "main", 872000, "Lighter Sol reasoning for faster responses"],
    ["anthropic/claude-fable-5-2-thinking", "Fable 5.2 Thinking", "Anthropic", "thinking", "main", 1000000, "Anthropic's reasoning for the most demanding technical work"],
    ["anthropic/claude-fable-5-2", "Fable 5.2", "Anthropic", "fast", "main", 1000000, "Lighter Fable reasoning for faster responses"],
    ["anthropic/claude-opus-5-5-thinking", "Opus 5.5 Thinking", "Anthropic", "thinking", "main", 1000000, "Opus reasoning for long-running agentic work with visible thinking summaries"],
    ["anthropic/claude-opus-5-5", "Opus 5.5", "Anthropic", "fast", "main", 1000000, "Efficient Opus lane for agentic coding and knowledge work"],
    ["google/gemini-4-carbon-thinking", "Gemini 4 Carbon Thinking", "Google", "thinking", "main", 1048576, "Google's strongest reasoning for the hardest coding and research"],
    ["google/gemini-4-neon-thinking", "Gemini 4 Neon Thinking", "Google", "thinking", "main", 1048576, "Google reasoning for complex coding and analysis"],
    ["google/gemini-3.8-flash", "Gemini 3.8 Flash", "Google", "fast", "main", 1048576, "Fast Gemini lane for quick chart-aware answers"],
    ["xai/grok-4.7", "Grok 4.7", "xAI", "thinking", "main", 500000, "xAI's frontier model for coding, agentic tasks, and knowledge work"],
    ["zai/glm-5.4", "GLM 5.4", "Z.ai", "thinking", "main", 1000000, "Z.ai's flagship for coding and deep reasoning"],
    ["zai/glm-5.3-flash", "GLM 5.3 Flash", "Z.ai", "fast", "main", 1000000, "Low-effort Z.ai reasoning for faster responses"],
    ["moonshot/kimi-k3.1-pro-thinking", "Kimi K3.1 Pro Thinking", "Moonshot", "thinking", "main", 1048576, "Kimi's most capable reasoning for coding, 3D creation, and finance"],
    ["moonshot/kimi-k3.1-pro", "Kimi K3.1 Pro", "Moonshot", "fast", "main", 1048576, "Lower-effort Kimi K3.1 Pro for faster responses"],
    ["qwen/qwen4-max-thinking", "Qwen4-Max Thinking", "Alibaba", "thinking", "main", 1000000, "Alibaba's flagship multimodal reasoning for coding and agent tasks"],
    ["qwen/qwen4-max", "Qwen4-Max", "Alibaba", "fast", "main", 1000000, "Lighter Qwen4-Max reasoning for faster responses"],
    ["meta/llama-5.2-omni", "Llama 5.2 Omni", "Meta", "fast", "main", 524288, "Open-weight row kept as an unavailable sample", false],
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
      : "Sample row: this saved key did not report the model.",
  }));

  /* --------------------------------------------------------- media sample */

  const PREVIEW_BALANCE = 25000;

  const MEDIA = [
    {
      id: "nano-banana-3",
      name: "Nano Banana 3",
      modality: "image",
      endpoint: "/v1/images/generations",
      vendor: "Google",
      feature: "IMAGE_GENERATOR",
      pricing: { currency: "credits", unit: "per_image", from: 1000, tiers: [{ key: "1K", price: 1000 }, { key: "2K", price: 2000 }, { key: "4K", price: 4000 }] },
    },
    {
      id: "gpt-image-2-5",
      name: "GPT Image 2.5",
      modality: "image",
      endpoint: "/v1/images/generations",
      vendor: "OpenAI",
      feature: "IMAGE_GENERATOR",
      pricing: { currency: "credits", unit: "per_image", from: 1800, tiers: [{ key: "1K", price: 1800 }, { key: "2K", price: 2600 }, { key: "4K", price: 4200 }] },
    },
    {
      id: "seedream-5-5",
      name: "Seedream 5.5",
      modality: "image",
      endpoint: "/v1/images/generations",
      vendor: "ByteDance",
      feature: "IMAGE_GENERATOR",
      pricing: { currency: "credits", unit: "per_image", from: 1200, tiers: [{ key: "1K", price: 1200 }, { key: "2K", price: 2400 }] },
    },
    {
      id: "happywan",
      name: "HappyWan",
      modality: "video",
      endpoint: "/v1/video/generations",
      vendor: "Alibaba",
      feature: "TEXT_TO_VIDEO",
      pricing: { currency: "credits", unit: "per_second", from: 300, tiers: [{ key: "480p", price: 300 }, { key: "720p", price: 600 }, { key: "1080p", price: 1100 }] },
    },
    {
      id: "kling-3-0-turbo",
      name: "Kling 3.0 Turbo",
      modality: "video",
      endpoint: "/v1/video/generations",
      vendor: "Kuaishou",
      feature: "TEXT_TO_VIDEO",
      pricing: { currency: "credits", unit: "per_second", from: 420 },
    },
    {
      id: "seed-tts-3.0",
      name: "Seed TTS 3.0",
      modality: "audio",
      endpoint: "/v1/audio/generations",
      vendor: "ByteDance",
      feature: "TEXT_TO_SPEECH",
      pricing: { currency: "credits", unit: "per_1k_characters", from: 60 },
    },
    {
      id: "fish-s2.1-pro",
      name: "Fish S2.1 Pro",
      modality: "audio",
      endpoint: "/v1/audio/generations",
      vendor: "Fish Audio",
      feature: "TEXT_TO_SPEECH",
      pricing: { currency: "credits", unit: "per_1k_characters", from: 80 },
    },
  ];

  const jobs = [];

  function round2(value) {
    return Math.round(Number(value) * 10000) / 10000;
  }

  function moneyText(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "";
    return `${Math.round(n).toLocaleString("en-US")} credits`;
  }

  function sampleQuote(model, params) {
    const pricing = model.pricing || {};
    const unit = String(pricing.unit || "");
    const hint = String(params.resolution || params.tier || "").toLowerCase();
    const tiers = Array.isArray(pricing.tiers) ? pricing.tiers : [];
    const tier = tiers.find((row) => String(row.key).toLowerCase() === hint) || tiers[0] || null;
    const price = tier && Number.isFinite(Number(tier.price))
      ? Number(tier.price)
      : Number.isFinite(Number(pricing.from)) ? Number(pricing.from) : null;
    const spendable = PREVIEW_BALANCE;
    const quote = {
      ok: true,
      model: model.id,
      modality: model.modality,
      known: price !== null,
      unit,
      currency: "credits",
      tier: tier ? String(tier.key) : "",
      tiers,
      unitPrice: price,
      amount: null,
      minimum: null,
      maxAffordable: null,
      maxLabel: "",
      basis: "",
      balance: spendable,
      combinedBalance: spendable,
      keyBalance: spendable,
      maxKeySpendable: spendable,
      maxKeyAccount: "preview@example.invalid",
      balanceCount: 1,
      balanceAt: new Date().toISOString(),
      balanceStale: false,
      affordable: null,
      shortfall: 0,
      low: spendable < 500,
    };
    if (price === null) return quote;

    if (unit === "per_image") {
      const count = Math.max(1, Math.round(Number(params.count) || 1));
      quote.amount = round2(price * count);
      quote.minimum = round2(price);
      quote.maxLabel = `${Math.max(0, Math.floor(spendable / price))} images`;
      quote.basis = `${moneyText(price)} per image x ${count}`;
    } else if (unit === "per_second") {
      const seconds = Math.max(2, Math.round(Number(params.duration) || 4));
      quote.amount = round2(price * seconds);
      quote.minimum = round2(price * 2);
      const max = Math.floor(spendable / price);
      quote.maxAffordable = max >= 2 ? max : null;
      quote.maxLabel = max >= 2 ? `${max}s` : "below the 2s minimum";
      quote.basis = `${moneyText(price)} per second x ${seconds}s`;
    } else if (unit === "per_1k_characters") {
      const text = String(params.text || params.prompt || "");
      const blocks = Math.max(1, Math.ceil(text.length / 1000));
      quote.amount = round2(price * blocks);
      quote.minimum = round2(price);
      quote.maxLabel = `${Math.max(1, Math.floor(spendable / price))} x 1K characters`;
      quote.basis = `${moneyText(price)} per 1K characters x ${blocks}`;
    } else {
      quote.known = false;
      return quote;
    }
    quote.affordable = spendable + 1e-9 >= quote.amount;
    quote.shortfall = quote.affordable ? 0 : round2(quote.amount - spendable);
    return quote;
  }

  function placeholderImage() {
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">` +
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0" stop-color="#1a1614"/><stop offset="1" stop-color="#3b2a22"/>` +
      `</linearGradient></defs>` +
      `<rect width="1024" height="1024" fill="url(#g)"/>` +
      `<circle cx="512" cy="460" r="150" fill="none" stroke="#d97757" stroke-width="6" opacity="0.8"/>` +
      `<text x="512" y="640" fill="#f0b49c" font-family="Segoe UI, sans-serif" font-size="40" text-anchor="middle">Preview render</text>` +
      `<text x="512" y="690" fill="#a99f98" font-family="Segoe UI, sans-serif" font-size="24" text-anchor="middle">The desktop app renders the real file</text>` +
      `</svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }

  function previewJob(id) {
    return jobs.find((row) => row.id === id) || null;
  }

  function finishJob(job) {
    if (job.modality === "image") {
      job.state = "completed";
      job.resultUrls = [placeholderImage()];
      job.credits = job.quoted || 1000;
    } else {
      job.state = "failed";
      job.failMsg = "Preview data cannot render this file. The desktop app sends it to the real lane.";
      job.credits = 0;
    }
    job.finishedAt = new Date().toISOString();
  }

  function createSampleJob(body) {
    const model = MEDIA.find((row) => row.id === body.model) || null;
    if (!model) return null;
    const prompt = String(body.prompt || body.text || "");
    const params = body.params && typeof body.params === "object" ? body.params : {};
    const quote = sampleQuote(model, { ...params, text: prompt, prompt });
    if (quote.affordable === false) return { quote, job: null };
    const job = {
      id: `preview_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      modality: model.modality,
      model: model.id,
      prompt,
      params,
      state: "processing",
      createdAt: new Date().toISOString(),
      finishedAt: null,
      quoted: quote.amount,
      credits: null,
      resultUrls: [],
      failMsg: "",
      preview: true,
    };
    jobs.unshift(job);
    if (jobs.length > 40) jobs.length = 40;
    setTimeout(() => finishJob(job), 2200);
    return { quote, job };
  }

  /* ------------------------------------------------------------- families */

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
        lane: "viktor",
        id: entry.id,
        name,
        provider: entry.vendor || entry.owned_by || "Sample",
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

  /* --------------------------------------------------------- preview state */

  function previewState() {
    if (!lastState) {
      lastState = {
        lanes: [
          {
            id: "viktor",
            label: "Viktor",
            port: 8801,
            up: false,
            state: "down",
            accounts: 0,
            healthy: 0,
            failing: 0,
            lowFunds: 0,
            funded: 0,
            models: CATALOGUE,
            note: "Preview data: the Viktor lane is not attached.",
            recent: [],
          },
        ],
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

  const PREVIEW_BALANCE_INFO = () => ({
    ok: true,
    currency: "credits",
    unit: "credits",
    balance: PREVIEW_BALANCE,
    total: PREVIEW_BALANCE,
    frozen: 0,
    spendable: PREVIEW_BALANCE,
    combinedBalance: PREVIEW_BALANCE,
    maxSpendable: PREVIEW_BALANCE,
    maxAccount: "preview@example.invalid",
    at: new Date().toISOString(),
    stale: false,
    error: "",
    count: 1,
    healthyCount: 1,
    keys: 1,
    accounts: [
      {
        email: "preview@example.invalid",
        account: "preview@example.invalid",
        ok: true,
        ready: true,
        credit: PREVIEW_BALANCE,
        spendable: PREVIEW_BALANCE,
        balance: PREVIEW_BALANCE,
        total: PREVIEW_BALANCE,
        currency: "credits",
        at: new Date().toISOString(),
        stale: false,
        error: "",
      },
    ],
    preview: true,
  });

  function previewHost() {
    return {
      ok: true,
      app: "freeclaude",
      version: "preview",
      lane: "viktor",
      laneLabel: "Viktor",
      laneUp: false,
      models: CATALOGUE.length,
      bridgePort: 8801,
      bridgeBase: "http://127.0.0.1:8801/v1",
      dashboard: "http://127.0.0.1:8801/",
      chatPort: 0,
      chatUrl: "Preview only \u2014 start the desktop app for the local chat server.",
      startOnLaunch: true,
      openChatOnLaunch: true,
      lastError: "",
      firstRun: {
        needsSetup: false,
        dismissed: false,
        hasAccount: false,
        started: false,
        steps: [
          { id: "route", label: "Proxy tab is optional: Direct + your own VPN recommended", done: true },
          { id: "mailfarm", label: "Set up MailFarm + VoidCaptcha", done: false },
          { id: "account", label: "Create a 1min.ai account", done: false },
          { id: "viktor", label: "Create a Viktor account (always direct)", done: false },
          { id: "start", label: "Start chatting", done: false },
        ]
      },
      lanes: previewState().lanes,
      brightdata: {
        user: "preview-zone",
        host: "brd.superproxy.io:9222",
        country: "",
        rotate: true,
        useForOnemin: false,
        routeMode: "direct",
        hasPassword: true,
        configured: true,
        endpoint: "wss://preview-zone:***@brd.superproxy.io:9222",
        lastTest: null,
        defaults: { user: "preview-zone", host: "brd.superproxy.io:9222" },
      },
      onemin: {
        mode: "local",
        routeMode: "direct",
        sourceLabel: "Direct (this PC)",
        routeCount: 1,
        routeNote: "Local Chromium directly from this PC",
        running: false,
        status: "idle",
        note: "Preview data. Start the desktop app for live runs.",
        lastError: "",
        activeProxy: "",
        accounts: [],
        accountCount: 0,
        log: "Preview mode has no 1min.ai log.",
        folder: "",
        node: true,
        stateDir: "",
        currentEmail: "",
        hasDynv6: true,
        hasForwardEmail: true,
        mailProvision: true,
        apiKeyCount: 0,
        lane: {
          id: "onemin",
          label: "1min.ai",
          port: 8800,
          up: false,
          state: "down",
          note: "Preview data: the 1min.ai lane is not attached.",
          lastError: "",
          healthy: 0,
          keys: 0,
          accounts: [],
        },
        bridgeLog: "Preview mode has no 1min.ai bridge log.",
      },
      setup: {
        status: "idle",
        running: false,
        ready: false,
        current: "",
        note: "Preview data. Start the desktop app for live setup.",
        lastError: "",
        lastRun: "",
        finishedAt: "",
        doneCount: 0,
        warnCount: 0,
        stepCount: 5,
        blocked: false,
        blockedAt: "",
        blockers: [],
        steps: [
          { id: "route", label: "Check the proxy route", hint: "Optional; Direct + your own VPN is recommended and Viktor never uses a proxy.", status: "pending", detail: "Preview only." },
          { id: "mailfarm", label: "Set up MailFarm (VoidCaptcha)", hint: "Pauses until a VoidCaptcha key is saved; then creates dynv6 key + live domain.", status: "pending", detail: "Preview only." },
          { id: "onemin", label: "Create a 1min.ai account", hint: "Mints a MailFarm address and creates a 1min.ai account.", status: "pending", detail: "Preview only." },
          { id: "viktor", label: "Create a Viktor account", hint: "Creates a Viktor login for chat (always direct).", status: "pending", detail: "Preview only." },
          { id: "check", label: "Check saved accounts + start services", hint: "Checks accounts and starts the services.", status: "pending", detail: "Preview only." },
        ],
        log: "Preview mode has no setup log.",
      },
      proxy: {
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
      },
      crawlbase: {
        ok: true,
        routeMode: "direct",
        status: "idle",
        running: false,
        note: "Preview data. Start the desktop app to fetch a live Crawlbase token.",
        lastError: "",
        label: "Crawlbase token",
        hasToken: false,
        tokenTail: "",
        lastVerifiedAt: "",
        cooldownSeconds: 0,
        attempts: 0,
        progress: [],
      },
      oneminAuto: {
        ok: true,
        enabled: true,
        used: 0,
        day: "",
        status: "idle",
        note: "Preview data: pick a model in the Create tab in the desktop app to compare its cost with saved 1min.ai credits.",
        lastError: "",
        creating: false,
        laneRunning: false,
        cooldownSeconds: 0,
        estimate: null,
        balance: null,
        startup: {
          done: true,
          status: "preview",
          note: "Preview mode does not check 1min.ai accounts.",
          at: "",
        },
      },
      bootstrap: {
        running: false,
        startedAt: "",
        finishedAt: "",
        note: "Preview data: startup checks run in the desktop app.",
        crawlbase: { status: "idle", running: false, note: "Preview data.", hasToken: false, tokenTail: "", routeMode: "direct", cooldownSeconds: 0, lastError: "" },
        onemin: { done: true, status: "preview", note: "Preview mode does not check 1min.ai accounts.", at: "" },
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

  const PREVIEW = "*Preview data \u2014 written locally in this window, not by the desktop host.*";

  function replyFor(text) {
    const prompt = String(text || "").trim();
    const lower = prompt.toLowerCase();

    if (/^(hi|hello|hey|good morning|good evening|yo)\b/.test(lower)) {
      return [
        "Hello. This is **freeclaude**, running as a local preview.",
        "",
        "The shell is the real one: the same sidebar, thread and composer that attach to the desktop lanes. Here no lane is attached, so answers stay on this device.",
        "",
        "A few things worth opening:",
        "",
        "- **Control center** shows Setup, Proxy, 1min.ai, Viktor, MailFarm and Bright Data.",
        "- **Models** in the composer lists every sample family, fast or thinking.",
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
        "async function loadHost() {",
        "  const response = await fetch(\"/api/host\", { cache: \"no-store\" });",
        "  if (!response.ok) throw new Error(`HTTP ${response.status}`);",
        "  const data = await response.json();",
        "  return { lane: data.lane, models: data.models };",
        "}",
        "",
        "loadHost().then(({ lane, models }) => {",
        "  console.log(`${lane}: ${models} models`);",
        "});",
        "```",
        "",
        "It keeps the shape the desktop host already returns, so the same code works against the real lane.",
        "",
        PREVIEW,
      ].join("\n");
    }

    if (/bright\s*data|viktor|mailfarm|lane|bridge|rotation|rotate|proxy|model|family|thinking|1min/.test(lower)) {
      return [
        "**One chat lane, two automation tabs.**",
        "",
        "Viktor carries chat. 1min.ai is Create-only: the 1min.ai page mints a fresh address from the bundled MailFarm (inboxes.com inbox behind a live *.dynv6.net domain), then drives a local Chromium through the optional Proxy tab route (or Bright Data when its 1min.ai switch is on).",
        "",
        "A few practical notes:",
        "",
        "1. The model picker only shows what the running lane actually reports.",
        "2. Viktor signs up with MailFarm + native Edge running off-screen and ALWAYS connects directly, never through a proxy, and serves every chat model in the picker.",
        "3. 1min.ai uses the Proxy tab route with a local Chromium unless the Bright Data switch is on. Direct + your own VPN is the recommended route; no proxy account is required.",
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
        "- Setup: one guided 5-step run: check the optional proxy route (Direct recommended), set up MailFarm (pauses for a VoidCaptcha key, then creates its own dynv6 account/key and a live domain), create a 1min.ai account, create a Viktor account (always direct), check accounts + start services.",
        "- Proxy: optional route for chat requests and the 1min.ai browser (Direct, Proxy list, Crawlbase, Custom); Viktor never uses it. Direct + your own VPN is recommended and a failing Crawlbase/Custom route falls back to Direct automatically.",
        "- Viktor: signup (hidden native Edge, always direct), auto-create on low funds, lane state and accounts.",
        "- MailFarm: bundled local API; VoidCaptcha key, its own dynv6 account/API key and live *.dynv6.net domains.",
        "- 1min.ai: fresh MailFarm address, signup through the Proxy tab route (or Bright Data when switched on). 1min.ai API/media calls are always direct.",
        "- Bright Data: 1min.ai-only switch, CDP endpoint, zone credentials and route test.",
        "- Models: the live catalogue, grouped by family.",
        "- Settings: control room, appearance, host options and logs.",
        "- Help: generate a status report and quick fixes.",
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
      "In the desktop app it would go to a lane and come back as a streamed answer. In this window there is no lane attached, so the preview is answering from a fixed local script.",
      "",
      "Try one of these while you look around:",
      "",
      "- Ask about **Viktor**, **MailFarm** or **Bright Data** to see how the tabs work.",
      "- Ask for **code** to see the Markdown renderer.",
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
      { delay: 320, event: "meta", data: { lane: "viktor", laneLabel: "Viktor", name, mode: modeName, context } },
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

  const PREVIEW_ERROR = (message) => json(501, {
    error: { code: "preview", message },
  });

  async function mockResponse(path, init, url) {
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
        text: "Preview mode has no bridge log. Start freeclaude desktop to see real lane output here.",
        path: "",
      });
    }

    if (path === "/api/host/brightdata") {
      return json(200, { ok: true, brightdata: clone(previewHost().brightdata) });
    }
    if (path === "/api/host/crawlbase") {
      return json(200, { ok: true, crawlbase: clone(previewHost().crawlbase), message: previewHost().crawlbase.note });
    }
    if (path === "/api/host/bootstrap") {
      if (method === "POST") return json(200, { ok: true, bootstrap: clone(previewHost().bootstrap), message: "Preview only." });
      return json(200, { ok: true, bootstrap: clone(previewHost().bootstrap) });
    }
    if (path === "/api/host/onemin/auto" && method === "POST") {
      const body = bodyOf(init);
      const auto = clone(previewHost().oneminAuto);
      if (body.enabled !== undefined) auto.enabled = Boolean(body.enabled);
      return json(200, { ok: true, auto, message: "Preview only." });
    }
    if (path === "/api/host/onemin/auto/retry" && method === "POST") {
      return json(200, { ok: true, auto: clone(previewHost().oneminAuto), message: "Preview only." });
    }
    if ((path === "/api/host/crawlbase/get" || path === "/api/host/crawlbase/cancel") && method === "POST") {
      return json(200, { ok: true, crawlbase: clone(previewHost().crawlbase), message: "Preview only." });
    }
    if (path === "/api/pick" && method === "POST") {
      return json(200, { ok: true, pick: null, preview: true });
    }
    if (path === "/api/host/status-report") {
      return json(200, {
        ok: true,
        version: "preview",
        generatedAt: new Date().toISOString(),
        bytes: 120,
        text: "freeclaude status report\n========================\nVersion: preview\nMode: preview data\nNo secrets are included in preview mode.\n",
      });
    }
    if (path === "/api/host/setup/start" || path === "/api/host/setup/stop") {
      return PREVIEW_ERROR("Setup needs the desktop app. This preview cannot create accounts.");
    }
    if (path === "/api/host/setup" && method === "POST") {
      return json(200, { ok: true, setup: clone(previewHost().setup), message: "Preview only." });
    }
    if (path === "/api/host/onemin") {
      return json(200, { ok: true, onemin: clone(previewHost().onemin) });
    }
    if (path === "/api/host/setup") {
      return json(200, { ok: true, setup: clone(previewHost().setup) });
    }
    if (path === "/api/host/onemin/accounts" && method === "POST") {
      return json(200, { ok: true, onemin: clone(previewHost().onemin), message: "Preview only." });
    }
    if (path === "/api/host/brightdata/toggle" && method === "POST") {
      const body = bodyOf(init);
      const brightdata = clone(previewHost().brightdata);
      brightdata.useForOnemin = Boolean(body.useForOnemin);
      return json(200, { ok: true, brightdata, message: "Preview only." });
    }

    if (path === "/api/host/media/models") {
      return json(200, { ok: true, models: clone(MEDIA), count: MEDIA.length, balance: PREVIEW_BALANCE_INFO(), preview: true });
    }

    if (path === "/api/host/media/quote" && method === "POST") {
      const body = bodyOf(init);
      const model = MEDIA.find((row) => row.id === body.model);
      if (!model) return json(404, { ok: false, error: { message: "Unknown sample model." } });
      const quote = sampleQuote(model, { ...(body.params || {}), text: body.text || body.prompt, prompt: body.prompt });
      return json(200, { ok: true, quote, balance: PREVIEW_BALANCE_INFO(), preview: true });
    }

    if (path === "/api/host/media/create" && method === "POST") {
      const body = bodyOf(init);
      const result = createSampleJob(body);
      if (!result) return json(404, { ok: false, error: { message: "Unknown sample model." } });
      if (!result.job) {
        return json(402, {
          ok: false,
          code: "insufficient_credits",
          error: { code: "insufficient_credits", message: "This job costs more than the sample balance." },
          quote: result.quote,
          balance: PREVIEW_BALANCE,
          combinedBalance: PREVIEW_BALANCE,
          spendable: PREVIEW_BALANCE,
          keyBalance: result.quote.keyBalance,
          maxKeySpendable: result.quote.keyBalance,
          maxKeyAccount: result.quote.maxKeyAccount,
          balanceCount: 1,
          currency: "credits",
        });
      }
      return json(200, { ok: true, job: clone(result.job), quote: result.quote, balance: PREVIEW_BALANCE_INFO(), preview: true });
    }

    if (path === "/api/host/media/jobs") {
      return json(200, { ok: true, jobs: clone(jobs), balance: PREVIEW_BALANCE_INFO(), preview: true });
    }

    if (path === "/api/host/media/job") {
      const query = new URLSearchParams(String(url.split("?")[1] || ""));
      const job = previewJob(query.get("id") || query.get("job") || "");
      if (!job) return json(404, { ok: false, error: { message: "No such sample job." } });
      return json(200, { ok: true, job: clone(job), balance: PREVIEW_BALANCE_INFO(), preview: true });
    }

    if (path === "/api/host/media/asset") {
      return json(404, { ok: false, error: { message: "Preview jobs carry inline sample images." } });
    }
    if (path === "/api/host/first-run" && method === "POST") {
      const body = bodyOf(init);
      const host = previewHost();
      host.firstRun.dismissed = Boolean(body.dismissed);
      return json(200, { ok: true, firstRun: host.firstRun, preview: true });
    }

    if (path === "/api/host/repair" && method === "POST") {
      return PREVIEW_ERROR("Repair changes saved accounts, so it only runs in the freeclaude app.");
    }

    if (path.startsWith("/api/host/")) {
      return PREVIEW_ERROR("Desktop settings are only available in the freeclaude app.");
    }

    if (path === "/api/ping") {
      return json(200, { ok: true, preview: true });
    }

    if (path === "/api/start-lane") {
      return json(501, {
        error: {
          code: "preview",
          message: "The lanes are only available in the desktop app.",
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
    if (mode === "preview") return mockResponse(path, init, url);
    return callReal(input, init);
  }

  if (nativeFetch) window.fetch = route;

  /* ----------------------------------------------------------- preview badge */

  function markPreview() {
    const meta = document.querySelector(".topbar-meta");
    if (!meta || meta.querySelector(".preview-badge")) return;
    const badge = document.createElement("span");
    badge.className = "meta-item preview-badge";
    badge.title = "The local lanes are not attached. Model names, balance and catalogue rows are sample data; answers are local.";
    badge.textContent = "Preview data";
    meta.append(badge);
  }

  if (window.FREECLAUDE_PREVIEW) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", markPreview);
    else markPreview();
    window.addEventListener("DOMContentLoaded", markPreview);
  }
})();
