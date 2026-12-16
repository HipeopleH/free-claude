"use strict";

/* Create - image generation through the Capriole bridge.

   The browser talks to the bridge on its loopback port. The bridge keeps the
   guest session and talks to Capriole, which renders the image; this file only
   composes a request, polls the job and shows the file. Voice and video are
   visible but marked coming soon until a backend exists. */

(function () {
  const VIEW_KEY = "freeclaude.view.v1";
  const STATE_KEY = "freeclaude.create.state.v2";
  const HISTORY_KEY = "freeclaude.create.history.v2";

  const $ = (id) => document.getElementById(id);

  const esc = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));

  const uid = () => `cr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

  const ASPECTS = ["auto", "1:1", "21:9", "16:9", "3:2", "4:3", "9:16", "2:3", "3:4"];
  const MODES = ["image", "voice", "video"];

  /* The tab is back to a placeholder while the image provider is replaced.
     Nothing below this line is allowed to reach a lane or a provider: the
     composer stays readable, and the generate button explains itself. */
  const COMING_SOON = true;

  const IMAGE_PLACEHOLDER =
    "A rain-soaked neon alley at night, reflections on wet asphalt, cinematic lighting, 35mm.";
  const VOICE_PLACEHOLDER =
    "Read this aloud: the lane is online, the bridge is warm, and the proxy is holding.";

  const STYLE_FALLBACK = [
    ["happy", "Happy"],
    ["excited", "Excited"],
    ["joyful", "Joyful"],
    ["hopeful", "Hopeful"],
    ["relieved", "Relieved"],
    ["surprised", "Surprised"],
    ["sad", "Sad"],
    ["regretful", "Regretful"],
    ["angry", "Angry"],
    ["determined", "Determined"],
    ["confused", "Confused"],
    ["fearful", "Fearful"],
    ["embarrassed", "Embarrassed"],
    ["disgusted", "Disgusted"],
    ["jealous", "Jealous"],
    ["whispering", "Whisper"],
    ["softvoice", "Soft"],
    ["shouting", "Shout"],
  ].map(([id, label]) => ({ id, label }));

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
  const imageOptions = $("create-image-options");
  const voiceOptions = $("create-voice-options");
  const ratioEl = $("create-ratio");
  const modelEl = $("create-model");
  const modelNote = $("create-model-note");
  const resolutionEl = $("create-resolution");
  const countSelectEl = $("create-image-count");
  const soonEl = $("create-soon");
  const soonTitle = $("create-soon-title");
  const soonText = $("create-soon-text");
  const engineEl = $("create-engine");
  const languageEl = $("create-language");
  const voiceEl = $("create-voice");
  const emotionEl = $("create-emotion");
  const emotionNote = $("create-emotion-note");
  const speedEl = $("create-speed");
  const speedValue = $("create-speed-value");
  const pitchEl = $("create-pitch");
  const pitchValue = $("create-pitch-value");
  const adLengthEl = $("create-adlength");
  const wordsEl = $("create-words");
  const errorEl = $("create-error");
  const generateBtn = $("create-generate");
  const generateLabel = $("create-generate-label");
  const spinnerEl = $("create-spinner");
  const cancelBtn = $("create-cancel");
  const connectDot = $("create-connect-dot");
  const connectText = $("create-connect-text");
  const previewFrame = $("create-preview-frame");
  const metaEl = $("create-meta");
  const countEl = $("create-count");
  const emptyEl = $("create-empty");
  const listEl = $("create-list");
  const clearBtn = $("create-clear");
  const toastEl = $("create-toast");

  const PLAY = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 5.5v13l11-6.5z" /></svg>`;
  const IMAGE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><circle cx="9" cy="10" r="1.6" /><path d="M4 17l4.5-4 4 3.5 3-2.5L20 17.5" /></svg>`;
  const AUDIO_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10v4M8 7v10M12 9v6M16 5.5v13M20 10v4" /></svg>`;

  const S = {
    mode: "image",
    prompt: "",
    aspect: "1:1",
    resolution: "1K",
    count: 1,
    model: "gemini-nano-banana-3",
    engine: "tts-dragon-omni",
    voice: "en-US-Ava:DragonHDOmniLatestNeural",
    language: "en-US",
    emotion: "",
    speed: 1,
    pitch: 1,
    adLength: "6",
  };

  let view = "chat";
  let history = [];
  let selectedId = null;
  let busy = false;
  let controller = null;
  let toastTimer = 0;
  let portPromise = null;

  let imageModels = [];
  let imageAspects = ASPECTS.slice();
  let imageResolutions = ["1K", "2K", "4K"];
  let maxBatch = 4;
  let voiceData = null;
  let voiceError = "";

  /* ------------------------------------------------------------- persistence */

  function loadState() {
    try {
      const raw = JSON.parse(localStorage.getItem(STATE_KEY) || "{}");
      if (MODES.includes(raw.mode)) S.mode = raw.mode;
      if (typeof raw.prompt === "string") S.prompt = raw.prompt.slice(0, 2000);
      if (ASPECTS.includes(raw.aspect)) S.aspect = raw.aspect;
      if (typeof raw.model === "string" && raw.model) S.model = raw.model;
      if (typeof raw.resolution === "string" && raw.resolution) S.resolution = raw.resolution;
      const count = Number(raw.count);
      if (Number.isFinite(count)) S.count = Math.min(4, Math.max(1, Math.round(count)));
      if (typeof raw.engine === "string" && raw.engine) S.engine = raw.engine;
      if (typeof raw.voice === "string" && raw.voice) S.voice = raw.voice;
      if (typeof raw.language === "string" && raw.language) S.language = raw.language;
      if (typeof raw.emotion === "string") S.emotion = raw.emotion;
      if (typeof raw.adLength === "string") S.adLength = raw.adLength;
      const speed = Number(raw.speed);
      if (Number.isFinite(speed)) S.speed = Math.min(2, Math.max(0.5, speed));
      const pitch = Number(raw.pitch);
      if (Number.isFinite(pitch)) S.pitch = Math.min(2, Math.max(0.5, pitch));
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
      const rows = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
      if (Array.isArray(rows)) {
        history = rows
          .filter(
            (row) =>
              row &&
              row.id &&
              MODES.includes(row.kind) &&
              (row.status === "ready" ? Boolean(row.url) : true)
          )
          .slice(0, 40)
          .map((row) => {
            if (row.status === "ready" || row.status === "failed") return row;
            return {
              ...row,
              status: "failed",
              progress: 0,
              message: "Interrupted when the page reloaded.",
            };
          });
      }
    } catch {
      history = [];
    }
    selectedId = history[0]?.id || null;
  }

  function saveHistory() {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, 40)));
    } catch {
      /* blocked */
    }
  }

  /* ------------------------------------------------------------------ bridge */

  function bridgePort() {
    if (window.FREECLAUDE_CAPRIOLE_PORT) return Promise.resolve(Number(window.FREECLAUDE_CAPRIOLE_PORT));
    if (portPromise) return portPromise;
    portPromise = fetch("/api/state", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((state) => {
        const lane = (state?.lanes || []).find((row) => row.id === "capriole");
        const port = Number(lane?.port) || 8792;
        return port;
      })
      .catch(() => 8792);
    return portPromise;
  }

  function bridgeBase(port) {
    return `http://127.0.0.1:${port}`;
  }

  function absolute(port, url) {
    if (!url) return "";
    if (/^https?:\/\//i.test(url)) return url;
    return `${bridgeBase(port)}${url.startsWith("/") ? "" : "/"}${url}`;
  }

  /* -------------------------------------------------------------------- view */

  function applyCreateTopbar() {
    if (titleEl) titleEl.textContent = "Create";
    const topLane = $("top-lane");
    const topModel = $("top-model");
    const topDot = $("top-dot");
    if (topLane) topLane.textContent = "Create";
    if (topModel) topModel.textContent = COMING_SOON ? "Images · coming soon" : "Images";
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
    const createScroll = createView.querySelector(".create-scroll");
    if (createScroll) createScroll.inert = !isCreate;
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
      refreshConnection();
      loadOptions();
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

  /* ------------------------------------------------------------------ options */

  function normalizeStyle(row) {
    if (typeof row === "string") {
      const id = row.toLowerCase().replace(/[^a-z]+/g, "");
      return { id, label: row.charAt(0).toUpperCase() + row.slice(1) };
    }
    if (!row || typeof row !== "object") return null;
    const label = String(row.label || row.name || row.title || row.id || row.value || "").trim();
    if (!label) return null;
    const id = String(row.id || row.value || label).toLowerCase().replace(/[^a-z]+/g, "");
    return { id, label };
  }

  function fillSelect(el, rows, value) {
    if (!el) return;
    el.innerHTML = "";
    for (const row of rows) {
      const option = document.createElement("option");
      option.value = String(row.value);
      option.textContent = row.label;
      el.append(option);
    }
    if (value !== undefined && rows.some((row) => String(row.value) === String(value))) {
      el.value = String(value);
    }
  }

  function engineRows() {
    const rows = (voiceData?.engines || []).map((row) => ({
      value: String(row.id || row.engine || ""),
      label: String(row.name || row.label || row.id || "Engine"),
      tag: String(row.description || row.provider || ""),
    }));
    return rows.filter((row) => row.value);
  }

  function voicesForEngine(engine) {
    const all = voiceData?.voices || [];
    const rows = engine ? all.filter((row) => row.engine === engine) : all;
    return rows.length ? rows : all;
  }

  function languageRows(engine) {
    const voices = voicesForEngine(engine);
    const seen = new Map();
    for (const voice of voices) {
      const code = String(voice.languageCode || voice.language || "");
      if (!code || seen.has(code)) continue;
      seen.set(code, {
        value: code,
        label: String(voice.language || code),
      });
    }
    const rows = [...seen.values()];
    rows.sort((a, b) => (a.label === "English" ? -1 : b.label === "English" ? 1 : a.label.localeCompare(b.label)));
    return rows;
  }

  function voicesFor(engine, language) {
    let rows = voicesForEngine(engine).filter(
      (voice) => !language || voice.languageCode === language
    );
    if (!rows.length) rows = voicesForEngine(engine);
    rows = rows.slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return rows;
  }

  function fillVoiceSelects() {
    const engines = engineRows();
    if (!engines.length) {
      fillSelect(engineEl, [{ value: S.engine, label: "Loading voices…" }]);
      fillSelect(languageEl, [{ value: S.language, label: "Loading…" }]);
      fillSelect(voiceEl, [{ value: S.voice, label: voiceError || "Loading voices…" }]);
      return;
    }
    if (!engines.some((row) => row.value === S.engine)) S.engine = engines[0].value;
    fillSelect(engineEl, engines, S.engine);

    const languages = languageRows(S.engine);
    if (!languages.length) languages.push({ value: S.language, label: S.language });
    if (!languages.some((row) => row.value === S.language)) {
      const preferred = languages.find((row) => row.value === "en-US") || languages[0];
      S.language = preferred.value;
    }
    fillSelect(languageEl, languages, S.language);

    const voices = voicesFor(S.engine, S.language);
    const rows = voices.map((voice) => {
      const bits = [
        voice.language || voice.languageCode || "",
        voice.accent || "",
        voice.gender || "",
        voice.tone || "",
      ].filter(Boolean);
      return {
        value: String(voice.id),
        label: `${voice.name || voice.id}${bits.length ? ` — ${bits.join(" · ")}` : ""}`,
      };
    });
    if (!rows.length) rows.push({ value: S.voice, label: voiceError || "No voice for this engine" });
    if (!rows.some((row) => row.value === S.voice)) S.voice = rows[0].value;
    fillSelect(voiceEl, rows, S.voice);
  }

  function currentVoice() {
    return (voiceData?.voices || []).find((row) => row.id === S.voice) || null;
  }

  function styleRows() {
    const raw = Array.isArray(voiceData?.styles) ? voiceData.styles : [];
    const rows = raw.map(normalizeStyle).filter(Boolean);
    return rows.length ? rows : STYLE_FALLBACK;
  }

  function renderEmotions() {
    if (!emotionEl) return;
    const voice = currentVoice();
    const expressive = Boolean(voice?.supportsStyles);
    const rows = styleRows();
    const pick = S.emotion;
    emotionEl.innerHTML =
      `<button type="button" class="create-emotion${!pick ? " is-on" : ""}" data-emotion="" role="radio" aria-checked="${!pick}"><span>Natural</span></button>` +
      rows
        .map(
          (row) =>
            `<button type="button" class="create-emotion${pick === row.id ? " is-on" : ""}" data-emotion="${esc(row.id)}" role="radio" aria-checked="${pick === row.id}"><span>${esc(row.label)}</span></button>`
        )
        .join("");
    emotionEl.dataset.disabled = expressive ? "false" : "true";
    emotionEl.querySelectorAll("[data-emotion]").forEach((button) => {
      button.disabled = !expressive;
    });
    if (emotionNote) {
      emotionNote.textContent = expressive
        ? `${rows.length} emotions for this voice`
        : "Expressive voices only";
    }
    if (!expressive && S.emotion) S.emotion = "";
  }

  function renderAdLengths() {
    if (!adLengthEl) return;
    const raw = Array.isArray(voiceData?.adLengths) ? voiceData.adLengths : [];
    const rows = raw
      .map((row) => {
        if (typeof row === "number" || typeof row === "string") {
          const value = String(row);
          return { value, label: /^\d+$/.test(value) ? `${value}s` : value };
        }
        if (!row || typeof row !== "object") return null;
        const value = String(row.value ?? row.seconds ?? row.id ?? "").trim();
        if (!value) return null;
        return { value, label: String(row.label || row.name || (/^\d+$/.test(value) ? `${value}s` : value)) };
      })
      .filter(Boolean);
    const fallback = ["6", "15", "30", "60"].map((value) => ({ value, label: `${value}s` }));
    const list = rows.length ? rows : fallback;
    if (!list.some((row) => row.value === String(S.adLength))) S.adLength = list[0].value;
    adLengthEl.innerHTML = list
      .map(
        (row) =>
          `<button type="button" class="create-seg-btn${row.value === String(S.adLength) ? " is-on" : ""}" data-adlength="${esc(row.value)}" role="radio" aria-checked="${row.value === String(S.adLength)}">${esc(row.label)}</button>`
      )
      .join("");
    if (wordsEl) {
      const seconds = Number(S.adLength) || 6;
      wordsEl.textContent = `About ${Math.round(seconds * 2.6)} words for ${seconds} seconds`;
    }
  }

  function renderVoiceSettings() {
    fillVoiceSelects();
    renderEmotions();
    renderAdLengths();
    if (speedEl) speedEl.value = String(S.speed);
    if (speedValue) speedValue.textContent = `${Number(S.speed).toFixed(2).replace(/0$/, "")}×`;
    if (pitchEl) pitchEl.value = String(S.pitch);
    if (pitchValue) pitchValue.textContent = `${Number(S.pitch).toFixed(2).replace(/0$/, "")}×`;
  }

  function renderModels() {
    if (!modelEl) return;
    const rows = imageModels.length
      ? imageModels.map((row) => ({
          value: String(row.id),
          label: `${row.name || row.id}${row.provider ? ` · ${row.provider}` : ""}`,
        }))
      : [{ value: S.model, label: "Nano Banana 3 · google" }];
    if (!rows.some((row) => row.value === S.model)) S.model = rows[0].value;
    fillSelect(modelEl, rows, S.model);
    if (modelNote) {
      const row = imageModels.find((item) => item.id === S.model);
      const sizes = row?.resolutions?.length ? ` · ${row.resolutions.join(" / ")}` : "";
      modelNote.textContent = `${row?.name || "Nano Banana 3"}${sizes}`;
    }
  }

  async function loadOptions() {
    if (COMING_SOON) {
      renderModels();
      renderAspects();
      renderResolutions();
      renderCount();
      return;
    }
    if (!imageModels.length) {
      try {
        const port = await bridgePort();
        const base = bridgeBase(port);
        fetch(`${base}/create/models`, { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (!Array.isArray(data?.models) || !data.models.length) return;
            imageModels = data.models.map((row) => ({
              id: String(row.id),
              name: String(row.name || row.id),
              provider: String(row.family || ""),
              tag: String(row.family || ""),
              resolutions: Array.isArray(row.resolutions) ? row.resolutions.map(String) : [],
            }));
            if (!imageModels.some((row) => row.id === S.model)) S.model = imageModels[0].id;
            if (Array.isArray(data.aspects) && data.aspects.length) imageAspects = data.aspects.map(String);
            if (Array.isArray(data.resolutions) && data.resolutions.length) imageResolutions = data.resolutions.map(String);
            if (Number(data.maxBatch) > 0) maxBatch = Number(data.maxBatch);
            if (!imageResolutions.includes(S.resolution)) S.resolution = imageResolutions[0];
            S.count = Math.min(maxBatch, Math.max(1, Number(S.count) || 1));
            renderModels();
            renderAspects();
            renderResolutions();
            renderCount();
            saveState();
          })
          .catch(() => {});
      } catch {
        /* the connection line already explains the lane is down */
      }
    }
    renderModels();
    renderAspects();
    renderResolutions();
    renderCount();
  }

  /* ------------------------------------------------------------------ render */

  function renderModes() {
    modesEl?.querySelectorAll("[data-mode]").forEach((button) => {
      const on = button.dataset.mode === S.mode;
      button.classList.toggle("is-on", on);
      button.setAttribute("aria-selected", String(on));
    });
    const image = S.mode === "image";
    createView.dataset.createMode = S.mode;
    if (imageOptions) imageOptions.hidden = !image;
    if (voiceOptions) voiceOptions.hidden = true;
    if (soonEl) soonEl.hidden = COMING_SOON ? false : image;
    if (COMING_SOON || !image) {
      const title = image
        ? "Image generation is coming soon"
        : S.mode === "video"
          ? "Video is coming soon"
          : "Voice is coming soon";
      if (soonTitle) soonTitle.textContent = title;
      if (soonText) {
        soonText.textContent = image
          ? "We are replacing the image provider. This tab will come back when the next one is wired in."
          : S.mode === "video"
            ? "No video backend is wired in yet."
            : "No voice backend is wired in yet.";
      }
    }
    if (generateBtn) generateBtn.disabled = COMING_SOON || !image || busy;
    if (promptLabel) {
      promptLabel.innerHTML =
        S.mode === "voice"
          ? 'Script <span class="create-req">*</span>'
          : 'Prompt <span class="create-req">*</span>';
    }
    if (promptEl) {
      promptEl.placeholder = S.mode === "voice" ? VOICE_PLACEHOLDER : IMAGE_PLACEHOLDER;
    }
    if (generateLabel && !busy) {
      generateLabel.textContent = COMING_SOON ? "Coming soon" : image ? "Generate image" : "Coming soon";
    }
  }

  function renderPrompt() {
    if (promptEl && promptEl.value !== S.prompt) promptEl.value = S.prompt;
    if (promptCount) promptCount.textContent = `${S.prompt.length} / 2,000`;
  }

  function ratioBox(aspect) {
    if (aspect === "auto") return "aspect-ratio:1 / 1";
    const [w, h] = String(aspect).split(":").map(Number);
    return `aspect-ratio:${w || 1} / ${h || 1}`;
  }

  function renderAspects() {
    if (!ratioEl) return;
    const list = imageAspects.length ? imageAspects : ASPECTS;
    if (!list.includes(S.aspect)) S.aspect = list.includes("1:1") ? "1:1" : list[0];
    ratioEl.innerHTML = list
      .map((aspect) => {
        const on = aspect === S.aspect;
        return `<button type="button" class="create-ratio${on ? " is-on" : ""}" data-aspect="${esc(aspect)}" role="radio" aria-checked="${on}"><span class="create-ratio-box" style="${ratioBox(aspect)}"></span><span>${esc(aspect === "auto" ? "Auto" : aspect)}</span></button>`;
      })
      .join("");
  }

  function renderResolutions() {
    if (!resolutionEl) return;
    const list = imageResolutions.length ? imageResolutions : ["1K", "2K", "4K"];
    const model = imageModels.find((row) => row.id === S.model);
    const allowed = model?.resolutions?.length ? model.resolutions : list;
    if (!allowed.includes(S.resolution)) S.resolution = allowed[0];
    resolutionEl.innerHTML = list
      .map((res) => {
        const on = res === S.resolution;
        const enabled = allowed.includes(res);
        return `<button type="button" class="create-seg-btn${on ? " is-on" : ""}" data-resolution="${esc(res)}" role="radio" aria-checked="${on}"${enabled ? "" : " disabled"}>${esc(res)}</button>`;
      })
      .join("");
  }

  function renderCount() {
    if (!countSelectEl) return;
    const max = Math.min(Number(maxBatch) || 4, 4);
    if (Number(S.count) > max) S.count = max;
    const rows = [];
    for (let i = 1; i <= max; i += 1) rows.push({ value: String(i), label: i === 1 ? "1 image" : `${i} images` });
    fillSelect(countSelectEl, rows, String(S.count));
  }

  function selectedRow() {
    return history.find((row) => row.id === selectedId) || history[0] || null;
  }

  function voiceLabel(row) {
    if (!row) return "Voice";
    const name = row.voiceName || (voiceData?.voices || []).find((v) => v.id === row.voice)?.name || "Voice";
    return row.engine ? `${name} · ${engineName(row.engine)}` : name;
  }

  function engineName(id) {
    const row = (voiceData?.engines || []).find((item) => item.id === id);
    return String(row?.name || id || "Voice");
  }

  function renderPreview() {
    if (!previewFrame) return;
    const row = selectedRow();
    if (row) {
      previewFrame.style.aspectRatio = row.kind === "image" ? (row.aspect || "1:1").replace(":", " / ") : "16 / 9";
      if (row.url && row.status === "ready") {
        previewFrame.innerHTML =
          row.kind === "image"
            ? `<img class="create-preview-img" src="${esc(row.url)}" alt="${esc(row.prompt)}">`
            : `<div class="create-preview-audio"><span class="create-play">${AUDIO_ICON}</span><audio controls autoplay src="${esc(row.url)}"></audio><p>${esc(row.prompt)}</p></div>`;
      } else {
        const pct = Math.max(0, Math.min(100, Number(row.progress) || 0));
        const elapsed = Number(row.elapsed) > 0 ? ` · ${row.elapsed}s` : "";
        previewFrame.innerHTML = `
          <div class="create-preview-empty">
            <span class="create-play is-busy">${PLAY}</span>
            <b>${row.status === "failed" ? "Failed" : row.kind === "image" ? "Painting…" : "Recording…"}</b>
            <span>${esc(row.message || "Waiting…")}${elapsed}</span>
            <span class="create-progress"><i style="width:${pct}%"></i></span>
          </div>`;
      }
    } else {
      previewFrame.style.aspectRatio = S.mode === "image" ? S.aspect.replace(":", " / ") : "16 / 9";
      previewFrame.innerHTML = `
        <div class="create-preview-empty">
          <span class="create-play">${S.mode === "image" ? IMAGE_ICON : AUDIO_ICON}</span>
          <b>${S.mode === "image" ? "No image yet" : "No voiceover yet"}</b>
          <span>${S.mode === "image" ? "Write a prompt and press Generate." : "Write a script and press Generate."}</span>
        </div>`;
    }

    if (metaEl) {
      const mode = row ? row.kind : S.mode;
      const chips = [
        `<span class="create-chip accent">${mode === "image" ? "Image" : "Voiceover"}</span>`,
        `<span class="create-chip">${row?.status === "ready" ? (mode === "image" ? "JPEG" : "MP3") : "Not rendered"}</span>`,
      ];
      if (mode === "image") {
        chips.push(`<span class="create-chip">${esc(row?.aspect || S.aspect)}</span>`);
        const model = imageModels.find((item) => item.id === (row?.model || S.model));
        chips.push(`<span class="create-chip">${esc(model?.name || row?.model || S.model)}</span>`);
      } else {
        chips.push(`<span class="create-chip">${esc(voiceLabel(row || { voice: S.voice, engine: S.engine }))}</span>`);
        const style = styleRows().find((item) => item.id === (row?.emotion || S.emotion));
        if (style) chips.push(`<span class="create-chip">${esc(style.label)}</span>`);
        chips.push(`<span class="create-chip">${esc(row?.language || S.language)}</span>`);
      }
      metaEl.innerHTML = chips.join("");
    }
  }

  function renderHistory() {
    if (!listEl || !emptyEl || !countEl) return;
    countEl.textContent = String(history.length);
    emptyEl.hidden = history.length > 0;
    listEl.hidden = history.length === 0;
    if (!history.length) {
      listEl.innerHTML = "";
      return;
    }
    listEl.innerHTML = history
      .map((row) => {
        const thumb =
          row.kind === "image" && row.url
            ? `<img src="${esc(row.url)}" alt="">`
            : row.kind === "image"
              ? IMAGE_ICON
              : AUDIO_ICON;
        const running = row.status !== "ready" && row.status !== "failed";
        const status = row.status === "ready" ? "Ready" : row.status === "failed" ? "Failed" : "Working";
        const actions = [
          row.status === "ready" ? `<button type="button" data-item-action="view">View</button>` : "",
          running ? `<button type="button" data-item-action="cancel" disabled>Working</button>` : "",
          `<button type="button" data-item-action="reuse">Reuse</button>`,
          `<button type="button" data-item-action="delete">Delete</button>`,
        ]
          .filter(Boolean)
          .join("");
        const note =
          row.status === "failed" && row.message
            ? `<small class="create-item-note">${esc(row.message)}</small>`
            : "";
        const detail =
          row.kind === "image"
            ? `${esc(row.aspect || "1:1")} · ${esc(imageModels.find((item) => item.id === row.model)?.name || row.model || "Image")}`
            : `${esc(row.voiceName || voiceLabel(row))} · ${esc(row.language || "")}`;
        return `
          <article class="create-item${row.id === selectedId ? " is-on" : ""}" data-id="${esc(row.id)}">
            <div class="create-item-thumb">${thumb}</div>
            <div class="create-item-body">
              <div class="create-item-top">
                <span class="create-item-mode">${row.kind === "image" ? "Image" : "Voiceover"}</span>
                <span class="create-status ${esc(row.status)}">${status}</span>
              </div>
              <p class="create-item-prompt">${esc(row.prompt)}</p>
              ${note}
              <div class="create-item-chips">
                <span>${detail}</span>
                <span>${new Date(row.at).toLocaleString()}</span>
              </div>
            </div>
            <div class="create-item-actions">${actions}</div>
          </article>`;
      })
      .join("");
  }

  function renderAll() {
    renderModes();
    renderPrompt();
    renderAspects();
    renderModels();
    renderVoiceSettings();
    renderPreview();
    renderHistory();
  }

  /* --------------------------------------------------------------- status UI */

  function showError(message) {
    if (!errorEl) return;
    errorEl.textContent = String(message || "");
    errorEl.hidden = !message;
  }

  function clearError() {
    showError("");
  }

  function toast(message, kind = "ok") {
    if (!toastEl) return;
    toastEl.textContent = String(message || "");
    toastEl.dataset.kind = kind;
    toastEl.classList.toggle("bad", kind === "bad");
    toastEl.classList.toggle("warn", kind === "warn");
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, 4200);
  }

  function setBusy(next) {
    busy = next;
    if (generateBtn) {
      generateBtn.disabled = COMING_SOON || next || S.mode !== "image";
      generateBtn.setAttribute("aria-busy", String(next));
    }
    if (spinnerEl) spinnerEl.hidden = !next;
    if (cancelBtn) cancelBtn.hidden = !next;
    if (generateLabel) {
      generateLabel.textContent = COMING_SOON
        ? "Coming soon"
        : next
          ? S.mode === "voice"
            ? "Recording…"
            : "Painting…"
          : S.mode === "voice"
            ? "Generate voiceover"
            : "Generate image";
    }
  }

  async function refreshConnection() {
    if (COMING_SOON) {
      if (connectDot) connectDot.className = "dot bad";
      if (connectText) connectText.textContent = "Not connected — image generation is coming soon.";
      return false;
    }
    try {
      const port = await bridgePort();
      const r = await fetch(`${bridgeBase(port)}/health`, { cache: "no-store" });
      const data = r.ok ? await r.json() : null;
      const live = Boolean(data?.ok);
      if (connectDot) connectDot.className = `dot ${live ? "ok" : "bad"}`;
      if (connectText) {
        connectText.textContent = live
          ? `Capriole lane online on port ${port}${data?.session?.ip ? ` · ${data.session.ip}` : ""}`
          : `Capriole lane is not reachable on port ${port}. Start it in the control center.`;
      }
      return live;
    } catch {
      if (connectDot) connectDot.className = "dot bad";
      if (connectText) connectText.textContent = "Capriole lane is not reachable. Start it in the control center.";
      return false;
    }
  }

  /* ------------------------------------------------------------------- jobs */

  function upsertRunning() {
    const row = {
      id: uid(),
      at: Date.now(),
      kind: S.mode,
      prompt: S.prompt.trim(),
      aspect: S.aspect,
      model: S.mode === "image" ? S.model : "",
      engine: S.mode === "voice" ? S.engine : "",
      voice: S.mode === "voice" ? S.voice : "",
      language: S.mode === "voice" ? S.language : "",
      emotion: S.mode === "voice" ? S.emotion : "",
      adLength: S.mode === "voice" ? String(S.adLength) : "",
      speed: S.speed,
      pitch: S.pitch,
      status: "queued",
      progress: 4,
      message: "Queued",
      elapsed: 0,
      url: "",
    };
    history.unshift(row);
    history = history.slice(0, 40);
    selectedId = row.id;
    saveHistory();
    renderHistory();
    renderPreview();
    return row;
  }

  function updateRow(id, patch) {
    const row = history.find((item) => item.id === id);
    if (!row) return;
    Object.assign(row, patch);
    if (patch.url) row.progress = 100;
    saveHistory();
    renderHistory();
    if (selectedId === id) renderPreview();
    if (patch.status === "ready" || patch.status === "failed") setBusy(false);
  }

  async function parseError(response) {
    try {
      const data = await response.json();
      return String(data?.error || data?.message || `HTTP ${response.status}`);
    } catch {
      return `HTTP ${response.status}`;
    }
  }

  async function generate() {
    clearError();
    if (COMING_SOON) {
      toast("Image generation is coming soon", "warn");
      return;
    }
    const prompt = S.prompt.trim();
    if (!prompt) {
      showError(S.mode === "image" ? "Write a prompt first." : "Write a script first.");
      promptEl?.focus();
      return;
    }
    if (S.mode !== "image") {
      showError(S.mode === "video" ? "Video is not available yet." : "Voiceovers are not available yet.");
      return;
    }

    const port = await bridgePort();
    const base = bridgeBase(port);
    const live = await refreshConnection();
    if (!live) {
      showError("Start the Capriole lane in the control center, then try again.");
      return;
    }

    setBusy(true);
    const row = upsertRunning();

    const body = {
      kind: "image",
      prompt,
      model: S.model,
      aspect: S.aspect,
      resolution: S.resolution,
      count: S.count,
    };

    try {
      controller = new AbortController();
      const start = await fetch(`${base}/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!start.ok) throw new Error(await parseError(start));
      const job = await start.json();
      if (!job?.jobId) throw new Error("The bridge did not return a job id.");

      updateRow(row.id, {
        status: "rendering",
        progress: 14,
        message: "Sending the prompt to Capriole…",
      });

      const deadline = Date.now() + 8 * 60 * 1000;
      let misses = 0;
      while (Date.now() < deadline) {
        if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
        await sleep(1200);
        let status;
        try {
          const r = await fetch(`${base}/jobs/${job.jobId}`, { cache: "no-store", signal: controller.signal });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          status = await r.json();
          misses = 0;
        } catch (error) {
          if (error.name === "AbortError") throw error;
          if (++misses > 10) throw error;
          continue;
        }

        if (status.status === "failed") throw new Error(status.message || status.error || "Generation failed.");
        if (status.status === "ready") {
          const url = status.imageUrl || status.audioUrl || status.url;
          if (!url) throw new Error("The job finished without a file.");
          updateRow(row.id, {
            status: "ready",
            progress: 100,
            message: "Ready",
            elapsed: Number(status.elapsed) || 0,
            url: absolute(port, url),
            voiceName: status.voiceName || "",
            model: status.model || row.model,
            engine: row.engine,
            language: status.language || row.language,
            emotion: row.emotion,
          });
          toast("Image ready");
          return;
        }
        updateRow(row.id, {
          status: "rendering",
          progress: Math.max(12, Math.min(96, Number(status.progress) || 24)),
          message: status.message || (S.mode === "image" ? "Painting…" : "Recording…"),
          elapsed: Number(status.elapsed) || row.elapsed,
        });
      }
      throw new Error("Generation timed out after eight minutes.");
    } catch (error) {
      if (error.name === "AbortError") {
        updateRow(row.id, { status: "failed", message: "Cancelled" });
        toast("Cancelled", "warn");
      } else {
        const message = String(error?.message || error || "Generation failed.");
        updateRow(row.id, { status: "failed", message });
        showError(message);
        toast(message, "bad");
      }
    } finally {
      controller = null;
      setBusy(false);
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function cancel() {
    if (controller) controller.abort();
  }

  function reuse(row) {
    if (!row) return;
    S.mode = row.kind;
    S.prompt = row.prompt || "";
    if (row.aspect) S.aspect = row.aspect;
    if (row.model) S.model = row.model;
    if (row.engine) S.engine = row.engine;
    if (row.voice) S.voice = row.voice;
    if (row.language) S.language = row.language;
    if (typeof row.emotion === "string") S.emotion = row.emotion;
    if (row.adLength) S.adLength = String(row.adLength);
    if (Number.isFinite(Number(row.speed))) S.speed = Number(row.speed);
    if (Number.isFinite(Number(row.pitch))) S.pitch = Number(row.pitch);
    saveState();
    renderAll();
    clearError();
    promptEl?.focus();
  }

  /* ------------------------------------------------------------------ events */

  function wire() {
    chatTab?.addEventListener("click", () => setView("chat"));
    createTab?.addEventListener("click", () => setView("create"));
    slashTab?.addEventListener("click", () => setView("slash"));

    modesEl?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-mode]");
      if (!button) return;
      S.mode = button.dataset.mode;
      saveState();
      renderModes();
      renderPreview();
      clearError();
    });

    promptEl?.addEventListener("input", () => {
      S.prompt = promptEl.value.slice(0, 2000);
      renderPrompt();
      saveState();
      clearError();
    });

    ratioEl?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-aspect]");
      if (!button) return;
      S.aspect = button.dataset.aspect;
      saveState();
      renderAspects();
      renderPreview();
    });

    resolutionEl?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-resolution]");
      if (!button || button.disabled) return;
      S.resolution = button.dataset.resolution;
      saveState();
      renderResolutions();
      renderPreview();
    });

    countSelectEl?.addEventListener("change", () => {
      S.count = Math.max(1, Number(countSelectEl.value) || 1);
      saveState();
      renderPreview();
    });

    modelEl?.addEventListener("change", () => {
      S.model = modelEl.value;
      saveState();
      renderModels();
      renderResolutions();
      renderPreview();
    });

    engineEl?.addEventListener("change", () => {
      S.engine = engineEl.value;
      const voice = voicesFor(S.engine, S.language)[0];
      if (voice) {
        S.voice = voice.id;
        S.language = voice.languageCode || S.language;
      }
      S.emotion = "";
      saveState();
      renderVoiceSettings();
      renderPreview();
    });

    languageEl?.addEventListener("change", () => {
      S.language = languageEl.value;
      const voice = voicesFor(S.engine, S.language)[0];
      if (voice) S.voice = voice.id;
      S.emotion = "";
      saveState();
      renderVoiceSettings();
      renderPreview();
    });

    voiceEl?.addEventListener("change", () => {
      S.voice = voiceEl.value;
      const voice = currentVoice();
      if (voice) {
        if (voice.engine) S.engine = voice.engine;
        if (voice.languageCode) S.language = voice.languageCode;
      }
      if (!voice?.supportsStyles) S.emotion = "";
      saveState();
      renderVoiceSettings();
      renderPreview();
    });

    emotionEl?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-emotion]");
      if (!button || button.disabled) return;
      S.emotion = button.dataset.emotion || "";
      saveState();
      renderEmotions();
      renderPreview();
    });

    speedEl?.addEventListener("input", () => {
      S.speed = Number(speedEl.value) || 1;
      saveState();
      if (speedValue) speedValue.textContent = `${S.speed.toFixed(2).replace(/0$/, "")}×`;
    });

    pitchEl?.addEventListener("input", () => {
      S.pitch = Number(pitchEl.value) || 1;
      saveState();
      if (pitchValue) pitchValue.textContent = `${S.pitch.toFixed(2).replace(/0$/, "")}×`;
    });

    adLengthEl?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-adlength]");
      if (!button) return;
      S.adLength = button.dataset.adlength;
      saveState();
      renderAdLengths();
      renderPreview();
    });

    form?.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!busy) generate();
    });

    createView.addEventListener("click", (event) => {
      const action = event.target.closest("[data-create-action]");
      if (!action) return;
      const kind = action.dataset.createAction;
      if (kind === "reset") {
        S.prompt = "";
        S.aspect = "1:1";
        S.emotion = "";
        S.speed = 1;
        S.pitch = 1;
        S.adLength = "6";
        saveState();
        renderAll();
        clearError();
        toast("Composer reset");
      } else if (kind === "cancel") {
        cancel();
      }
    });

    listEl?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-item-action]");
      if (!button) return;
      const id = button.closest("[data-id]")?.dataset.id;
      const row = history.find((item) => item.id === id);
      if (!row) return;
      const action = button.dataset.itemAction;
      if (action === "view") {
        selectedId = row.id;
        renderHistory();
        renderPreview();
        scrollEl?.scrollTo({ top: 0, behavior: "smooth" });
      } else if (action === "reuse") {
        reuse(row);
      } else if (action === "delete") {
        history = history.filter((item) => item.id !== row.id);
        if (selectedId === row.id) selectedId = history[0]?.id || null;
        saveHistory();
        renderHistory();
        renderPreview();
      }
    });

    clearBtn?.addEventListener("click", async () => {
      if (!history.length) {
        toast("Nothing to clear", "warn");
        return;
      }
      const ok = await window.fcConfirm?.(
        "Clear the generated list? Files already saved on disk are not deleted.",
        { title: "Clear Create history", confirmLabel: "Clear", danger: true }
      );
      if (ok === false) return;
      history = [];
      selectedId = null;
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
  renderModels();
  renderAspects();
  renderResolutions();
  renderCount();
  renderAll();
  setBusy(false);
  if (createTab) createTab.title = "Create images";
  setView("chat", { focus: false });
})();
