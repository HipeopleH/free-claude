"use strict";

/* Create - image, video and audio through the 1min.ai lane.

   The desktop host keeps the API key. This file only builds a request, asks
   the host to quote it against the live balance, submits it, and polls the
   task. Pricing comes from 1min.ai' own catalogue, so the same composer
   works for any model the account can see. */

(function () {
  const VIEW_KEY = "freeclaude.view.v1";
  const STATE_KEY = "freeclaude.create.state.v3";
  const HISTORY_KEY = "freeclaude.create.history.v3";
  const HISTORY_LIMIT = 60;

  const $ = (id) => document.getElementById(id);
  const esc = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));

  const MODES = ["image", "video", "audio"];
  const MODE_LABEL = { image: "image", video: "video", audio: "audio" };
  const ASPECTS = ["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"];
  const IMAGE_RESOLUTIONS = ["1K", "2K", "4K"];
  const VIDEO_RESOLUTIONS = ["480p", "720p", "1080p"];
  const PREFERRED = {
    image: ["nano-banana-3", "gpt-image-2-5", "seedream-5-5", "gpt-image-2"],
    video: ["happywan", "kling-3-0-turbo", "ltx-2-5", "grok-video"],
    audio: ["seed-tts-3.0", "fish-s2.1-pro", "eleven-tts-flash"],
  };
  const ENDPOINT_NEEDLE = {
    image: "/images/generations",
    video: "/video/generations",
    audio: "/audio/generations",
  };
  const PLACEHOLDER = {
    image: "A rain-soaked neon alley at night, reflections on wet asphalt, cinematic lighting, 35mm.",
    video: "A red paper boat drifting down a rain-soaked city street at dusk, neon reflections, gentle camera follow.",
    audio: "Read this aloud: the lane is online, the bridge is warm, and the proxy is holding.",
  };

  const createView = $("create-view");
  if (!createView) return;

  const mainBody = document.querySelector(".main-body");
  const composerWrap = document.querySelector(".composer-wrap");
  const chatTab = $("view-chat");
  const createTab = $("view-create");
  const slashTab = $("view-slash");
  const slashView = $("slash-view");
  const modelTop = $("model-top");
  const titleEl = $("title");
  const scrollEl = createView.querySelector(".create-scroll");

  const form = $("create-form");
  const modesEl = $("create-modes");
  const promptEl = $("create-prompt");
  const promptLabel = $("create-prompt-label");
  const promptCount = $("create-prompt-count");
  const modelEl = $("create-model");
  const modelNote = $("create-model-note");
  const optionsEl = $("create-options");
  const quoteEl = $("create-quote");
  const quoteCost = $("create-quote-cost");
  const quoteBasis = $("create-quote-basis");
  const quoteBalance = $("create-quote-balance");
  const quoteNote = $("create-quote-note");
  const blockEl = $("create-block");
  const blockTitle = $("create-block-title");
  const blockText = $("create-block-text");
  const blockActions = $("create-block-actions");
  const errorEl = $("create-error");
  const generateBtn = $("create-generate");
  const generateLabel = $("create-generate-label");
  const spinnerEl = $("create-spinner");
  const cancelBtn = $("create-cancel");
  const balanceEl = $("create-balance");
  const laneDot = $("create-lane-dot");
  const laneLabel = $("create-lane-label");
  const connectDot = $("create-connect-dot");
  const connectText = $("create-connect-text");
  const previewFrame = $("create-preview-frame");
  const metaEl = $("create-meta");
  const countEl = $("create-count");
  const emptyEl = $("create-empty");
  const listEl = $("create-list");
  const clearBtn = $("create-clear");
  const toastEl = $("create-toast");

  const S = {
    mode: "image",
    prompt: "",
    models: { image: "", video: "", audio: "" },
    aspect: "auto",
    resolution: "",
    count: 1,
    duration: 4,
    format: "mp3",
    voice: "",
  };

  let view = "chat";
  let history = [];
  let selectedId = "";
  let busy = false;
  let catalog = { image: [], video: [], audio: [] };
  let catalogAt = 0;
  let balance = null;
  let quote = null;
  let quoteSeq = 0;
  let quoteTimer = 0;
  let pollTimer = 0;
  let pollJob = "";
  let pollCount = 0;
  let toastTimer = 0;
  let lastOptions = "";

  /* ------------------------------------------------------------- persistence */

  function loadState() {
    try {
      const raw = JSON.parse(localStorage.getItem(STATE_KEY) || "{}");
      if (MODES.includes(raw.mode)) S.mode = raw.mode;
      if (typeof raw.prompt === "string") S.prompt = raw.prompt.slice(0, 2000);
      if (raw.models && typeof raw.models === "object") {
        for (const mode of MODES) {
          if (typeof raw.models[mode] === "string") S.models[mode] = raw.models[mode];
        }
      }
      if (ASPECTS.includes(raw.aspect)) S.aspect = raw.aspect;
      if (typeof raw.resolution === "string") S.resolution = raw.resolution;
      const count = Number(raw.count);
      if (Number.isFinite(count)) S.count = Math.min(4, Math.max(1, Math.round(count)));
      const duration = Number(raw.duration);
      if (Number.isFinite(duration)) S.duration = Math.min(45, Math.max(2, Math.round(duration)));
      if (typeof raw.format === "string") S.format = raw.format;
      if (typeof raw.voice === "string") S.voice = raw.voice.slice(0, 120);
    } catch {
      /* blocked */
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify(S));
    } catch {
      /* blocked */
    }
  }

  function loadHistory() {
    try {
      const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
      if (Array.isArray(raw)) history = raw.filter((row) => row && row.id);
    } catch {
      history = [];
    }
  }

  function saveHistory() {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, HISTORY_LIMIT)));
    } catch {
      /* blocked */
    }
  }

  /* ------------------------------------------------------------------ helpers */

  const num = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };

  const numOrNull = (value) => {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };

  function money(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "�";
    const rounded = Math.round(n);
    return `${rounded.toLocaleString("en-US")} credits`;
  }

  function clock(value) {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) return "";
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function stateWord(row) {
    const text = String(row?.state || "").toLowerCase();
    if (text === "completed" || text === "complete" || text === "succeeded" || text === "success" || text === "done") return "ready";
    if (text === "failed" || text === "error" || text === "cancelled" || text === "canceled") return "failed";
    if (!text || text === "pending" || text === "queued") return "queued";
    if (text === "processing" || text === "running" || text === "in_progress") return "working";
    return text;
  }

  function isWaiting(row) {
    const word = stateWord(row);
    return word === "queued" || word === "working";
  }

  function isReady(row) {
    return stateWord(row) === "ready";
  }

  function isFailed(row) {
    return stateWord(row) === "failed";
  }

  function jobUrls(row) {
    if (Array.isArray(row?.resultUrls) && row.resultUrls.length) return row.resultUrls;
    return [];
  }

  // Credits are only meaningful once the task settles; a queued job reports
  // null or a placeholder zero, and showing "$0.00" while it renders would
  // read like a free job.
  function jobCredits(row) {
    if (!row || isWaiting(row)) return null;
    const value = row?.credits ?? row?.credit;
    if (value === null || value === undefined) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function jobUrl(row) {
    if (row?.audioUrl) return row.audioUrl;
    const urls = jobUrls(row);
    return urls[0] || "";
  }

  function catalogFor(mode) {
    return (catalog[mode] || []).filter((row) => {
      const endpoint = String(row.endpoint || "");
      return !endpoint || endpoint.includes(ENDPOINT_NEEDLE[mode]);
    });
  }

  function modelRow() {
    const rows = catalogFor(S.mode);
    return rows.find((row) => row.id === S.models[S.mode]) || rows[0] || null;
  }

  function defaultModel(mode) {
    const rows = catalogFor(mode);
    for (const id of PREFERRED[mode] || []) {
      const hit = rows.find((row) => row.id === id);
      if (hit) return hit.id;
    }
    const priced = rows.find((row) => num(row.pricing?.from) !== null && num(row.pricing.from) > 0);
    return (priced || rows[0] || {}).id || "";
  }

  function ensureModel() {
    const rows = catalogFor(S.mode);
    if (!rows.length) return;
    if (!rows.some((row) => row.id === S.models[S.mode])) {
      S.models[S.mode] = defaultModel(S.mode);
    }
  }

  function resolutionChoices(row) {
    if (!row) return [];
    const tiers = Array.isArray(row.pricing?.tiers) ? row.pricing.tiers : [];
    const keys = tiers
      .map((tier) => String(tier.key || ""))
      .filter((key) => /^\d+(\.\d+)?k$/i.test(key) || /^\d+p$/i.test(key));
    if (keys.length) return keys;
    return S.mode === "video" ? VIDEO_RESOLUTIONS.slice() : S.mode === "image" ? IMAGE_RESOLUTIONS.slice() : [];
  }

  function unitText(pricing) {
    const unit = String(pricing?.unit || "");
    const from = num(pricing?.from);
    if (unit === "per_second" && from) return `from ${money(from)} / second`;
    if (unit === "per_image" && from) return `from ${money(from)} / image`;
    if (unit === "per_request" && from) return `from ${money(from)} / request`;
    if (unit === "per_1k_characters" && from) return `from ${money(from)} / 1K characters`;
    if (unit === "per_character" && from) return `from ${money(from)} / character`;
    if (unit === "per_minute" && from) return `from ${money(from)} / minute`;
    if (from) return `from ${money(from)}`;
    if (unit === "per_request" && from) return `from ${money(from)} / request`;
    return "pricing in 1min.ai credits";
  }

  function providerOf(row) {
    return String(row?.vendor || row?.owned_by || "1min.ai");
  }

  /* -------------------------------------------------------------------- view */

  function applyCreateTopbar() {
    if (titleEl) titleEl.textContent = "Create";
    const topLane = $("top-lane");
    const topModel = $("top-model");
    const topDot = $("top-dot");
    if (topLane) topLane.textContent = "Create";
    if (topModel) topModel.textContent = "Image · video · audio";
    if (topDot) topDot.className = "dot create";
  }

  function setView(target, options = {}) {
    const next = target === "create" ? "create" : target === "slash" ? "slash" : "chat";
    view = next;
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      /* blocked */
    }

    const isCreate = next === "create";
    const isSlash = next === "slash";
    const isChat = !isCreate && !isSlash;

    document.body.dataset.view = next;
    if (mainBody) mainBody.hidden = !isChat;
    if (composerWrap) composerWrap.hidden = !isChat;
    createView.hidden = !isCreate;
    if (scrollEl) scrollEl.inert = !isCreate;
    if (slashView) slashView.hidden = !isSlash;
    if (modelTop) modelTop.hidden = !isChat;

    if (chatTab) {
      chatTab.classList.toggle("is-on", isChat);
      chatTab.setAttribute("aria-selected", String(isChat));
    }
    if (createTab) {
      createTab.classList.toggle("is-on", isCreate);
      createTab.setAttribute("aria-selected", String(isCreate));
    }
    if (slashTab) {
      slashTab.classList.toggle("is-on", isSlash);
      slashTab.setAttribute("aria-selected", String(isSlash));
    }

    if (isCreate) {
      window.SlashView?.hide();
      applyCreateTopbar();
      renderAll();
      if (!catalogAt || Date.now() - catalogAt > 5 * 60 * 1000) loadCatalog();
      else {
        refreshBalance();
        loadHostJobs();
      }
      if (options.focus !== false) requestAnimationFrame(() => promptEl?.focus());
    } else if (isSlash) {
      if (titleEl) titleEl.textContent = "Accounts";
      const topLane = $("top-lane");
      const topModel = $("top-model");
      const topDot = $("top-dot");
      if (topLane) topLane.textContent = "slashmodel";
      if (topModel) topModel.textContent = "Accounts & keys";
      if (topDot) topDot.className = "dot ok";
      window.SlashView?.show();
    } else {
      window.SlashView?.hide();
      window.paintChip?.();
      window.updateTitle?.();
      if (options.focus !== false) requestAnimationFrame(() => $("input")?.focus());
    }
  }

  /* ------------------------------------------------------------------ catalogue */

  async function loadCatalog() {
    setConnect("warn", "Loading the 1min.ai catalogue…");
    try {
      const response = await fetch("/api/host/media/models", { cache: "no-store" });
      const data = await response.json().catch(() => null);
      const rows = Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
      if (!rows.length) throw new Error(data?.error || "The catalogue is empty.");
      catalog = { image: [], video: [], audio: [] };
      for (const row of rows) {
        const modality = String(row.modality || "").toLowerCase();
        if (!MODES.includes(modality)) continue;
        catalog[modality].push(row);
      }
      catalogAt = Date.now();
      ensureModel();
      if (data?.balance) balance = data.balance;
      lastOptions = "";
      renderModels();
      renderAll();
      setConnect(
        "ok",
        `${rows.length} media models across ${MODES.filter((mode) => catalogFor(mode).length).length} modes. Key stays in the desktop host.`
      );
      if (!balance) refreshBalance();
      else paintBalance();
      scheduleQuote(true);
    } catch (error) {
      catalogAt = 0;
      setConnect("bad", `The 1min.ai lane is not ready: ${error?.message || error}`);
      setError(`Could not load the 1min.ai catalogue. ${error?.message || error}`);
      renderModels();
      renderAll();
    }
  }

  async function refreshBalance() {
    try {
      const response = await fetch("/api/host/media/models", { cache: "no-store" });
      const data = await response.json().catch(() => null);
      if (data && typeof data === "object") {
        if (data.balance) balance = data.balance;
        paintBalance();
        scheduleQuote(true);
      }
    } catch {
      /* the quote still carries a balance when the lane is up */
    }
  }

  function paintBalance() {
    if (!balanceEl) return;
    const value = numOrNull(balance?.spendable ?? balance?.balance);
    if (value === null) {
      balanceEl.textContent = balance?.error ? "Balance unavailable" : "Balance unknown";
      balanceEl.className = "create-balance";
      return;
    }
    const stale = Boolean(balance?.stale);
    const keyCount = Number(balance?.count || 0);
    const largest = numOrNull(balance?.maxSpendable);
    const largestAccount = String(balance?.maxAccount || "");
    const combined =
      keyCount > 1
        ? ` · ${keyCount} keys combined${largest !== null ? ` (largest key ${money(largest)})` : ""}`
        : "";
    balanceEl.textContent = `${money(value)} spendable${combined}${stale ? " · stale" : ""}`;
    balanceEl.className = `create-balance${value < 500 ? " low" : ""}${stale ? " stale" : ""}`;
    balanceEl.title =
      (keyCount > 1
        ? `Combined spendable across ${keyCount} healthy keys. One job is charged to one key, so affordability uses the largest single key${largest !== null ? ` (${money(largest)}${largestAccount ? ` on ${largestAccount}` : ""})` : ""}; keys cannot pool credit for a single job.`
        : "") +
      (balance?.at ? `${keyCount > 1 ? " · " : ""}Read ${new Date(balance.at).toLocaleTimeString()}` : "");
  }

  /* ------------------------------------------------------------------ options */

  function seg(label, attr, values, current) {
    return (
      `<span class="create-label" style="margin-top:12px">${esc(label)}</span>` +
      `<div class="create-seg" role="radiogroup" aria-label="${esc(label)}">` +
      values
        .map((value) => {
          const id = String(value.id ?? value);
          const text = String(value.label ?? value);
          const on = String(current) === id;
          return `<button type="button" class="create-seg-btn${on ? " is-on" : ""}" data-${attr}="${esc(id)}" role="radio" aria-checked="${on}">${esc(text)}</button>`;
        })
        .join("") +
      `</div>`
    );
  }

  function renderOptions() {
    const row = modelRow();
    if (!optionsEl) return;
    if (!row) {
      optionsEl.innerHTML = "";
      lastOptions = "";
      return;
    }
    const resolutions = resolutionChoices(row);
    if (resolutions.length && !resolutions.includes(S.resolution)) S.resolution = resolutions[0];
    const signature = [
      S.mode,
      row.id,
      resolutions.join(","),
      S.aspect,
      S.resolution,
      S.count,
      S.duration,
      S.format,
    ].join("|");
    if (signature === lastOptions) return;
    lastOptions = signature;

    let html = "";
    if (S.mode === "image" || S.mode === "video") {
      html += seg("Aspect ratio", "aspect", ASPECTS, S.aspect);
    }
    if (resolutions.length) {
      html += seg("Resolution", "resolution", resolutions, S.resolution);
    }
    if (S.mode === "image") {
      html += seg("Images", "count", [1, 2, 3, 4], S.count);
    }
    if (S.mode === "video") {
      const top = Math.max(2, Math.min(45, Math.round(num(quote?.maxAffordable) || 8)));
      html +=
        `<div class="create-label" style="margin-top:12px"><span>Duration</span><span class="create-value" id="create-duration-value">${S.duration}s</span></div>` +
        `<input class="create-range" id="create-duration" type="range" min="2" max="45" step="1" value="${S.duration}" />` +
        seg("Presets", "duration", [2, 4, 6, 8, 10].filter((value) => value <= 45), S.duration) +
        `<p class="create-quote-note">Long clips are quoted per second and settle on the seconds 1min.ai reports${top < 8 ? `; ${top}s is the current affordable ceiling on this model.` : "."}</p>`;
    }
    if (S.mode === "audio") {
      html += seg("Format", "format", ["mp3", "wav"], S.format);
      html +=
        `<label class="create-field-inner" style="margin-top:12px"><span class="create-label">Voice id (optional)</span>` +
        `<input class="create-select" id="create-voice" type="text" maxlength="120" placeholder="e.g. multi_female_tuanzi_v3_uranus_bigtts" value="${esc(S.voice)}" /></label>` +
        `<p class="create-quote-note">Audio uses the prompt above as the text to speak or the sound to make.</p>`;
    }
    optionsEl.innerHTML = html;
    const duration = $("create-duration");
    if (duration) {
      duration.addEventListener("input", () => {
        S.duration = Math.max(2, Math.min(45, Math.round(Number(duration.value) || 4)));
        const label = $("create-duration-value");
        if (label) label.textContent = `${S.duration}s`;
        saveState();
        scheduleQuote();
      });
    }
    const voice = $("create-voice");
    if (voice) {
      voice.addEventListener("input", () => {
        S.voice = voice.value.slice(0, 120);
        saveState();
      });
    }
  }

  function renderModels() {
    const rows = catalogFor(S.mode);
    ensureModel();
    if (modelEl) {
      modelEl.innerHTML = rows
        .map(
          (row) =>
            `<option value="${esc(row.id)}"${row.id === S.models[S.mode] ? " selected" : ""}>${esc(row.id)} — ${esc(providerOf(row))}</option>`
        )
        .join("");
    }
    const row = modelRow();
    if (modelNote) {
      modelNote.textContent = row
        ? `${unitText(row.pricing)}${row.async === false ? " · sync" : ""}`
        : "No models for this mode";
    }
    const activeMode = MODES.includes(S.mode) ? S.mode : "image";
    if (laneLabel) laneLabel.textContent = `1min.ai · ${MODE_LABEL[activeMode]}`;
  }

  /* -------------------------------------------------------------------- quote */

  function paramsForRequest() {
    const row = modelRow();
    const out = {};
    if (!row) return out;
    if (S.mode === "image" || S.mode === "video") {
      out.aspect_ratio = S.aspect;
      if (S.resolution) out.resolution = S.resolution.toUpperCase();
    }
    if (S.mode === "image") out.count = S.count;
    if (S.mode === "video") out.duration = S.duration;
    if (S.mode === "audio") {
      out.format = S.format;
      if (S.voice) out.voice = S.voice;
    }
    return out;
  }

  function quoteBody(refresh) {
    const row = modelRow();
    return {
      model: row?.id || "",
      modality: S.mode,
      prompt: S.prompt,
      text: S.prompt,
      params: paramsForRequest(),
      refresh: Boolean(refresh),
    };
  }

  function scheduleQuote(immediate = false) {
    clearTimeout(quoteTimer);
    quoteTimer = setTimeout(() => updateQuote(false), immediate ? 0 : 260);
  }

  async function updateQuote(refresh) {
    const row = modelRow();
    if (!row) {
      quote = null;
      paintQuote();
      return;
    }
    const seq = ++quoteSeq;
    try {
      const response = await fetch("/api/host/media/quote", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(quoteBody(refresh)),
      });
      const data = await response.json().catch(() => null);
      if (seq !== quoteSeq) return;
      if (data?.quote) {
        quote = data.quote;
        if (data.balance) {
          balance = data.balance;
          paintBalance();
        }
        paintQuote();
      } else if (data && data.httpStatus !== 0) {
        quote = null;
        paintQuote();
        if (data.error?.message || data.message) setError(data.error?.message || data.message);
      }
    } catch (error) {
      if (seq !== quoteSeq) return;
      quote = null;
      paintQuote();
      setError(`Could not quote this job: ${error?.message || error}`);
    }
  }

  function paintQuote() {
    const row = modelRow();
    const known = Boolean(quote?.known) && num(quote?.amount) !== null;
    const amount = num(quote?.amount);
    const combined = numOrNull(quote?.combinedBalance ?? quote?.balance);
    const keySpendable = numOrNull(quote?.keyBalance ?? quote?.maxKeySpendable ?? quote?.combinedBalance ?? quote?.balance);
    const quoteCount = Number(quote?.balanceCount || 0);
    const keyAccount = String(quote?.maxKeyAccount || "");
    const affordable = quote?.affordable;
    const blocked = Boolean(row && quote && known && affordable === false);

    if (quoteEl) quoteEl.hidden = !row;
    if (quoteCost) quoteCost.textContent = known ? money(amount) : row ? "Set by 1min.ai" : "—";
    if (quoteBasis) {
      quoteBasis.textContent = known
        ? quote.basis || quote.unit || ""
        : row
          ? quote?.basis || "This model does not publish a unit price in the catalogue."
          : "—";
    }
    if (quoteBalance) {
      if (keySpendable !== null) {
        quoteBalance.textContent =
          quoteCount > 1 && combined !== null
            ? `${money(keySpendable)} largest key · ${money(combined)} combined (${quoteCount} keys)`
            : `${money(keySpendable)} spendable`;
      } else {
        quoteBalance.textContent = "Balance unknown";
      }
    }
    if (quoteNote) {
      const notes = [];
      if (quote?.balanceStale) notes.push("The balance is cached and may be a few seconds old.");
      if (quote?.low) notes.push("The largest single key is below 100 credits. A low-cost job is the safe choice.");
      if (known && affordable === true) {
        notes.push(
          quoteCount > 1
            ? "One job is charged to one key, and the largest single key covers this job; credit across keys cannot be pooled."
            : "The task settles on the credits 1min.ai reports; a failed task is not charged.",
        );
      }
      if (known && affordable === false) {
        notes.push(
          quoteCount > 1
            ? "1min.ai charges one job to one key, so the combined balance across keys cannot be pooled for this job."
            : "Reduce the settings or pick a cheaper model before generating.",
        );
      }
      if (row && !known) notes.push("The job's own credits are the final cost.");
      quoteNote.textContent = notes.join(" ");
    }

    if (blockEl) {
      blockEl.hidden = !blocked;
      if (blocked) {
        const maxLabel = quote.maxLabel || "below the minimum";
        if (blockTitle) {
          blockTitle.textContent = `${money(amount)} is more than ${
            keySpendable === null
              ? "the largest single key"
              : `the largest single key (${money(keySpendable)}${keyAccount ? ` on ${keyAccount}` : ""})`
          }.`;
        }
        if (blockText) {
          const poolNote =
            quoteCount > 1 && combined !== null
              ? ` 1min.ai charges one job to one key, so the ${money(combined)} combined across ${quoteCount} keys cannot be pooled.`
              : "";
          blockText.textContent = `This ${S.mode} job needs ${money(amount)}.${poolNote} The maximum affordable on ${row.id} for one key is ${maxLabel}.`;
        }
        if (blockActions) {
          const actions = [];
          if (S.mode === "video" && num(quote.maxAffordable) >= 2) {
            actions.push(`<button type="button" class="create-btn" data-block-action="fit">Use ${Math.floor(num(quote.maxAffordable))}s</button>`);
          }
          if (S.mode === "image" && num(quote.maxAffordable) >= 1) {
            actions.push(`<button type="button" class="create-btn" data-block-action="fit">Use ${Math.floor(num(quote.maxAffordable))} image${Math.floor(num(quote.maxAffordable)) === 1 ? "" : "s"}</button>`);
          }
          actions.push(`<button type="button" class="create-btn ghost" data-block-action="cheaper">Pick a cheaper model</button>`);
          blockActions.innerHTML = actions.join("");
        }
      }
    }

    if (generateBtn) {
      generateBtn.disabled = busy || !row || !S.prompt.trim() || blocked;
    }
    if (generateLabel) {
      generateLabel.textContent = blocked
        ? "Not enough credit"
        : busy
          ? "Working…"
          : `Generate ${S.mode}`;
    }
  }

  function applyCheaper() {
    const spendable = numOrNull(quote?.keyBalance ?? quote?.maxKeySpendable ?? quote?.balance);
    if (spendable === null) return;
    const rows = catalogFor(S.mode)
      .map((row) => ({ row, from: num(row.pricing?.from) }))
      .filter((entry) => entry.from !== null && entry.from > 0)
      .sort((a, b) => a.from - b.from);
    const hit = rows.find((entry) => entry.from <= spendable) || rows[0];
    if (!hit) return;
    S.models[S.mode] = hit.row.id;
    lastOptions = "";
    const resolutions = resolutionChoices(hit.row);
    if (resolutions.length) S.resolution = resolutions[0];
    renderModels();
    renderOptions();
    saveState();
    updateQuote(false);
    toast(`Switched to ${hit.row.id}`);
  }

  function applyAffordable() {
    if (!quote) return;
    const max = Math.floor(num(quote.maxAffordable) || 0);
    if (S.mode === "video" && max >= 2) {
      S.duration = Math.min(45, max);
      lastOptions = "";
      renderOptions();
      saveState();
      updateQuote(false);
      toast(`Duration set to ${S.duration}s`);
    } else if (S.mode === "image" && max >= 1) {
      S.count = Math.min(4, max);
      lastOptions = "";
      renderOptions();
      saveState();
      updateQuote(false);
      toast(`Images set to ${S.count}`);
    }
  }

  /* -------------------------------------------------------------------- submit */

  function setBusy(next) {
    busy = next;
    if (spinnerEl) spinnerEl.hidden = !next;
    if (cancelBtn) cancelBtn.hidden = !next || !pollJob;
    paintQuote();
  }

  function setError(message) {
    if (!errorEl) return;
    errorEl.hidden = !message;
    errorEl.textContent = message || "";
  }

  function setConnect(kind, message) {
    if (connectDot) connectDot.className = `dot ${kind}`;
    if (connectText) connectText.textContent = message;
  }

  function toast(message, kind = "ok") {
    if (!toastEl) return;
    toastEl.hidden = false;
    toastEl.textContent = message;
    toastEl.className = `create-toast ${kind}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, 3200);
  }

  function submitBody() {
    const row = modelRow();
    return {
      modality: S.mode,
      model: row?.id || "",
      prompt: S.prompt,
      text: S.prompt,
      count: S.mode === "image" ? S.count : undefined,
      params: paramsForRequest(),
    };
  }

  function mergeJob(job) {
    if (!job || !job.id) return null;
    const index = history.findIndex((row) => row.id === job.id);
    if (index >= 0) history[index] = { ...history[index], ...job };
    else history.unshift(job);
    history = history.slice(0, HISTORY_LIMIT);
    saveHistory();
    if (!selectedId) selectedId = job.id;
    return history.find((row) => row.id === job.id) || job;
  }

  async function generate() {
    if (busy) return;
    const row = modelRow();
    if (!row) {
      setError("Pick a model first.");
      return;
    }
    if (!S.prompt.trim()) {
      setError("Write a prompt first.");
      promptEl?.focus();
      return;
    }
    if (quote && quote.known && quote.affordable === false) {
      setError("This job costs more than the largest single key can cover. Reduce it, pick a cheaper model, or add another key (keys cannot pool credit for one job).");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const response = await fetch("/api/host/media/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(submitBody()),
      });
      const data = await response.json().catch(() => null);
      const job = data?.job;
      if (response.ok && data?.ok && job) {
        mergeJob(job);
        selectedId = job.id;
        renderHistory();
        renderPreview();
        setConnect("ok", "Job submitted. The lane polls 1min.ai until it finishes.");
        toast("Job submitted");
        startPoll(job.id);
      } else {
        const code = data?.code || data?.error?.code || "";
        const message = data?.error?.message || data?.message || `The lane answered HTTP ${response.status}.`;
        if (code === "insufficient_credits" || response.status === 402) {
          if (data?.quote) quote = data.quote;
          if (data?.balance !== null && data?.balance !== undefined) {
            const combined = numOrNull(data.combinedBalance ?? data.balance);
            const key = numOrNull(data.maxKeySpendable ?? data.keyBalance ?? data.quote?.keyBalance ?? balance?.maxSpendable);
            balance = {
              ...(balance && typeof balance === "object" ? balance : {}),
              ok: true,
              spendable: numOrNull(data.spendable ?? combined),
              balance: combined,
              combinedBalance: combined,
              maxSpendable: key,
              maxAccount: data.maxAccount || data.quote?.maxKeyAccount || balance?.maxAccount || "",
              count: Number(data.balanceCount ?? data.quote?.balanceCount ?? balance?.count ?? 0),
              currency: data.currency || data.quote?.currency || balance?.currency || "USD",
            };
            paintBalance();
          }
          paintQuote();
          setError(message);
          toast("Not enough credit", "warn");
        } else {
          setError(message);
          toast("The job did not start", "bad");
        }
      }
    } catch (error) {
      setError(`Could not reach the desktop host: ${error?.message || error}`);
      toast("The job did not start", "bad");
    } finally {
      setBusy(false);
      if (!pollJob) {
        refreshBalance();
        updateQuote(true);
      }
    }
  }

  function startPoll(id) {
    if (!id) return;
    pollJob = id;
    pollCount = 0;
    clearTimeout(pollTimer);
    if (cancelBtn) cancelBtn.hidden = false;
    renderHistory();
    const tick = async () => {
      pollCount += 1;
      let row = history.find((entry) => entry.id === id);
      try {
        const response = await fetch(`/api/host/media/job?id=${encodeURIComponent(id)}`, { cache: "no-store" });
        const data = await response.json().catch(() => null);
        if (data?.job) row = mergeJob(data.job);
      } catch {
        /* keep the last known state and try again */
      }
      if (selectedId === id) renderPreview();
      renderHistory();
      if (row && isWaiting(row) && pollCount < 400) {
        pollTimer = setTimeout(tick, 2600);
        return;
      }
      stopPoll();
      if (row && isReady(row)) toast("Generation finished", "ok");
      else if (row && isFailed(row)) toast(`${row.failMsg || "The task failed upstream"}${jobCredits(row) === 0 ? " Not charged." : ""}`, "warn");
      else if (row) toast("Stopped watching; the job is still saved.", "warn");
      refreshBalance();
      renderAll();
    };
    pollTimer = setTimeout(tick, 900);
  }

  function stopPoll() {
    clearTimeout(pollTimer);
    pollTimer = 0;
    if (!pollJob) return;
    const finished = history.find((row) => row.id === pollJob);
    if (finished && isWaiting(finished)) {
      finished.state = finished.state || "pending";
    }
    pollJob = "";
    if (cancelBtn) cancelBtn.hidden = true;
    renderHistory();
  }

  async function loadHostJobs() {
    try {
      const response = await fetch("/api/host/media/jobs", { cache: "no-store" });
      const data = await response.json().catch(() => null);
      const rows = Array.isArray(data?.jobs) ? data.jobs : [];
      for (const row of rows) mergeJob(row);
      renderHistory();
      renderPreview();
      const waiting = rows.find((row) => isWaiting(row));
      if (waiting && !pollJob) startPoll(waiting.id);
    } catch {
      /* history still works from local storage */
    }
  }

  /* -------------------------------------------------------------------- render */

  function renderModes() {
    if (!modesEl) return;
    for (const button of modesEl.querySelectorAll("[data-mode]")) {
      const on = button.dataset.mode === S.mode;
      button.classList.toggle("is-on", on);
      button.setAttribute("aria-selected", String(on));
    }
    if (promptEl) {
      promptEl.placeholder = PLACEHOLDER[S.mode] || "";
    }
    if (promptLabel) {
      promptLabel.innerHTML = `${S.mode === "audio" ? "Text or sound" : "Prompt"} <span class="create-req">*</span>`;
    }
  }

  function renderPrompt() {
    if (promptCount) promptCount.textContent = `${S.prompt.length} / 2,000`;
  }

  function renderPreview() {
    const row = history.find((entry) => entry.id === selectedId) || null;
    if (!previewFrame) return;
    if (!row) {
      previewFrame.innerHTML = `<div class="create-preview-empty"><span>Your preview appears here.</span></div>`;
      if (metaEl) metaEl.innerHTML = "";
      return;
    }
    const url = jobUrl(row);
    const word = stateWord(row);
    if (row.modality === "image" && url) {
      previewFrame.innerHTML = `<img src="${esc(url)}" alt="${esc(row.prompt || "Generated image")}" loading="lazy" />`;
    } else if (row.modality === "video" && url) {
      previewFrame.innerHTML = `<video src="${esc(url)}" controls playsinline preload="metadata"></video>`;
    } else if (row.modality === "audio" && url) {
      previewFrame.innerHTML =
        `<div class="create-audio-preview"><span class="create-audio-icon">${AUDIO_ICON}</span>` +
        `<audio src="${esc(url)}" controls preload="metadata"></audio></div>`;
    } else {
      const label =
        word === "failed"
          ? esc(row.failMsg || "The task failed upstream.")
          : word === "ready"
            ? "1min.ai finished without a file URL. Open the task to inspect it."
            : `${word === "working" ? "Rendering" : "Waiting for 1min.ai"}…`;
      previewFrame.innerHTML = `<div class="create-preview-empty"><span>${label}</span></div>`;
    }
    if (metaEl) {
      const credits = jobCredits(row);
      const refunded = word === "failed" && credits === 0;
      const parts = [
        `<span>${esc(row.model || "")}</span>`,
        `<span class="create-state ${word}">${esc(word)}${refunded ? " · refunded" : ""}</span>`,
        credits !== null && !refunded ? `<span>${money(credits)}</span>` : "",
        row.finishedAt || row.createdAt ? `<span>${esc(clock(row.finishedAt || row.createdAt))}</span>` : "",
        url ? `<a href="${esc(url)}" target="_blank" rel="noopener">Open file</a>` : "",
      ];
      metaEl.innerHTML = parts.filter(Boolean).join('<span class="sep">·</span>');
    }
  }

  function renderHistory() {
    if (!listEl) return;
    if (countEl) countEl.textContent = String(history.length);
    const has = history.length > 0;
    if (emptyEl) emptyEl.hidden = has;
    listEl.hidden = !has;
    if (!has) {
      listEl.innerHTML = "";
      return;
    }
    listEl.innerHTML = history
      .map((row) => {
        const word = stateWord(row);
        const url = jobUrl(row);
        const credits = jobCredits(row);
        const refunded = word === "failed" && credits === 0;
        const thumb =
          row.modality === "image" && url
            ? `<img src="${esc(url)}" alt="" loading="lazy" />`
            : row.modality === "video"
              ? IMAGE_ICON
              : AUDIO_ICON;
        return `
          <article class="create-history-item${row.id === selectedId ? " is-on" : ""}" data-job="${esc(row.id)}">
            <span class="create-history-thumb">${thumb}</span>
            <span class="create-history-main">
              <b>${esc(row.model || row.modality || "job")}</b>
              <small>${esc(word)}${refunded ? " · refunded" : ""} · ${esc(clock(row.createdAt))}${credits !== null && !refunded ? ` · ${money(credits)}` : ""}</small>
            </span>
            <span class="create-history-actions">
              ${url ? `<a class="create-btn tiny ghost" href="${esc(url)}" target="_blank" rel="noopener">Open</a>` : ""}
              <button type="button" class="create-btn tiny ghost" data-reuse="${esc(row.id)}">Reuse</button>
            </span>
          </article>`;
      })
      .join("");
  }

  function renderAll() {
    renderModes();
    renderModels();
    renderOptions();
    renderPrompt();
    paintQuote();
    paintBalance();
    renderHistory();
    renderPreview();
  }

  function resetComposer() {
    S.prompt = "";
    if (promptEl) promptEl.value = "";
    setError("");
    quote = null;
    paintQuote();
    scheduleQuote(true);
    saveState();
  }

  function reuse(row) {
    if (!row) return;
    if (MODES.includes(row.modality)) S.mode = row.modality;
    if (row.model) S.models[S.mode] = row.model;
    S.prompt = String(row.prompt || "").slice(0, 2000);
    const params = row.params || {};
    if (params.aspect_ratio) S.aspect = String(params.aspect_ratio);
    if (params.resolution) S.resolution = String(params.resolution);
    if (Number(params.duration) > 0) S.duration = Math.max(2, Math.min(45, Number(params.duration)));
    if (Number(params.n) > 0) S.count = Math.max(1, Math.min(4, Number(params.n)));
    if (params.format) S.format = String(params.format);
    if (params.voice) S.voice = String(params.voice);
    if (promptEl) promptEl.value = S.prompt;
    lastOptions = "";
    saveState();
    renderAll();
    scheduleQuote(true);
    toast("Settings restored");
  }

  /* -------------------------------------------------------------------- wire */

  const AUDIO_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10v4M8 7v10M12 9v6M16 5.5v13M20 10v4" /></svg>`;
  const IMAGE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><circle cx="9" cy="10" r="1.6" /><path d="M4 17l4.5-4 4 3.5 3-2.5L20 17.5" /></svg>`;

  function wire() {
    chatTab?.addEventListener("click", () => setView("chat"));
    createTab?.addEventListener("click", () => setView("create"));
    slashTab?.addEventListener("click", () => setView("slash"));

    modesEl?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-mode]");
      if (!button || !MODES.includes(button.dataset.mode)) return;
      S.mode = button.dataset.mode;
      ensureModel();
      lastOptions = "";
      setError("");
      saveState();
      renderAll();
      scheduleQuote(true);
    });

    promptEl?.addEventListener("input", () => {
      S.prompt = promptEl.value.slice(0, 2000);
      renderPrompt();
      saveState();
      scheduleQuote();
    });

    modelEl?.addEventListener("change", () => {
      S.models[S.mode] = modelEl.value;
      lastOptions = "";
      saveState();
      renderModels();
      renderOptions();
      scheduleQuote(true);
    });

    optionsEl?.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-aspect], button[data-resolution], button[data-count], button[data-duration], button[data-format]");
      if (!button) return;
      const data = button.dataset;
      if (data.aspect) S.aspect = data.aspect;
      if (data.resolution) S.resolution = data.resolution;
      if (data.count) S.count = Math.max(1, Math.min(4, Number(data.count)));
      if (data.duration) S.duration = Math.max(2, Math.min(45, Number(data.duration)));
      if (data.format) S.format = data.format;
      lastOptions = "";
      saveState();
      renderOptions();
      scheduleQuote();
    });

    blockActions?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-block-action]");
      if (!button) return;
      if (button.dataset.blockAction === "fit") applyAffordable();
      if (button.dataset.blockAction === "cheaper") applyCheaper();
    });

    form?.addEventListener("submit", (event) => {
      event.preventDefault();
      generate();
    });

    createView.addEventListener("click", (event) => {
      const action = event.target.closest("[data-create-action]");
      if (action) {
        const kind = action.dataset.createAction;
        if (kind === "reset") resetComposer();
        if (kind === "refresh") {
          loadCatalog();
          refreshBalance();
          loadHostJobs();
          toast("Refreshed");
        }
        if (kind === "cancel") {
          stopPoll();
          toast("Stopped watching this job", "warn");
        }
        return;
      }
      const reuseButton = event.target.closest("[data-reuse]");
      if (reuseButton) {
        event.stopPropagation();
        reuse(history.find((row) => row.id === reuseButton.dataset.reuse));
        return;
      }
      const item = event.target.closest("[data-job]");
      if (item) {
        selectedId = item.dataset.job;
        renderHistory();
        renderPreview();
      }
    });

    clearBtn?.addEventListener("click", () => {
      history = [];
      selectedId = "";
      saveHistory();
      renderHistory();
      renderPreview();
      toast("List cleared");
    });
  }

  /* -------------------------------------------------------------------- boot */

  const basePaintChip = window.paintChip;
  if (typeof basePaintChip === "function") {
    window.paintChip = function patchedPaintChip(...args) {
      const result = basePaintChip.apply(this, args);
      if (view === "create") applyCreateTopbar();
      return result;
    };
  }

  const baseUpdateTitle = window.updateTitle;
  if (typeof baseUpdateTitle === "function") {
    window.updateTitle = function patchedUpdateTitle(...args) {
      if (view === "create") {
        if (titleEl) titleEl.textContent = "Create";
        return undefined;
      }
      return baseUpdateTitle.apply(this, args);
    };
  }

  loadState();
  loadHistory();
  wire();
  renderModes();
  renderModels();
  renderAll();
  setBusy(false);
  if (createTab) createTab.title = "Create images, video and audio";
  setView("chat", { focus: false });
  loadCatalog();
})();
