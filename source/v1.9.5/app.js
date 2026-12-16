"use strict";

/* free-claude desktop
   One conversation, a lane-aware model picker, and a streaming reader for the
   bridges' OpenAI-compatible endpoints. No build step, no dependencies.

   The shell is the Free Claude Desktop UI: sidebar, topbar, chat column and
   composer come from theme.css/app.css. This file only drives them. */

const $ = (id) => document.getElementById(id);
const STORE_KEY = "freeclaude.chat.v1";
const CHATS_KEY = "freeclaude.chats.v1";
const PROJECTS_KEY = "freeclaude.projects.v1";
const ACTIVE_KEY = "freeclaude.active.v1";
const PUTER_PREFIX = "puter:";
const THEME_KEY = "freeclaude.theme";
const THEME_NAME_KEY = "freeclaude.theme.name";
const TOOLS_KEY = "freeclaude.tools";

/* In-app dialogs.

   The desktop window is a Chromium app shell, so native window.confirm and
   window.prompt render as a browser "127.0.0.1 says" bubble (and can be
   suppressed entirely). Everything here is drawn inside the app instead. */
function fcDialog(options = {}) {
  const hasInput = Boolean(options.input);
  return new Promise((resolve) => {
    document.getElementById("fc-dialog")?.remove();

    const previousFocus = document.activeElement;
    const overlay = document.createElement("div");
    overlay.className = "fc-dialog";
    overlay.id = "fc-dialog";
    overlay.innerHTML = `
      <div class="fc-dialog-scrim"></div>
      <div class="fc-dialog-card" role="dialog" aria-modal="true">
        <h2 class="fc-dialog-title"></h2>
        <p class="fc-dialog-message"></p>
        <input class="fc-dialog-input" type="text" />
        <div class="fc-dialog-actions">
          <button type="button" class="fc-dialog-btn fc-dialog-cancel"></button>
          <button type="button" class="fc-dialog-btn fc-dialog-ok"></button>
        </div>
      </div>`;

    overlay.querySelector(".fc-dialog-title").textContent = options.title || "Confirm";
    const message = overlay.querySelector(".fc-dialog-message");
    if (options.message) message.textContent = options.message;
    else message.hidden = true;

    const input = overlay.querySelector(".fc-dialog-input");
    if (hasInput) {
      input.value = options.value || "";
      input.placeholder = options.placeholder || "";
      if (options.maxlength) input.maxLength = options.maxlength;
    } else {
      input.remove();
    }

    const ok = overlay.querySelector(".fc-dialog-ok");
    ok.classList.add(options.danger ? "danger" : "primary");
    ok.textContent = options.confirmLabel || (hasInput ? "Save" : "Continue");
    overlay.querySelector(".fc-dialog-cancel").textContent = options.cancelLabel || "Cancel";

    let closed = false;
    const finish = (value) => {
      if (closed) return;
      closed = true;
      document.removeEventListener("keydown", onKey, true);
      overlay.remove();
      if (previousFocus?.isConnected) previousFocus.focus();
      resolve(value);
    };
    const accept = () => finish(hasInput ? input.value : true);
    const cancel = () => finish(hasInput ? null : false);

    function onKey(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      } else if (event.key === "Enter" && hasInput && document.activeElement === input) {
        event.preventDefault();
        event.stopPropagation();
        accept();
      }
    }

    overlay.querySelector(".fc-dialog-scrim").addEventListener("click", cancel);
    overlay.querySelector(".fc-dialog-cancel").addEventListener("click", cancel);
    ok.addEventListener("click", accept);
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(overlay);

    requestAnimationFrame(() => {
      if (hasInput) {
        input.focus();
        input.select();
      } else {
        ok.focus();
      }
    });
  });
}

function fcConfirm(message, options = {}) {
  return fcDialog({ ...options, message });
}

function fcPrompt(title, options = {}) {
  return fcDialog({ ...options, title, input: true });
}

// One shell, one theme. Day and night are token swaps on the same layout.
const THEMES = [
  { id: "claude", label: "Claude", accent: "#d97757", accent2: "#f0b49c", note: "Classic chat" },
];

const THEME_BRANDS = {
  claude: ["claude", "anthropic", "fable"],
};

let themeName = "claude";
let themeMode = "dark";

// Finished replies and reasoning use the plain Claude symbol; the orange
// rounded tile is reserved for the app's brand mark and taskbar icon.
const STAR = `<img class="claude-icon" src="claude-ai-symbol.svg" alt="">`;
const MARK = `<span class="claude-mark">${STAR}</span>`;
const THINKING = `<span class="claude-thinking"><img src="claude-thinking.webp" alt="" aria-hidden="true"></span>`;

const S = {
  lanes: [],
  families: [],
  selection: null,
  messages: [],
  chats: [],
  projects: [],
  activeId: "",
  collapsed: {},
  busy: false,
  controller: null,
  pickerLane: "auto",
  live: null,
  pinned: true,
  lastUserScroll: 0,
  programmatic: 0,
  lastPaint: 0,
  paintQueued: false,
  noteAt: 0,
  network: null,
  toolsOn: true,
  memory: { loaded: false, ok: false, enabled: true, busy: false, memories: 0, at: 0, loading: false, error: "" },
  streams: new Map(),
  attachments: [],
  uploading: false,
  kmTab: "open",
};

/* Infinall's memory route is rate-limited far more aggressively than chat.
   Remember the last known switch state locally so the pill starts in the right
   place and stays usable even when the status read is throttled. */
const MEMORY_KEY = "freeclaude.memory";
try {
  const saved = JSON.parse(localStorage.getItem(MEMORY_KEY) || "null");
  if (saved && typeof saved === "object") {
    S.memory.enabled = Boolean(saved.enabled);
    S.memory.memories = Number(saved.memories) || 0;
    S.memory.loaded = true;
    S.memory.ok = true;
  }
} catch {
  /* a missing or broken cache is not fatal */
}

const thread = $("thread");
const column = $("column");
const empty = $("empty");
const input = $("input");
const composer = $("composer");
const sendBtn = $("send");
const stopBtn = $("stop");
const modelBtn = $("model");
const picker = $("picker");
const modeToggle = $("mode-toggle");
const search = $("search");
const pickerList = $("picker-list");
const pickerLanes = $("picker-lanes");
const ctxNote = $("ctx-note");
const pickerCount = $("picker-count");
const note = $("note");
const jump = $("jump");
const attachBtn = $("attach");
const attachInput = $("attach-input");
const attachStrip = $("attach-strip");
const sidebrowser = $("sidebrowser");
const browserTitle = $("browser-title");
const browserUrl = $("browser-url");
const browserBody = $("browser-body");
const browserCanvas = $("browser-canvas");
const browserPlaceholder = $("browser-placeholder");
const browserStatus = $("browser-status");
let browserHref = "";

/* ------------------------------------------------------------------ utils */

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const cap = (text) => (text ? text[0].toUpperCase() + text.slice(1) : "");

function compact(value) {
  const n = Number(value) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 ? 2 : 0).replace(/\.?0+$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n % 1_000 ? 1 : 0).replace(/\.0$/, "")}k`;
  return String(n);
}

const contextLabel = (value) => (value ? `${compact(value)} context` : "");

const laneLabel = (id) => S.lanes.find((lane) => lane.id === id)?.label || cap(id || "");

/* Puter is a browser provider, not a local bridge lane. Its models ride along in
   the picker so a signed-in Puter account can answer when every lane is down. */
const PUTER_LANE = {
  id: "puter",
  label: "Puter",
  up: true,
  accounts: null,
  note: "browser \u00b7 sign in once",
};

const PUTER_FALLBACK_MODELS = [
  { id: "gpt-4o-mini", name: "GPT-4o mini", provider: "OpenAI", context: 128000 },
  { id: "claude-fable-5-2", name: "Claude Fable 5.2", provider: "Anthropic", context: 1000000 },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", provider: "DeepSeek", context: 1000000 },
  { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", provider: "Google", context: 1048576 },
];

/* slashmodel rides along the same way Puter does: a synthetic lane whose
   families come from the loopback bridge (slash.js), not from /api/state. */
const SLASH_PREFIX = "slash:";
const SLASH_LANE = { id: "slash", label: "slashmodel", up: true, accounts: 1, note: "api key" };

let slashFamilies = [];
let slashSyncAt = 0;

/* CodeByAI rides the same way: a synthetic lane whose families come from the
   loopback bridge (cbai.js), not from /api/state. */
const CBAI_PREFIX = "cbai:";
const CBAI_LANE = { id: "cbai", label: "CodeByAI", up: true, accounts: 1, note: "api key" };

let cbaiFamilies = [];
let cbaiSyncAt = 0;
let cbaiRetryTimer = 0;

/* /api/state never lists CodeByAI: its lane is synthetic, like slashmodel.
   Merge the cached catalogue synchronously so every lane poll repaints the
   sidebar and picker with the lane still present, even while a fetch is in
   flight. */
/* The bridge owns the keys; the sidebar must show that live count, not the
   hardcoded 1 the lane starts with. cbai.js fires cbai:keys on boot, after a
   signup and on its 15-second refresh. */
function applyCbaiAccounts() {
  const keys = window.CbaiProvider?.keys?.();
  if (Array.isArray(keys)) CBAI_LANE.accounts = keys.length;
  const existing = S.lanes.find((lane) => lane.id === CBAI_LANE.id);
  if (existing) {
    existing.accounts = CBAI_LANE.accounts;
    existing.note = CBAI_LANE.note;
  }
  if (document.getElementById("lanes")) paintLanes();
  if (!picker.hidden) {
    renderPickerLanes();
    renderPicker();
  }
}

const cbaiFamilyKey = (family) =>
  String(family?.name || family?.key || "")
    .toLowerCase()
    .replace(/^\s*claude[\s_-]+/, "")
    .replace(/[^a-z0-9]+/g, "");

/* CodeByAI's catalogue overlaps the other lanes (Claude, GPT, Gemini). Merge
   those families by their normalised name and add CodeByAI as another
   candidate, instead of appending a second row with the same model name. */
function mergeCbaiFamilies() {
  const base = S.families.filter((family) => !String(family.key).startsWith(CBAI_PREFIX));
  const byKey = new Map();
  for (const family of base) {
    const key = cbaiFamilyKey(family);
    if (key && !byKey.has(key)) byKey.set(key, family);
  }

  for (const source of cbaiFamilies) {
    const key = cbaiFamilyKey(source) || String(source.key);
    const target = byKey.get(key);
    if (!target) {
      const copy = {
        ...source,
        modes: {},
        lanes: ["cbai"],
        cbaiModel: source.model,
      };
      for (const [mode, slot] of Object.entries(source.modes || {})) {
        copy.modes[mode] = {
          ...slot,
          candidates: [
            {
              lane: "cbai",
              id: source.model,
              name: source.name,
              context: slot.context || source.context || 0,
              mode,
              available: slot.available !== false,
            },
          ],
        };
      }
      copy.modeList = Object.keys(copy.modes);
      byKey.set(key, copy);
      base.push(copy);
      continue;
    }

    if (!target.lanes.includes("cbai")) target.lanes.push("cbai");
    target.cbaiModel = target.cbaiModel || source.model;
    target.modes = target.modes || {};
    for (const [mode, slot] of Object.entries(source.modes || {})) {
      const dest = target.modes[mode] || (target.modes[mode] = { context: 0, candidates: [] });
      dest.candidates = Array.isArray(dest.candidates) ? dest.candidates : [];
      if (!dest.candidates.some((row) => row.lane === "cbai" && row.id === source.model)) {
        dest.candidates.push({
          lane: "cbai",
          id: source.model,
          name: source.name,
          context: slot.context || source.context || 0,
          mode,
          available: slot.available !== false,
        });
      }
      dest.context = Math.max(dest.context || 0, slot.context || source.context || 0);
      dest.available = Boolean(dest.available) || slot.available !== false;
    }
    target.modeList = Object.keys(target.modes);
    target.available = Boolean(target.available) || source.available !== false;
    target.context = Math.max(target.context || 0, source.context || 0);
    if (/^claude\s/i.test(source.name) && !/^claude\s/i.test(target.name)) target.name = source.name;
    if (target.available) target.reason = "";
  }

  S.families = base;
}

function applyCbaiFamilies() {
  if (!cbaiFamilies.length) return false;
  applyCbaiAccounts();
  if (!S.lanes.some((lane) => lane.id === CBAI_LANE.id)) S.lanes.push({ ...CBAI_LANE });
  mergeCbaiFamilies();
  if (document.getElementById("lanes")) paintLanes();
  if (!picker.hidden) {
    renderPickerLanes();
    renderPicker();
  }
  return true;
}

function scheduleCbaiRefresh(delay = 2500) {
  if (cbaiRetryTimer || cbaiFamilies.length) return;
  cbaiRetryTimer = setTimeout(async () => {
    cbaiRetryTimer = 0;
    if (cbaiFamilies.length) return;
    const ok = await syncCbaiFamilies(true).catch(() => false);
    if (!ok) scheduleCbaiRefresh(Math.min(delay + 1500, 12000));
  }, delay);
}

async function syncCbaiFamilies(force = false) {
  const provider = window.CbaiProvider;
  if (!provider) return false;

  // Put the lane back before any await. A slow catalogue refresh must never
  // leave the sidebar or picker without CodeByAI.
  applyCbaiFamilies();

  if (!force && cbaiSyncAt && Date.now() - cbaiSyncAt < 60000) return true;

  let rows = [];
  try {
    rows = await provider.loadFamilies(force);
  } catch {
    scheduleCbaiRefresh();
    return false;
  }
  if (!rows || !rows.length) {
    // A cold lane can take a little longer than the first fetch. Retry on a
    // short timer instead of waiting for the next 20-second state poll.
    scheduleCbaiRefresh();
    return false;
  }

  cbaiFamilies = rows;
  cbaiSyncAt = Date.now();
  // The catalogue can answer while the key list is still from an older lane
  // process; pull the count again before painting.
  await provider.refreshKeys?.().catch(() => {});
  applyCbaiFamilies();
  return true;
}

// cbai.js fires this after a signup, an explicit reload, or a lane start.
window.addEventListener("cbai:models", () => {
  syncCbaiFamilies(true).catch(() => {});
});

// A lane restart or a control-center signup can change the key count without
// changing the catalogue. Update the lane pill immediately when that happens.
window.addEventListener("cbai:keys", () => {
  applyCbaiAccounts();
});

async function syncSlashFamilies(force = false) {
  const provider = window.SlashProvider;
  if (!provider) return;
  if (!force && slashSyncAt && Date.now() - slashSyncAt < 60000) return;

  let rows = [];
  try {
    rows = await provider.loadFamilies(force);
  } catch {
    return;
  }
  if (!rows || !rows.length) return;

  slashFamilies = rows;
  slashSyncAt = Date.now();

  if (!S.lanes.some((lane) => lane.id === SLASH_LANE.id)) S.lanes.push({ ...SLASH_LANE });

  S.families = S.families
    .filter((family) => !String(family.key).startsWith(SLASH_PREFIX))
    .concat(slashFamilies);

  if (!picker.hidden) {
    renderPickerLanes();
    renderPicker();
  }
}

const PUTER_PROVIDER_NAMES = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  deepseek: "DeepSeek",
  alibaba: "Alibaba",
  meta: "Meta",
  "meta-llama": "Meta",
  mistralai: "Mistral",
  xai: "xAI",
  infron: "Infron",
  openrouter: "OpenRouter",
  togetherai: "Together",
  microsoft: "Microsoft",
  nvidia: "NVIDIA",
  cohere: "Cohere",
  ai21: "AI21",
};

function puterProvider(value) {
  const key = String(value || "").trim();
  if (!key) return "Puter";
  return PUTER_PROVIDER_NAMES[key.toLowerCase()] || cap(key);
}

function puterFamily(model) {
  const context = Number(model.context) || 0;
  return {
    key: `${PUTER_PREFIX}${model.id}`,
    name: model.name || model.id,
    provider: puterProvider(model.provider),
    description: "Through your Puter account.",
    featured: false,
    context,
    available: true,
    modes: { fast: { context, available: true } },
    modeList: ["fast"],
    lanes: ["puter"],
    model: model.id,
  };
}

let puterFamilies = PUTER_FALLBACK_MODELS.map(puterFamily);
let puterModelsAt = 0;
let puterModelsLoading = null;

/* Puter publishes its whole catalogue without a sign-in, so the picker can list
   every model even before the user connects an account. */
async function loadPuterModels(force = false) {
  if (puterModelsLoading) return puterModelsLoading;
  if (!force && puterModelsAt && Date.now() - puterModelsAt < 10 * 60 * 1000) return puterFamilies;
  puterModelsLoading = (async () => {
    try {
      const puter = await loadPuter();
      const models = await puter.ai.listModels();
      const seen = new Set();
      const rows = [];
      for (const model of models || []) {
        const id = String(model?.id || "").trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        rows.push(puterFamily({ ...model, id }));
      }
      if (!rows.length) return puterFamilies;
      rows.sort((a, b) => a.name.localeCompare(b.name));
      puterFamilies = rows;
      puterModelsAt = Date.now();
      S.families = S.families
        .filter((family) => !String(family.key).startsWith(PUTER_PREFIX))
        .concat(puterFamilies);
      if (!picker.hidden) {
        renderPickerLanes();
        renderPicker();
      }
      return puterFamilies;
    } catch {
      return puterFamilies;
    } finally {
      puterModelsLoading = null;
    }
  })();
  return puterModelsLoading;
}

function timeOf(at) {
  if (!at) return "";
  try {
    return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function estimateTokens() {
  let chars = 0;
  for (const message of S.messages) chars += (message.text || "").length + 4;
  return Math.ceil(chars / 4);
}

function laneState(lane) {
  if (!lane) return "warn";
  const raw = String(lane.state || "");
  if (raw === "starting" || raw === "stopping") return "warn";
  if (raw === "failed") return "bad";
  if (lane.serversDown) return "bad";
  if (!lane.up) return "bad";
  if (lane.accounts === 0) return "warn";
  if (lane.accounts && lane.failing >= lane.accounts) return "bad";
  if (lane.failing > 0) return "warn";
  return "ok";
}

function laneBooting() {
  return S.lanes.some((lane) => {
    const raw = String(lane.state || "");
    return raw === "starting" || raw === "stopping";
  });
}

function greeting() {
  const hour = new Date().getHours();
  if (hour < 5) return "Still up?";
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

/* --------------------------------------------------------------- markdown */

function inline(text) {
  return text
    .replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, '<img class="chat-image" src="$2" alt="$1" loading="lazy">')
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?]|$)/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
}

function renderMarkdown(source) {
  const blocks = [];
  let text = String(source ?? "").replace(/```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g, (_m, lang, code) => {
    blocks.push({ lang: String(lang || "").trim(), code: String(code || "") });
    return `\n\u0000C${blocks.length - 1}\u0000\n`;
  });

  text = esc(text);

  const codeHtml = (index) => {
    const block = blocks[index];
    const lang = block.lang || "text";
    const body = block.code.replace(/\n$/, "");
    return (
      `<div class="code-block"><div class="code-head"><span class="code-lang">${esc(lang)}</span>` +
      `<button type="button" class="code-copy" data-copy-code>Copy</button></div>` +
      `<pre><code>${esc(body)}</code></pre></div>`
    );
  };

  const lines = text.split("\n");
  const out = [];
  let i = 0;
  const isBlockStart = (line) =>
    /^(#{1,6}\s|\u0000C\d+\u0000|&gt;\s?|[-*+]\s+|\d+[.)]\s+)/.test(line);

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }

    const code = /^\u0000C(\d+)\u0000$/.exec(line.trim());
    if (code) { out.push(codeHtml(Number(code[1]))); i += 1; continue; }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = Math.min(heading[1].length + 1, 6);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push("<hr>"); i += 1; continue; }

    if (/^&gt;\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^&gt;\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^&gt;\s?/, ""));
        i += 1;
      }
      out.push(`<blockquote>${inline(buf.join("<br>"))}</blockquote>`);
      continue;
    }

    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      const items = [];
      while (i < lines.length) {
        const match = /^[-*+]\s+(.*)$/.exec(lines[i]);
        if (!match) break;
        items.push(`<li>${inline(match[1])}</li>`);
        i += 1;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    const numbered = /^\d+[.)]\s+(.*)$/.exec(line);
    if (numbered) {
      const items = [];
      while (i < lines.length) {
        const match = /^\d+[.)]\s+(.*)$/.exec(lines[i]);
        if (!match) break;
        items.push(`<li>${inline(match[1])}</li>`);
        i += 1;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    const buf = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      buf.push(lines[i]);
      i += 1;
    }
    if (!buf.length) { buf.push(lines[i] || ""); i += 1; }
    out.push(`<p>${inline(buf.join("<br>"))}</p>`);
  }

  return out.join("");
}

/* ---------------------------------------------------------------- messages */

function scrollToBottom(force = false) {
  if (!force && !S.pinned) return;
  S.programmatic = performance.now();
  thread.scrollTop = thread.scrollHeight;
  jump.hidden = true;
}

function follow() {
  if (!S.pinned) return;
  if (Date.now() - S.lastUserScroll < 150) return;
  S.programmatic = performance.now();
  thread.scrollTop = thread.scrollHeight;
}

thread.addEventListener("scroll", () => {
  if (performance.now() - S.programmatic < 120) return;
  S.lastUserScroll = Date.now();
  const distance = thread.scrollHeight - thread.scrollTop - thread.clientHeight;
  S.pinned = distance < 90;
  jump.hidden = S.pinned;
});

jump.addEventListener("click", () => {
  S.pinned = true;
  scrollToBottom(true);
});

function mountUser(message) {
  const article = document.createElement("article");
  article.className = "msg message message-user";
  article.dataset.id = message.id;
  const bubble = document.createElement("div");
  bubble.className = "user-bubble";
  if (message.text) bubble.textContent = message.text;
  if (message.attachments && message.attachments.length) {
    bubble.append(mountAttachmentGrid(message.attachments));
  }
  const meta = document.createElement("div");
  meta.className = "message-meta user-meta";
  meta.textContent = timeOf(message.at);
  article.append(bubble, meta);
  column.append(article);
  return article;
}

function mountAssistant(message) {
  const article = document.createElement("article");
  article.className = "msg message message-assistant";
  article.dataset.id = message.id;

  const avatar = document.createElement("div");
  avatar.className = "assistant-avatar";

  const body = document.createElement("div");
  body.className = "assistant-body";

  const reasoning = document.createElement("details");
  reasoning.className = "reasoning";
  reasoning.hidden = true;
  reasoning.innerHTML =
    `<summary><span class="stardust">${STAR}</span>` +
    `<span class="reason-label">Thinking</span></summary><div class="reasoning-text"></div>`;

  const content = document.createElement("div");
  content.className = "content markdown";

  const tools = document.createElement("div");
  tools.className = "tool-stack";
  tools.hidden = true;

  const pending = document.createElement("div");
  pending.className = "pending stream-state";
  pending.hidden = true;
  pending.innerHTML = `<span class="spinner"></span><span class="shimmer">Thinking</span>`;

  const error = document.createElement("div");
  error.className = "msg-error message-error";
  error.hidden = true;

  const actions = document.createElement("div");
  actions.className = "message-actions msg-actions";
  actions.hidden = true;
  const meta = document.createElement("div");
  meta.className = "msg-meta";
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "link-btn";
  copyBtn.dataset.action = "copy";
  copyBtn.textContent = "Copy";
  const retryBtn = document.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "link-btn";
  retryBtn.dataset.action = "retry";
  retryBtn.textContent = "Retry";
  actions.append(meta, copyBtn, retryBtn);

  body.append(reasoning, tools, content, pending, error, actions);
  article.append(avatar, body);
  column.append(article);

  message._el = {
    article,
    avatar,
    body,
    content,
    tools,
    reasoning,
    pending,
    error,
    meta,
    actions,
    reasonLabel: reasoning.querySelector(".reason-label"),
    reasonText: reasoning.querySelector(".reasoning-text"),
  };

  paintAvatar(message);
  if (message.text) content.innerHTML = renderMarkdown(message.text);
  if (message.tools && message.tools.length) paintTools(message);
  if (message.reasoning) {
    reasoning.hidden = false;
    reasoning.open = Boolean(message.live);
    message._el.reasonLabel.textContent = message.live ? "Thinking" : "Thought for a moment";
    message._el.reasonText.textContent = message.reasoning;
  }
  if (message.error) showError(message, message.error);
  if (message.meta) paintMeta(message);
  return article;
}

function paintAvatar(message) {
  if (!message._el) return;
  const { avatar } = message._el;
  if (message.live) {
    avatar.classList.add("is-thinking");
    avatar.innerHTML = THINKING;
  } else {
    avatar.classList.remove("is-thinking");
    avatar.innerHTML = MARK;
  }
}

function mountMessage(message) {
  if (message.role === "user") return mountUser(message);
  return mountAssistant(message);
}

/* ------------------------------------------------------------------- tools */

function toolGlyph(name) {
  if (name === "bash") return "›_";
  if (name === "read" || name === "list") return "≡";
  if (name === "write" || name === "edit") return "✎";
  if (name === "glob" || name === "grep") return "⌕";
  if (name === "webfetch") return "↗";
  if (name === "image") return "▧";
  return "•";
}

function toolCard(row) {
  if (row.state === "approval") {
    const token = esc(row.approvalId || row.id);
    const buttons = [
      `<button type="button" class="approve primary" data-approve="once" data-id="${token}">Allow once</button>`,
      `<button type="button" class="approve" data-approve="always" data-id="${token}">Always allow ${esc(row.name)}</button>`,
      `<button type="button" class="approve ghost" data-approve="deny" data-id="${token}">Deny</button>`,
    ].join("");
    return (
      `<div class="approval-card" data-tool="${esc(row.id)}">` +
      `<div class="approval-head"><span class="approval-dot"></span>` +
      `<strong>${esc(row.name)}</strong><span class="approval-ask">needs your permission</span></div>` +
      `<div class="approval-cmd">${esc(row.summary || JSON.stringify(row.args || {}, null, 2))}</div>` +
      (row.reason ? `<div class="approval-reason">${esc(row.reason)}</div>` : "") +
      `<div class="approval-actions">${buttons}</div></div>`
    );
  }

  const status =
    row.state === "running"
      ? "Running…"
      : row.state === "ok"
        ? "Done"
        : row.state === "denied"
          ? "Denied"
          : row.state === "failed"
            ? "Failed"
            : "Stopped";
  const text = String(row.result || "");
  const open = row.open === undefined ? row.state === "running" || text.length < 900 : row.open;
  const body =
    row.name === "image" && row.state === "ok" && /!\[[^\]]*\]\(https?:/.test(text)
      ? `<div class="tool-image markdown">${renderMarkdown(text)}</div>`
      : `<pre class="tool-out">${esc(text || "No output yet.")}</pre>`;
  return (
    `<details class="tool-card is-${esc(row.state || "running")}" data-tool="${esc(row.id)}"${open ? " open" : ""}>` +
    `<summary class="tool-head"><span class="tool-glyph">${esc(toolGlyph(row.name))}</span>` +
    `<span class="tool-name">${esc(row.name)}</span>` +
    `<span class="tool-summary">${esc(row.summary || "")}</span>` +
    `<span class="tool-status">${esc(status)}</span></summary>` +
    `<div class="tool-body">${body}</div></details>`
  );
}

function paintTools(message) {
  if (!message._el) return;
  const wrap = message._el.tools;
  const rows = message.tools || [];
  wrap.hidden = !rows.length;
  wrap.innerHTML = rows.map(toolCard).join("");
}

function toolRow(message, key) {
  if (!message.tools) message.tools = [];
  let row = message.tools.find((entry) => entry.id === key);
  if (!row) {
    row = { id: key, name: "", summary: "", state: "running", result: "" };
    message.tools.push(row);
  }
  return row;
}

function updateTitle() {
  const first = S.messages.find((message) => message.role === "user");
  const text = (first?.text || "").replace(/\s+/g, " ").trim();
  $("title").textContent = text ? (text.length > 46 ? `${text.slice(0, 45)}…` : text) : "New chat";
}

function renderAll() {
  column.innerHTML = "";
  const has = S.messages.length > 0;
  empty.hidden = has;
  thread.hidden = !has;
  for (const message of S.messages) {
    message._el = null;
    mountMessage(message);
  }
  updateTitle();
  paintLanes();
  if (has) scrollToBottom(true);
}

function addUser(text, attachments = []) {
  const message = { id: `u${Date.now()}`, role: "user", text, at: Date.now() };
  if (attachments.length) message.attachments = attachments;
  S.messages.push(message);
  mountUser(message);
  empty.hidden = true;
  thread.hidden = false;
  updateTitle();
  paintLanes();
  return message;
}

/* ------------------------------------------------------------- attachments */

const ATTACH_MAX = 8;
const ATTACH_MAX_BYTES = 10 * 1024 * 1024;

function fileSize(bytes) {
  const size = Number(bytes) || 0;
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  if (size >= 1024) return `${Math.round(size / 1024)} KB`;
  return `${size} B`;
}

function isImageRow(row) {
  const type = String(row.type || "");
  const name = String(row.name || "");
  return type.startsWith("image/") || /\.(png|jpe?g|gif|bmp|webp|tiff?)$/i.test(name);
}

function fileUrl(row) {
  return `/api/file?id=${encodeURIComponent(row.id)}`;
}

function mountAttachmentGrid(rows) {
  const grid = document.createElement("div");
  grid.className = "attachment-grid";
  for (const row of rows) {
    if (isImageRow(row)) {
      const img = document.createElement("img");
      img.className = "attachment-image";
      img.src = fileUrl(row);
      img.alt = row.name || "attachment";
      img.loading = "lazy";
      grid.append(img);
    } else {
      const chip = document.createElement("span");
      chip.className = "attachment-chip";
      const name = document.createElement("span");
      name.className = "attachment-name";
      name.textContent = row.name || "file";
      const size = document.createElement("span");
      size.className = "attachment-size";
      size.textContent = fileSize(row.size);
      chip.append(name, size);
      grid.append(chip);
    }
  }
  return grid;
}

function renderAttachments() {
  attachStrip.replaceChildren();
  attachStrip.hidden = !S.attachments.length;
  for (const row of S.attachments) {
    const pill = document.createElement("span");
    pill.className = "attachment-pill";
    if (isImageRow(row)) {
      const thumb = document.createElement("img");
      thumb.className = "attachment-thumb";
      thumb.src = fileUrl(row);
      thumb.alt = "";
      pill.append(thumb);
    }
    const name = document.createElement("span");
    name.className = "attachment-pill-name";
    name.textContent = row.name || "file";
    const size = document.createElement("span");
    size.className = "attachment-pill-size";
    size.textContent = fileSize(row.size);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "attachment-remove";
    remove.title = "Remove";
    remove.textContent = "\u00d7";
    remove.addEventListener("click", () => {
      S.attachments = S.attachments.filter((item) => item.id !== row.id);
      renderAttachments();
      updateSendState();
    });
    pill.append(name, size, remove);
    attachStrip.append(pill);
  }
}

function clearAttachments() {
  S.attachments = [];
  renderAttachments();
  updateSendState();
}

function updateSendState() {
  const booting = laneBooting();
  sendBtn.disabled = S.busy || booting || (!input.value.trim() && !S.attachments.length);
  sendBtn.title = booting ? "Wait for the lane to finish starting." : "Send";
  if (!S.busy) {
    input.placeholder = booting
      ? "The lane is starting\u2026"
      : "Ask, build, or run something\u2026";
  }
}

function readBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      resolve(result.split(",", 2)[1] || "");
    };
    reader.onerror = () => reject(reader.error || new Error("read failed"));
    reader.readAsDataURL(file);
  });
}

async function uploadFiles(files) {
  const list = [...(files || [])];
  if (!list.length || S.uploading) return;
  S.uploading = true;
  attachBtn.disabled = true;
  try {
    for (const file of list) {
      if (S.attachments.length >= ATTACH_MAX) {
        flashNote(`Up to ${ATTACH_MAX} files per message.`);
        break;
      }
      if (file.size > ATTACH_MAX_BYTES) {
        flashNote(`${file.name} is larger than 10 MB.`);
        continue;
      }
      try {
        const data = await readBase64(file);
        const response = await fetch("/api/upload", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: file.name, type: file.type, data }),
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok || !body.attachment) {
          throw new Error(body.error?.message || `HTTP ${response.status}`);
        }
        S.attachments.push(body.attachment);
        renderAttachments();
        updateSendState();
      } catch (error) {
        flashNote(`${file.name}: ${error.message || "upload failed"}`);
      }
    }
  } finally {
    S.uploading = false;
    attachBtn.disabled = false;
  }
}

async function extractBlocks(messages) {
  const pending = [];
  for (const message of messages) {
    if (message.role !== "user" || !message.attachments?.length) continue;
    pending.push(message);
  }
  if (!pending.length) return messages;
  const rows = pending.flatMap((message) => message.attachments);
  let items = [];
  try {
    const response = await fetch("/api/extract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ attachments: rows }),
    });
    const body = await response.json().catch(() => ({}));
    if (response.ok) items = body.items || [];
  } catch {
    items = [];
  }
  const byId = new Map(items.map((item) => [item.id, item.block]));
  return messages.map((message) => {
    if (message.role !== "user" || !message.attachments?.length) return message;
    const blocks = message.attachments
      .map((row) => byId.get(row.id))
      .filter(Boolean);
    if (!blocks.length) return message;
    return { ...message, content: [message.content, ...blocks].filter(Boolean).join("\n\n") };
  });
}

function addAssistant() {
  const message = { id: `a${Date.now()}`, role: "assistant", text: "", reasoning: "", meta: null, error: null, tools: [], live: true, at: Date.now() };
  S.messages.push(message);
  mountAssistant(message);
  empty.hidden = true;
  thread.hidden = false;
  return message;
}

function paintMeta(message) {
  if (!message._el) return;
  const { meta, actions } = message._el;
  const info = message.meta || {};
  const parts = [];
  if (info.laneLabel) parts.push(`<span>${esc(info.laneLabel)}</span>`);
  if (info.name) parts.push(`<span>${esc(info.name)}</span>`);
  if (info.account) {
    const short = String(info.account).split("@")[0];
    parts.push(`<span>account ${esc(short.length > 22 ? `${short.slice(0, 21)}…` : short)}</span>`);
  }
  if (info.usage && (info.usage.prompt || info.usage.completion)) {
    parts.push(`<span>${compact((info.usage.prompt || 0) + (info.usage.completion || 0))} tokens</span>`);
  }
  if (info.ms) parts.push(`<span>${(info.ms / 1000).toFixed(1)}s</span>`);
  if (info.retries) parts.push(`<span class="retried">rotated ${info.retries}×</span>`);
  meta.innerHTML = parts.join('<span class="sep">·</span>');
  actions.hidden = !message.text;
}

function showError(message, error) {
  if (!message._el) return;
  const { error: box, actions } = message._el;
  box.hidden = false;
  const actionsList = [];
  if (error.code !== "network_down" && error.code === "lane_down" && error.lane) {
    actionsList.push(`<button type="button" data-action="start" data-lane="${esc(error.lane)}">Start ${esc(laneLabel(error.lane))}</button>`);
  }
  actionsList.push(`<button type="button" data-action="retry">Retry</button>`);
  actionsList.push(`<button type="button" data-action="center">Control center</button>`);
  box.innerHTML =
    `<strong>${esc(error.title || "The lane could not answer")}</strong>` +
    `<p>${esc(error.message || "No response.")}</p>` +
    (error.hint ? `<p class="hint">${esc(error.hint)}</p>` : "") +
    `<div class="error-actions">${actionsList.join("")}</div>`;
  if (actions) actions.hidden = !message.text;
}

/* --------------------------------------------------------------- streaming */

function setPending(message, text) {
  if (!message._el) return;
  const { pending } = message._el;
  if (text === null) {
    pending.hidden = true;
    return;
  }
  pending.hidden = false;
  pending.querySelector(".shimmer").textContent = text;
}

function schedulePaint(message) {
  if (S.paintQueued) return;
  const wait = Math.max(0, 45 - (performance.now() - S.lastPaint));
  S.paintQueued = true;
  setTimeout(() => {
    S.paintQueued = false;
    S.lastPaint = performance.now();
    if (!message._el) return;
    const el = message._el;
    const html = renderMarkdown(message.text);
    if (el.content.dataset.html !== html) {
      el.content.dataset.html = html;
      el.content.innerHTML = html;
    }
    follow();
  }, wait);
}

function appendText(message, text) {
  message.text += text;
  schedulePaint(message);
}

function appendReasoning(message, text) {
  message.reasoning += text;
  if (!message._el) return;
  const el = message._el;
  el.reasoning.hidden = false;
  el.reasoning.open = true;
  el.reasonLabel.textContent = "Thinking";
  el.reasonText.textContent = message.reasoning;
  follow();
}

function finishReasoning(message) {
  if (!message._el || !message.reasoning) return;
  const el = message._el;
  el.reasonLabel.textContent = "Thought for a moment";
  el.reasoning.open = false;
}

/* -------------------------------------------------------------------- send */

function setBusy(busy) {
  S.busy = busy;
  sendBtn.hidden = busy;
  stopBtn.hidden = !busy;
  input.disabled = false;
  modelBtn.disabled = busy;
  paintChip();
  updateSendState();
}

function browserInfo(result) {
  const match = String(result || "").match(/\[browser\](\{[\s\S]*?\})\[\/browser\]/);
  if (!match) return null;
  try { return JSON.parse(match[1]); } catch { return null; }
}

function cleanBrowser(result) {
  return String(result || "").replace(/\n?\[browser\][\s\S]*?\[\/browser\]/, "").trim();
}

/* The panel is a live mirror of a real headless Chromium page, not a simulated page.
   Frames come from the browser service over SSE; clicks and keys go back to
   the service so the user can take over at any time. */
let browserHost = null;
let browserStream = null;
let browserView = { width: 390, height: 844 };
let browserLastFrameAt = 0;

function browserPanelOpen() {
  return !sidebrowser.hidden;
}

function setBrowserStatus(text) {
  if (browserStatus) browserStatus.textContent = text || "";
}

async function fetchHostView() {
  const response = await fetch("/api/host", { cache: "no-store" });
  if (!response.ok) throw new Error(`The host did not answer (HTTP ${response.status}).`);
  return response.json();
}

async function hostAction(body) {
  const response = await fetch("/api/host/browser", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || data?.message || `HTTP ${response.status}`);
  return data;
}

async function ensureBrowserPanel() {
  setBrowserStatus("starting the browser\u2026");
  try {
    let view = await fetchHostView();
    if (!view.browserUp) {
      await hostAction({ action: "start" });
      view = await fetchHostView();
    }
    if (!view.browserUp) throw new Error(view.browserError || "The browser service did not start.");
    browserHost = view;
    openBrowserStream(view.browserBase, view.browserToken);
    return view;
  } catch (error) {
    setBrowserStatus(`browser unavailable: ${error.message || error}`);
    throw error;
  }
}

function closeBrowserStream() {
  if (!browserStream) return;
  try { browserStream.close(); } catch { /* already closed */ }
  browserStream = null;
}

function openBrowserStream(base, token) {
  if (!base) return;
  if (browserStream && browserStream._base === base) return;
  closeBrowserStream();
  browserLastFrameAt = 0;
  const source = new EventSource(`${base}/frames?token=${encodeURIComponent(token || "")}`);
  source._base = base;
  source.onopen = () => setBrowserStatus("connected \u00b7 waiting for the first frame\u2026");
  source.onerror = (event) => {
    if (event && event.data) {
      try {
        const data = JSON.parse(event.data);
        setBrowserStatus(`browser error: ${data.error || "the page could not be shown"}`);
        return;
      } catch { /* not a named error */ }
    }
    if (browserPanelOpen()) setBrowserStatus("reconnecting to the browser\u2026");
  };
  source.addEventListener("state", (event) => {
    try {
      const data = JSON.parse(event.data);
      if (data.url) browserUrl.textContent = data.url;
      if (data.title) browserTitle.textContent = data.title;
      if (data.viewport) browserView = data.viewport;
      browserPlaceholder.hidden = true;
    } catch { /* ignore a malformed frame */ }
  });
  source.onmessage = (event) => {
    if (!event.data) return;
    try {
      const payload = JSON.parse(event.data);
      if (!payload.data) return;
      paintBrowserFrame(payload.data, payload.meta || {});
    } catch { /* ignore a malformed frame */ }
  };
  browserStream = source;
}

function layoutBrowserCanvas() {
  const body = $("browser-body");
  if (!body || !browserCanvas.classList.contains("live")) return;
  const style = getComputedStyle(body);
  const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  const availW = body.clientWidth - padX;
  const availH = body.clientHeight - padY;
  if (availW <= 0 || availH <= 0) return;
  const aspect = (browserView.width || 390) / (browserView.height || 844);
  let width = availW;
  let height = width / aspect;
  if (height > availH) {
    height = availH;
    width = height * aspect;
  }
  browserCanvas.style.width = `${Math.round(width)}px`;
  browserCanvas.style.height = `${Math.round(height)}px`;
}

function paintBrowserFrame(data, meta) {
  const image = new Image();
  image.onload = () => {
    // Frames arrive at device pixels; the canvas is sized in CSS pixels so
    // pointer coordinates map straight onto the page's viewport.
    const width = Number(meta.deviceWidth) || 390;
    const height = Number(meta.deviceHeight) || 844;
    browserView = { width, height, dpr: Number(meta.dpr) || 1 };
    if (browserCanvas.width !== width || browserCanvas.height !== height) {
      browserCanvas.width = width;
      browserCanvas.height = height;
    }
    const ctx = browserCanvas.getContext("2d");
    if (!ctx) return;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, 0, 0, width, height);
    browserCanvas.classList.add("live");
    browserPlaceholder.hidden = true;
    layoutBrowserCanvas();
    if (!browserLastFrameAt) setBrowserStatus("live \u00b7 click and type here");
    browserLastFrameAt = Date.now();
  };
  image.src = `data:image/jpeg;base64,${data}`;
}

function browserPoint(event) {
  const rect = browserCanvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return { x: 0, y: 0 };
  return {
    x: Math.round(((event.clientX - rect.left) / rect.width) * browserCanvas.width),
    y: Math.round(((event.clientY - rect.top) / rect.height) * browserCanvas.height),
  };
}

async function browserInput(body) {
  const base = browserHost?.browserBase;
  if (!base) return;
  try {
    await fetch(`${base}/input`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Freeclaude-Token": browserHost.browserToken || "",
      },
      body: JSON.stringify(body),
    });
  } catch {
    setBrowserStatus("the browser stopped answering");
  }
}

async function browserAction(path) {
  const base = browserHost?.browserBase;
  if (!base) return;
  try {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Freeclaude-Token": browserHost.browserToken || "",
      },
      body: "{}",
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
    if (data.url) browserUrl.textContent = data.url;
    if (data.title) browserTitle.textContent = data.title;
  } catch (error) {
    setBrowserStatus(error.message || "the browser action failed");
  }
}

function showBrowser(result) {
  const info = browserInfo(result);
  if (!info) return;
  browserHref = info.url || "";
  browserTitle.textContent = info.title || info.url || "Browser";
  browserUrl.textContent = info.url || "";
  toggleBrowser(true);
}

function toggleBrowser(force) {
  const open = force ?? sidebrowser.hidden;
  sidebrowser.hidden = !open;
  document.body.classList.toggle("browser-open", open);
  if (open) {
    ensureBrowserPanel().catch(() => {});
  } else {
    closeBrowserStream();
  }
}

function flashNote(text) {
  note.textContent = text;
  note.classList.add("warn");
  S.noteAt = Date.now();
  setTimeout(() => {
    if (S.noteAt && Date.now() - S.noteAt >= 4500) {
      note.textContent = "";
      note.classList.remove("warn");
      S.noteAt = 0;
    }
  }, 4600);
}

function runSlash(text) {
  const match = /^\/([a-z][a-z-]*)\s*([\s\S]*)$/i.exec(text);
  if (!match) return false;
  const cmd = match[1].toLowerCase();
  const arg = match[2].trim();
  if (cmd === "btw") {
    if (!arg) { flashNote("Usage: /btw <aside> — a quick question without tools."); return true; }
    send(`By the way — ${arg}`, { tools: false });
    return true;
  }
  if (cmd === "clear" || cmd === "new") { $("newchat").click(); return true; }
  if (cmd === "tools") {
    note.textContent = "Tools are always on.";
    note.classList.remove("warn");
    S.noteAt = Date.now();
    setTimeout(() => { if (S.noteAt) { note.textContent = ""; S.noteAt = 0; } }, 2600);
    return true;
  }
  if (cmd === "model") { modelBtn.click(); return true; }
  if (cmd === "stop") { if (S.busy) stopBtn.click(); return true; }
  if (cmd === "help") {
    flashNote("/btw <aside> · /clear · /tools · /model · /stop");
    return true;
  }
  flashNote(`Unknown command /${cmd}. Try /help.`);
  return true;
}

let puterLoading = null;

function loadPuter() {
  if (window.puter?.ai) return Promise.resolve(window.puter);
  if (puterLoading) return puterLoading;
  puterLoading = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://js.puter.com/v2/";
    script.async = true;
    script.onload = () =>
      window.puter?.ai
        ? resolve(window.puter)
        : reject(new Error("Puter.js loaded but its AI module is missing."));
    script.onerror = () => {
      puterLoading = null;
      reject(new Error("Could not reach Puter. Check the internet connection."));
    };
    document.head.append(script);
  });
  return puterLoading;
}

async function puterSignIn(puter, signal) {
  if (puter.authToken) return puter;
  try {
    if (await puter.auth.isSignedIn()) return puter;
  } catch {
    /* not signed in yet */
  }
  await abortable(puter.auth.signIn(), signal);
  return puter;
}

async function streamPuter(assistant, history, signal) {
  const key = String(S.selection?.family || "");
  const family = S.families.find((row) => row.key === key) || puterFamilies[0];
  const model = family?.model || key.slice(PUTER_PREFIX.length) || "gpt-4o-mini";
  setPending(assistant, "Connecting to Puter");
  const puter = await loadPuter();
  if (!puter.authToken) {
    setPending(assistant, "Sign in to Puter in the window that opened");
    await puterSignIn(puter, signal);
  }
  setPending(assistant, `Thinking on ${family.name}`);
  const messages = (history || []).map((row) => ({
    role: row.role === "assistant" ? "assistant" : "user",
    content: String(row.content || ""),
  }));
  const reply = await abortable(puter.ai.chat(messages, { model, stream: true }), signal);
  if (reply && typeof reply[Symbol.asyncIterator] === "function") {
    for await (const part of reply) {
      if (signal?.aborted) break;
      const piece =
        typeof part === "string"
          ? part
          : part?.text || part?.message?.content || part?.choices?.[0]?.delta?.content || "";
      if (piece) {
        assistant.text += piece;
        schedulePaint(assistant);
      }
    }
  } else {
    assistant.text += reply?.text || reply?.message?.content || reply?.toString?.() || "";
  }
  assistant.meta = {
    lane: "puter",
    laneLabel: "Puter",
    name: family.name,
    mode: "fast",
    context: family.context,
  };
  if (assistant.text) paintMeta(assistant);
}

function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
  }
  return new Promise((resolve, reject) => {
    const stop = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    signal.addEventListener("abort", stop, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", stop);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", stop);
        reject(error);
      },
    );
  });
}

function submit() {
  if (S.busy) return;
  if (laneBooting()) {
    flashNote("The lane is still starting. Give it a few seconds, then send again.");
    return;
  }
  const text = input.value.trim();
  if (!text && !S.attachments.length) return;
  input.value = "";
  autosize();
  if (text.startsWith("/") && runSlash(text)) return;
  send(text);
}

async function send(text, options = {}) {
  const attachments = options.attachments || S.attachments.slice();
  const chatId = S.activeId;
  const messages = S.messages;
  const user = addUser(text, attachments);
  clearAttachments();
  const assistant = addAssistant();
  const stream = { assistant, messages, controller: null, chatId };
  S.live = assistant;
  setBusy(true);
  S.pinned = true;
  setPending(assistant, "Thinking");
  save();

  const payload = {
    lane: S.selection?.lane || "auto",
    family: S.selection?.family || "",
    mode: S.selection?.mode || "",
    tools: true,
    chatId: S.activeId || "",
    messages: S.messages
      .filter(
        (message) =>
          (message.role === "user" || message.role === "assistant") &&
          (message.text.trim() || message.attachments?.length)
      )
      .map((message) => {
        const row = { role: message.role, content: message.text };
        if (message.role === "user" && message.attachments?.length) {
          row.attachments = message.attachments.map((item) => ({
            id: item.id,
            name: item.name,
            type: item.type,
            size: item.size,
          }));
        }
        return row;
      }),
  };

  const controller = new AbortController();
  stream.controller = controller;
  S.controller = controller;
  S.streams.set(chatId, stream);
  let sawText = false;

  try {
    if (payload.lane === "slash" || String(payload.family).startsWith(SLASH_PREFIX)) {
      const family = S.families.find((row) => row.key === payload.family) || slashFamilies[0];
      if (attachments.length) setPending(assistant, "Reading attachments");
      setPending(assistant, `Thinking on ${family?.name || "slashmodel"}`);
      const history = await extractBlocks(payload.messages).catch(() => payload.messages);
      await window.SlashProvider.stream(
        assistant,
        history,
        controller.signal,
        (piece) => {
          assistant.text += piece;
          schedulePaint(assistant);
        },
        family,
      );
      assistant.meta = {
        lane: "slash",
        laneLabel: "slashmodel",
        name: family?.name || "slashmodel",
        mode: "fast",
        context: family?.context || 0,
      };
      if (assistant.text) paintMeta(assistant);
      return;
    }

    if (payload.lane === "cbai" || String(payload.family).startsWith(CBAI_PREFIX)) {
      const family = S.families.find((row) => row.key === payload.family) || cbaiFamilies[0];
      if (attachments.length) setPending(assistant, "Reading attachments");
      setPending(assistant, `Thinking on ${family?.name || "CodeByAI"}`);
      const history = await extractBlocks(payload.messages).catch(() => payload.messages);
      await window.CbaiProvider.stream(
        assistant,
        history,
        controller.signal,
        (piece) => {
          assistant.text += piece;
          schedulePaint(assistant);
        },
        family,
      );
      assistant.meta = {
        lane: "cbai",
        laneLabel: "CodeByAI",
        name: family?.name || "CodeByAI",
        mode: "fast",
        context: family?.context || 0,
      };
      if (assistant.text) paintMeta(assistant);
      return;
    }

    if (payload.lane === "puter" || String(payload.family).startsWith(PUTER_PREFIX)) {
      if (attachments.length) setPending(assistant, "Reading attachments");
      const history = await extractBlocks(payload.messages);
      await streamPuter(assistant, history, controller.signal);
      sawText = Boolean(assistant.text);
      return;
    }

    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!response.ok || !response.body) {
      let detail = {};
      try { detail = await response.json(); } catch { /* not json */ }
      throw Object.assign(new Error("request failed"), detail.error || { message: `HTTP ${response.status}` });
    }

    const reader = response.body.getReader();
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
        const result = handleEvent(assistant, chunk);
        touchStream(stream);
        if (result === "stop") { await reader.cancel().catch(() => {}); return; }
        if (result === "text") sawText = true;
      }
    }
  } catch (error) {
    if (error.name === "AbortError") {
      if (!assistant.text) assistant.text = "_(stopped)_";
      if (assistant._el) assistant._el.content.innerHTML = renderMarkdown(assistant.text);
      assistant.meta = assistant.meta || {};
    } else {
      const offline = S.network && S.network.online === false;
      assistant.error = {
        title:
          error.title ||
          (error.code === "network_down"
            ? "This PC is offline"
            : error.code === "proxy_required"
              ? "No proxy for this lane"
              : error.code === "model_unavailable"
                ? "That model is unavailable"
                : error.code === "model_premium"
                  ? "That model needs Premium"
                  : error.code === "insufficient_funds"
                  ? "Puter credits are used up"
                  : error.code === "upstream_timeout"
                    ? "Puter took too long"
                    : error.code === "lane_down"
                ? "The lane is not running"
                : error.code === "lane_starting"
                ? "The lane is still starting"
                : offline
                  ? "This PC is offline"
                  : "The request did not finish"),
        message: error.message || String(error),
        hint:
          error.hint ||
          (payload.lane === "puter" || String(payload.family).startsWith(PUTER_PREFIX)
            ? "Puter signs in once and uses that account's credits."
            : offline
              ? `${S.network.detail}. Reconnect, then retry.`
              : ""),
        code: error.code || (offline ? "network_down" : "request_failed"),
        status: error.status || 0,
        lane: payload.lane !== "auto" ? payload.lane : "",
      };
      if (!assistant.text) setPending(assistant, null);
      showError(assistant, assistant.error);
    }
  } finally {
    if (S.streams.get(chatId) === stream) S.streams.delete(chatId);
    assistant.live = false;
    if (!assistant.text && !assistant.error && !sawText) {
      assistant.error = { title: "Empty answer", message: "The lane finished without sending any text.", hint: "Try again, or pick another model.", code: "empty" };
    }
    persistChat(chatId, messages);
    if (chatId === S.activeId) {
      S.controller = null;
      S.live = null;
      paintAvatar(assistant);
      setBusy(false);
      setPending(assistant, null);
      finishReasoning(assistant);
      if (assistant.error && !assistant.text) showError(assistant, assistant.error);
      if (assistant.text) paintMeta(assistant);
      scrollToBottom();
      refreshState();
    } else {
      paintLanes();
      if (!stream.doomed) {
        note.textContent = "A reply finished in another chat.";
        note.classList.remove("warn");
        S.noteAt = Date.now();
        setTimeout(() => {
          if (S.noteAt) {
            note.textContent = "";
            S.noteAt = 0;
          }
        }, 3500);
      }
    }
    save();
  }
}

function handleEvent(assistant, chunk) {
  let event = "message";
  const data = [];
  for (const line of chunk.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  if (!data.length) return null;
  const raw = data.join("\n");
  if (raw === "[DONE]") return "stop";

  let payload;
  try { payload = JSON.parse(raw); } catch { return null; }

  if (event === "meta") {
    assistant.meta = { lane: payload.lane, laneLabel: payload.laneLabel, name: payload.name, mode: payload.mode, context: payload.context };
    setPending(assistant, `Thinking on ${payload.laneLabel || "the lane"}`);
    return null;
  }
  if (event === "retry") {
    note.textContent = payload.note || "Rotated to another account.";
    note.classList.add("warn");
    S.noteAt = Date.now();
    setTimeout(() => { note.textContent = ""; note.classList.remove("warn"); S.noteAt = 0; }, 4000);
    return null;
  }
  if (event === "notice") {
    note.textContent = payload.message || "";
    note.classList.remove("warn");
    S.noteAt = Date.now();
    setTimeout(() => { note.textContent = ""; S.noteAt = 0; }, 5000);
    return null;
  }
  if (payload.notice) {
    const info = payload.notice;
    const text = info.message || "Rotating IP\u2026";
    note.textContent = text;
    note.classList.toggle("warn", info.state === "rotating");
    S.noteAt = Date.now();
    setPending(assistant, info.state === "rotating" ? "Rotating IP" : text);
    const wait = info.state === "rotating" ? 8000 : 5200;
    setTimeout(() => {
      if (S.noteAt && Date.now() - S.noteAt >= wait - 200) {
        note.textContent = "";
        note.classList.remove("warn");
        S.noteAt = 0;
      }
    }, wait);
    return null;
  }
  if (event === "approval") {
    const row = toolRow(assistant, payload.call || payload.id);
    Object.assign(row, {
      approvalId: payload.id,
      name: payload.name || "tool",
      args: payload.args || {},
      summary: payload.summary || "",
      reason: payload.reason || "",
      risk: payload.risk || "",
      state: "approval",
    });
    paintTools(assistant);
    setPending(assistant, "Waiting for your approval");
    follow();
    return null;
  }
  if (event === "tool_start") {
    const row = toolRow(assistant, payload.id);
    Object.assign(row, {
      name: payload.name || row.name || "tool",
      args: payload.args || row.args || {},
      summary: payload.summary || row.summary || "",
      state: "running",
    });
    paintTools(assistant);
    setPending(assistant, `${payload.name || "Tool"} is running`);
    follow();
    return null;
  }
  if (event === "tool") {
    const row = toolRow(assistant, payload.id);
    Object.assign(row, {
      name: payload.name || row.name || "tool",
      args: payload.args || row.args || {},
      summary: payload.summary || row.summary || "",
      state: payload.denied ? "denied" : payload.ok ? "ok" : "failed",
      result: payload.name === "browser" ? cleanBrowser(payload.result) : payload.result || "",
    });
    if (payload.name === "browser" && payload.ok) showBrowser(payload.result);
    paintTools(assistant);
    setPending(assistant, "Thinking");
    follow();
    return null;
  }
  if (event === "error") {
    assistant.error = {
      title:
        payload.code === "network_down"
          ? "This PC is offline"
          : payload.code === "lane_down"
            ? "The lane is not running"
            : "The lane could not answer",
      message: payload.message || "No response.",
      hint: payload.hint || "",
      code: payload.code || "upstream_error",
      status: payload.status || 0,
      lane: payload.lane || (S.selection?.lane !== "auto" ? S.selection?.lane : ""),
    };
    setPending(assistant, null);
    showError(assistant, assistant.error);
    return "stop";
  }
  if (event === "done") {
    assistant.meta = Object.assign({}, assistant.meta, {
      account: payload.account || "",
      usage: payload.usage || {},
      ms: payload.ms || 0,
      retries: payload.retries || 0,
    });
    paintMeta(assistant);
    return "stop";
  }

  if (payload.error) {
    assistant.error = {
      title: "The lane stopped mid-answer",
      message: payload.error.message || "The stream ended with an error.",
      hint: "The partial answer is kept. Retry to start it again.",
      code: payload.error.code || "stream_error",
    };
    showError(assistant, assistant.error);
    return "stop";
  }

  const delta = payload.choices?.[0]?.delta || {};
  if (delta.reasoning_content) appendReasoning(assistant, delta.reasoning_content);
  if (delta.content) {
    if (!assistant.text) setPending(assistant, null);
    appendText(assistant, delta.content);
    return "text";
  }
  return null;
}

/* ------------------------------------------------------------------ picker */

function paintLanes() {
  const wrap = $("lanes");
  wrap.innerHTML = "";

  const group = document.createElement("div");
  group.className = "chat-group";
  const label = document.createElement("div");
  label.className = "chat-group-label";
  label.textContent =
    themeName === "kimi" ? "Workspaces" : themeName === "codex" ? "Projects" : "Lanes";
  group.append(label);

  for (const lane of S.lanes) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "chat-item lane-pill";
    if (S.pickerLane === lane.id && !picker.hidden) button.classList.add("active");
    const noAccounts = lane.id === "infinall" && Number(lane.accounts) === 0;
    const detail = lane.id === "puter"
      ? lane.note || "browser"
      : lane.serversDown
      ? "servers down"
      : noAccounts
      ? "no accounts"
      : String(lane.state || "") === "starting"
      ? "starting\u2026"
      : String(lane.state || "") === "stopping"
      ? "stopping\u2026"
      : lane.up
      ? `${lane.accounts === null || lane.accounts === undefined ? "running" : `${lane.accounts} account${lane.accounts === 1 ? "" : "s"}`}${lane.failing ? `, ${lane.failing} failing` : ""}`
      : lane.note || "not running";
    button.title = lane.id === "infinall"
      ? lane.serversDown
        ? lane.disabledReason || "Infinall servers are down."
        : "Open the Infinall control panel"
      : `${lane.label} · ${detail}`;
    button.innerHTML =
      `<span class="chat-item-main"><span class="dot ${laneState(lane)}"></span>` +
      `<span class="chat-item-title">${esc(lane.label)}</span></span>` +
      `<span class="lane-count">${esc(detail)}</span>`;
    button.addEventListener("click", () => {
      if (lane.id === "infinall") {
        window.FreeclaudeLauncher?.open("infinall");
        return;
      }
      S.pickerLane = lane.id;
      openPicker(lane.id);
    });
    group.append(button);
  }

  wrap.append(group, chatsPanel());
  paintThemeChrome();
}

/* The three shell themes carry real chrome, not just colour: a Codex project
   header, Kimi session tabs and an Antigravity rail. Keep their small labels
   in sync with the same chat state the rest of the app uses. */
function paintThemeChrome() {
  const projectName = S.projects[0]?.name || "Workspace";
  const projectNameEl = $("cx-project-name");
  if (projectNameEl) projectNameEl.textContent = projectName;
  const projectCount = $("cx-project-count");
  if (projectCount) projectCount.textContent = String(S.chats.length);
  const agModel = $("ag-status-model");
  if (agModel) {
    const selection = S.selection;
    agModel.textContent = selection
      ? `${selection.lane === "auto" ? "Auto" : laneLabel(selection.lane)} · ${selection.name}`
      : "freeclaude";
  }
  for (const tab of document.querySelectorAll(".km-tab")) {
    const on = tab.dataset.km === (S.kmTab || "open");
    tab.classList.toggle("is-on", on);
    tab.setAttribute("aria-selected", on ? "true" : "false");
  }
}

function wireThemeChrome() {
  $("tt-codex-add")?.addEventListener("click", async () => {
    const name = await fcPrompt("New project", {
      message: "Give this project a name.",
      placeholder: "Project name",
      maxlength: 60,
    });
    if (name !== null) createProject(name);
  });

  for (const tab of document.querySelectorAll(".km-tab")) {
    tab.addEventListener("click", () => {
      S.kmTab = tab.dataset.km || "open";
      paintLanes();
    });
  }

  for (const item of document.querySelectorAll(".ag-item")) {
    item.addEventListener("click", () => {
      const view = item.dataset.ag;
      if (view === "files") {
        $("browser-top")?.click();
        return;
      }
      if (view === "control") {
        $("control")?.click();
        return;
      }
      for (const other of document.querySelectorAll(".ag-item")) {
        other.classList.toggle("is-on", other === item);
      }
      input.focus();
    });
  }
}

const FOLDER = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>`;
const PLUS = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`;
const FOLDER_PLUS = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M12 11.5v5M9.5 14h5"/></svg>`;
const TRASH = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9.5 7V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7M6.5 7l.8 12.1a1.4 1.4 0 0 0 1.4 1.3h6.6a1.4 1.4 0 0 0 1.4-1.3L17.5 7"/></svg>`;
const PENCIL = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 19.5l4.2-1 10-10a2 2 0 0 0-2.8-2.8l-10 10z"/></svg>`;

function miniBtn(html, title) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "mini-btn";
  button.title = title;
  button.innerHTML = html;
  return button;
}

function chatRow(chat, child) {
  const row = document.createElement("div");
  row.className = "chat-item" + (child ? " is-child" : "") + (chat.id === S.activeId ? " is-active" : "");
  const preview = chatPreview(chat);
  row.innerHTML =
    `<span class="chat-item-main"><span class="chat-item-title"><span>${esc(chat.title || "New chat")}</span></span>` +
    (preview ? `<span class="chat-item-preview">${esc(preview)}</span>` : "") +
    `</span>`;
  const del = document.createElement("button");
  del.type = "button";
  del.className = "chat-delete";
  del.title = "Delete this chat";
  del.innerHTML = TRASH;
  del.addEventListener("click", (event) => {
    event.stopPropagation();
    deleteChat(chat.id);
  });
  row.append(del);
  row.addEventListener("click", () => openChat(chat.id));
  return row;
}

function chatPreview(chat) {
  const rows = chat.messages || [];
  const last = [...rows].reverse().find((row) => (row.text || "").trim());
  let text = (last?.text || "").trim();
  if (!text) return "";
  if (/^!\[[^\]]*\]\([^)]*\)$/.test(text)) return "Image";
  text = text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "Image")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 64 ? `${text.slice(0, 63)}\u2026` : text;
}

function projectNode(project) {
  const children = S.chats.filter((chat) => chat.projectId === project.id);
  const node = document.createElement("div");
  node.className = "project-node";
  const item = document.createElement("div");
  const activeHere = activeChat()?.projectId === project.id;
  item.className = "project-item" + (activeHere ? " is-active" : "");
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "project-toggle";
  toggle.innerHTML =
    `<span class="project-folder">${FOLDER}</span>` +
    `<span class="project-name">${esc(project.name)}</span>` +
    `<span class="project-count">${children.length}</span>`;
  toggle.title = S.collapsed[project.id] ? "Expand project" : "Collapse project";
  toggle.addEventListener("click", () => {
    S.collapsed[project.id] = !S.collapsed[project.id];
    try {
      localStorage.setItem("freeclaude.collapsed", JSON.stringify(S.collapsed));
    } catch { /* blocked */ }
    paintLanes();
  });
  const actions = document.createElement("div");
  actions.className = "project-actions";
  const rename = miniBtn(PENCIL, "Rename project");
  rename.addEventListener("click", (event) => {
    event.stopPropagation();
    beginRename(project, item);
  });
  const remove = miniBtn(TRASH, "Delete project (chats are kept)");
  remove.addEventListener("click", (event) => {
    event.stopPropagation();
    deleteProject(project.id);
  });
  actions.append(rename, remove);
  item.append(toggle, actions);
  node.append(item);

  if (!S.collapsed[project.id]) {
    if (!children.length) {
      const empty = document.createElement("div");
      empty.className = "project-empty";
      empty.textContent = "No chats yet. New chats opened here start inside this project.";
      node.append(empty);
      const create = document.createElement("button");
      create.type = "button";
      create.className = "chat-item is-child";
      create.innerHTML = `<span class="chat-item-main"><span class="chat-item-title"><span>New chat in ${esc(project.name)}</span></span></span>`;
      create.addEventListener("click", () => newChat(project.id));
      node.append(create);
    } else {
      for (const chat of children) node.append(chatRow(chat, true));
    }
  }
  return node;
}

function beginRename(project, item) {
  const name = item.querySelector(".project-name");
  if (!name) return;
  const input = document.createElement("input");
  input.className = "project-rename";
  input.value = project.name;
  name.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (keep) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    if (keep && value) project.name = value.slice(0, 60);
    save();
    paintLanes();
  };
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); finish(true); }
    if (event.key === "Escape") { event.preventDefault(); finish(false); }
  });
  input.addEventListener("blur", () => finish(true));
}

function chatsPanel() {
  const group = document.createElement("div");
  group.className = "chat-group";
  const kimi = themeName === "kimi";
  const head = document.createElement("div");
  head.className = "projects-head";
  const groupLabel =
    themeName === "kimi" ? "Sessions" : themeName === "codex" ? "Threads" : "Chats";
  head.innerHTML = `<div class="chat-group-label">${groupLabel}</div>`;
  const tools = document.createElement("div");
  tools.className = "projects-tools";
  const addChat = miniBtn(PLUS, "New chat");
  addChat.addEventListener("click", () => newChat());
  const addProject = miniBtn(FOLDER_PLUS, "New project");
  addProject.addEventListener("click", async () => {
    const name = await fcPrompt("New project", {
      message: "Give this project a name.",
      placeholder: "Project name",
      maxlength: 60,
    });
    if (name !== null) createProject(name);
  });
  tools.append(addChat, addProject);
  head.append(tools);
  group.append(head);

  // Kimi's sidebar is a session list with Open / Done / Workspaces tabs, not
  // a project tree. The tabs filter the same stored chats.
  if (kimi) {
    const tab = S.kmTab || "open";
    if (tab === "workspaces") {
      for (const project of S.projects) group.append(projectNode(project));
      if (!S.projects.length) {
        const empty = document.createElement("div");
        empty.className = "sidebar-empty";
        empty.textContent = "No workspaces yet. Add one to group sessions.";
        group.append(empty);
      }
      return group;
    }
    const rows = S.chats.filter((chat) => {
      const hasMessages = (chat.messages || []).length > 0;
      return tab === "done" ? !hasMessages : true;
    });
    for (const chat of rows) group.append(chatRow(chat, false));
    if (!rows.length) {
      const empty = document.createElement("div");
      empty.className = "sidebar-empty";
      empty.textContent =
        tab === "done" ? "No finished sessions yet." : "No open sessions yet. Start a chat.";
      group.append(empty);
    }
    return group;
  }

  for (const project of S.projects) group.append(projectNode(project));

  const loose = S.chats.filter(
    (chat) => !chat.projectId || !S.projects.some((project) => project.id === chat.projectId)
  );
  for (const chat of loose) group.append(chatRow(chat, false));
  if (!S.chats.length) {
    const empty = document.createElement("div");
    empty.className = "sidebar-empty";
    empty.textContent = "No chats yet. Start typing, or make a project to group them.";
    group.append(empty);
  }
  return group;
}


function paintModeToggle() {
  if (!modeToggle) return;
  const selection = S.selection;
  const family = selection && S.families.find((row) => row.key === selection.family);
  const usable = family && family.modeList && family.modeList.length > 1;
  const onCapriole = family && (selection.lane === "capriole" || family.lanes.includes("capriole"));
  if (!usable || !onCapriole) {
    modeToggle.hidden = true;
    return;
  }
  const thinking = selection.mode === "thinking";
  const other = thinking ? "fast" : "thinking";
  const blocked = family.modes?.[other]?.available === false;
  modeToggle.hidden = false;
  modeToggle.disabled = blocked;
  modeToggle.classList.toggle("is-thinking", thinking);
  modeToggle.querySelector(".mode-toggle-label").textContent = cap(selection.mode);
  modeToggle.title = blocked
    ? `No ${other} model for ${family.name} right now.`
    : `Switch to ${other}`;
}

function switchMode() {
  const selection = S.selection;
  if (!selection || !modeToggle || modeToggle.hidden) return;
  const family = S.families.find((row) => row.key === selection.family);
  if (!family) return;
  const next = selection.mode === "thinking" ? "fast" : "thinking";
  const slot = family.modes?.[next];
  if (!slot || slot.available === false) {
    flashNote(`No ${next} model for ${family.name} on this route.`);
    return;
  }
  selection.mode = next;
  selection.context = slot.context || family.context || 0;
  save();
  paintChip();
  flashNote(`${family.name}: ${next} mode.`);
}

function paintChip() {
  paintMemory();
  const chipLane = $("chip-lane");
  const chipModel = $("chip-model");
  const dot = $("chip-dot");
  const topDot = $("top-dot");
  const topLane = $("top-lane");
  const topModel = $("top-model");
  const emptyDot = $("empty-dot");
  const emptyLanes = $("empty-lanes");

  const bridgeLanes = S.lanes.filter((lane) => lane.id !== "puter");
  const lanesUp = bridgeLanes.filter((lane) => laneState(lane) === "ok").length;
  const bridgeModels = S.families.filter(
    (family) => !String(family.key).startsWith(PUTER_PREFIX),
  ).length;
  if (emptyLanes) {
    emptyLanes.textContent = bridgeModels
      ? `${lanesUp} of ${bridgeLanes.length} lanes healthy · ${bridgeModels} models`
      : "No models yet — open the control center and create a GPTree or CodeByAI account.";
  }
  if (emptyDot) {
    emptyDot.className = `dot ${lanesUp === bridgeLanes.length && lanesUp ? "ok" : lanesUp ? "warn" : "bad"}`;
  }

  if (!S.selection) {
    // A fresh install has no account yet, so the catalogue is empty rather
    // than slow. Say so instead of spinning on "Loading" forever.
    const none = !S.families.length;
    chipLane.textContent = "Auto";
    chipModel.textContent = none ? "No models yet" : "Loading models…";
    dot.className = `dot ${none ? "bad" : "warn"}`;
    topLane.textContent = "Auto";
    topModel.textContent = none ? "No models yet" : "Loading models…";
    topDot.className = `dot ${none ? "bad" : "warn"}`;
    if (modeToggle) modeToggle.hidden = true;
    if (S.selection?.lane === "infinall" && Date.now() - S.memory.at > 300000) refreshMemory();
    return;
  }
  const selection = S.selection;
  const modeText = selection.modeList && selection.modeList.length > 1 ? ` · ${cap(selection.mode)}` : "";
  chipLane.textContent = selection.lane === "auto" ? "Auto" : laneLabel(selection.lane);
  chipModel.textContent = `${selection.name}${modeText}`;
  topLane.textContent = chipLane.textContent;
  topModel.textContent = `${selection.name}${modeText}`;

  const family = S.families.find((row) => row.key === selection.family);
  const offered = (family?.lanes || []).map((id) => S.lanes.find((row) => row.id === id)).filter(Boolean);
  const rank = { ok: 0, warn: 1, bad: 2 };
  const lane =
    selection.lane !== "auto"
      ? S.lanes.find((row) => row.id === selection.lane)
      : [...offered].sort((a, b) => rank[laneState(a)] - rank[laneState(b)])[0];
  const state = laneState(lane);
  dot.className = `dot ${state}`;
  topDot.className = `dot ${state}`;
  paintModeToggle();

  const tokens = estimateTokens();
  if (selection.context && tokens > selection.context) {
    note.textContent = `This thread (~${compact(tokens)} tokens) is longer than ${selection.name}'s ${contextLabel(selection.context)}.`;
    note.classList.add("warn");
    S.noteAt = 0;
  } else if (Date.now() - S.noteAt >= 5000) {
    note.textContent = "";
    note.classList.remove("warn");
  }

  modelBtn.title = [selection.name, contextLabel(selection.context)].filter(Boolean).join(" · ");
  if (S.selection?.lane === "infinall" && Date.now() - S.memory.at > 300000) refreshMemory();
  paintMemory();
}

function renderPickerLanes() {
  pickerLanes.innerHTML = "";
  const options = [{ id: "auto", label: "Auto" }, ...S.lanes.map((lane) => ({ id: lane.id, label: lane.label, lane }))];
  for (const option of options) {
    const button = document.createElement("button");
    button.type = "button";
    button.role = "tab";
    if (S.pickerLane === option.id) button.classList.add("active");
    button.innerHTML = option.lane
      ? `<span class="dot ${laneState(option.lane)}"></span>${esc(option.label)}`
      : `${esc(option.label)}`;
    button.title = option.id === "auto" ? "Let the healthiest lane serve the model" : "";
    button.addEventListener("click", () => {
      S.pickerLane = option.id;
      renderPickerLanes();
      renderPicker();
    });
    pickerLanes.append(button);
  }
}

function matches(family, query) {
  if (!query) return true;
  const haystack = `${family.name} ${family.provider} ${family.description || ""} ${family.lanes.join(" ")}`.toLowerCase();
  return query.split(/\s+/).every((word) => haystack.includes(word));
}

function renderPicker() {
  const query = search.value.trim().toLowerCase();
  const tokens = estimateTokens();
  const rows = S.families.filter((family) => {
    if (S.pickerLane !== "auto" && !family.lanes.includes(S.pickerLane)) return false;
    return matches(family, query);
  });
  // A family can be served by two lanes. When the picker is pinned to one
  // lane, judge it by that lane's candidates only, so an Infinall copy of a
  // model that Capriole also serves still reads as unavailable here.
  const laneId = S.pickerLane !== "auto" ? S.pickerLane : "";
  const laneDown = laneId ? S.lanes.find((row) => row.id === laneId)?.serversDown : false;
  const laneReason = laneId
    ? S.lanes.find((row) => row.id === laneId)?.disabledReason || ""
    : "";
  const isDownForLane = (family) => {
    if (!laneId) return family.available === false;
    const candidates = family.modeList
      .flatMap((mode) => family.modes?.[mode]?.candidates || [])
      .filter((row) => row.lane === laneId);
    if (!candidates.length) return family.available === false || Boolean(laneDown);
    return candidates.every((row) => row.available === false);
  };
  // A family can be usable through one lane and unavailable through another.
  // Keep the failing lane's own sentence (Premium tier, lane disabled, ...)
  // instead of the generic line, so a pinned tab explains the real reason.
  const reasonForLane = (family) => {
    const candidates = family.modeList
      .flatMap((mode) => family.modes?.[mode]?.candidates || [])
      .filter((row) => !laneId || row.lane === laneId);
    return String(candidates.find((row) => row.available === false && row.reason)?.reason || "");
  };

  // Theme-aware order: the brand behind the active theme floats up, then
  // featured families, then the alphabetical order the server sent.
  rows.sort(
    (a, b) =>
      themeBrandRank(a) - themeBrandRank(b) ||
      (b.featured ? 1 : 0) - (a.featured ? 1 : 0) ||
      a.name.localeCompare(b.name),
  );

  pickerList.innerHTML = "";
  if (!rows.length) {
    const blank = document.createElement("div");
    blank.className = "picker-empty";
    blank.textContent = S.families.length
      ? "No model matches that."
      : S.network && S.network.online === false
        ? "No lane answered, and this PC has no internet."
        : "No lane answered. Start one in the control center.";
    pickerList.append(blank);
    pickerCount.textContent = "";
    return;
  }

  const currentKey = S.selection?.family;
  // The Puter catalogue is large; a lane view or a search shows every match,
  // while the mixed Auto view stays short.
  const visible = S.pickerLane === "puter" || query ? rows : rows.slice(0, 120);
  for (const family of visible) {
    const unavailable = family.available === false || isDownForLane(family);
    const row = document.createElement("div");
    row.className = "family";
    if (family.key === currentKey) row.classList.add("current");
    if (unavailable) row.classList.add("down");
    const tight = family.context && tokens > family.context;
    if (tight) row.classList.add("tight");

    const downReason = (isDownForLane(family) && (laneReason || reasonForLane(family))) || family.reason || "The lane reports this model as unavailable right now.";
    const meta = [family.provider, contextLabel(family.context)].filter(Boolean);
    if (family.modeList.length === 1) meta.push(family.modeList[0]);
    if (tight) meta.push(`<span class="tight-note">thread is longer</span>`);
    if (unavailable && downReason) meta.push(downReason);

    const main = document.createElement("div");
    main.className = "f-main";
    const flag = unavailable ? `<span class="f-flag">unavailable</span>` : "";
    main.innerHTML = `<div class="f-name">${esc(family.name)}${flag}</div><div class="f-meta">${meta.map((part) => (part.startsWith("<span") ? part : esc(part))).join(" · ")}</div>`;

    const modes = document.createElement("div");
    modes.className = "f-modes";
    if (family.modeList.length > 1) {
      for (const mode of family.modeList) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = cap(mode);
        if (S.selection && S.selection.family === family.key && S.selection.mode === mode) button.classList.add("on");
        if (unavailable || family.modes?.[mode]?.available === false) {
          button.classList.add("down");
          button.disabled = true;
          button.title = downReason;
        }
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          choose(family, mode);
        });
        modes.append(button);
      }
    }
    row.append(main, modes);
    row.title = unavailable ? downReason : "";
    row.addEventListener("click", () => {
      if (unavailable) {
        ctxNote.textContent = downReason;
        return;
      }
      const usable = family.modeList.filter((mode) => family.modes?.[mode]?.available !== false);
      if (!usable.length) {
        ctxNote.textContent = family.reason || "That model is unavailable right now. Pick another, or check it again on the lane dashboard.";
        return;
      }
      const preferred = usable.includes(S.selection?.mode) ? S.selection.mode : usable[0];
      choose(family, preferred);
    });
    pickerList.append(row);
  }

  pickerCount.textContent =
    visible.length < rows.length
      ? `${visible.length} of ${rows.length} models`
      : `${rows.length} ${rows.length === 1 ? "model" : "models"}`;
  if (S.pickerLane !== "auto") {
    const lane = S.lanes.find((row) => row.id === S.pickerLane);
    ctxNote.textContent = lane
      ? lane.serversDown
        ? lane.disabledReason || "This lane's servers are down right now."
        : `${lane.label}: ${lane.up ? "running" : "not running"}${lane.accounts !== null && lane.accounts !== undefined ? ` · ${lane.accounts} accounts` : ""}`
      : "Pick a family, then fast or thinking.";
  } else {
    const themed = themeName === "claude" ? "" : ` ${themeLabel()} models are listed first.`;
    ctxNote.textContent = `Auto picks the healthiest lane that has the model.${themed}`;
  }
}

function choose(family, mode) {
  const slot = family.modes[mode];
  const candidates = slot?.candidates;
  // Bridge lanes publish candidate lists; CodeByAI families are built in
  // cbai.js without one, so fall back to the family's lane list. Otherwise
  // picking from the CodeByAI tab silently saved "auto".
  const offered = Array.isArray(candidates) && candidates.length
    ? candidates.some((row) => row.lane === S.pickerLane && row.available !== false)
    : (family.lanes || []).includes(S.pickerLane) && family.available !== false;
  const puterOnly = family.lanes?.length === 1 && family.lanes[0] === "puter";
  // A family shared with CodeByAI may be selectable only through it. Auto must
  // pick the bridge in that case; /api/chat has no CodeByAI lane to fall back on.
  const cbaiReady =
    Boolean(family.cbaiModel) &&
    (Array.isArray(candidates) && candidates.length
      ? candidates.some((row) => row.lane === "cbai" && row.available !== false)
      : family.available !== false);
  const serverReady =
    Array.isArray(candidates) && candidates.length
      ? candidates.some((row) => row.lane !== "cbai" && row.available !== false)
      : (family.lanes || []).some((id) => id !== "cbai") && family.available !== false;
  const lane = puterOnly
    ? "puter"
    : S.pickerLane !== "auto" && offered
      ? S.pickerLane
      : cbaiReady && !serverReady
        ? "cbai"
        : "auto";
  S.selection = {
    lane,
    family: family.key,
    mode,
    name: family.name,
    provider: family.provider,
    context: slot?.context || family.context || 0,
    modeList: family.modeList,
  };
  save();
  paintChip();
  if (S.selection.context && !note.classList.contains("warn")) {
    note.textContent = `${family.name} · ${contextLabel(S.selection.context)}`;
    note.classList.remove("warn");
    S.noteAt = Date.now();
    setTimeout(() => {
      if (S.noteAt && Date.now() - S.noteAt >= 3900) {
        note.textContent = "";
        S.noteAt = 0;
      }
    }, 4000);
  }
  closePicker();
}

function openPicker(lane) {
  if (lane) S.pickerLane = lane;
  else S.pickerLane = S.selection?.lane || "auto";
  search.value = "";
  renderPickerLanes();
  renderPicker();
  picker.hidden = false;
  $("chip").classList.add("chip-open");
  modelBtn.setAttribute("aria-expanded", "true");
  paintLanes();
  requestAnimationFrame(() => search.focus());
}

function closePicker() {
  picker.hidden = true;
  $("chip").classList.remove("chip-open");
  modelBtn.setAttribute("aria-expanded", "false");
  paintLanes();
}

modelBtn.addEventListener("click", () => (picker.hidden ? openPicker() : closePicker()));
$("model-top").addEventListener("click", () => (picker.hidden ? openPicker() : closePicker()));
if (modeToggle) modeToggle.addEventListener("click", switchMode);
search.addEventListener("input", renderPicker);

document.addEventListener("mousedown", (event) => {
  if (picker.hidden) return;
  if (picker.contains(event.target) || modelBtn.contains(event.target)) return;
  if (event.target.closest("#model-top")) return;
  closePicker();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !picker.hidden) { closePicker(); input.focus(); }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    picker.hidden ? openPicker() : closePicker();
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "n") {
    event.preventDefault();
    $("newchat").click();
  }
});

/* ------------------------------------------------------------------ state */

function paintNetwork(net) {
  const banner = $("netbanner");
  if (!net || net.online !== false) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  $("net-title").textContent =
    net.kind === "no-link" ? "No internet connection" : "Connected, but nothing answers";
  $("net-detail").textContent =
    `${cap(net.detail || "no network connection")}. The lanes and their ports are fine \u2014 nothing can reach the internet until this is back.`;
}

function infinallPort() {
  return Number(S.lanes.find((lane) => lane.id === "infinall")?.port) || 8794;
}

function paintMemory() {
  const button = $("memory");
  if (!button) return;
  const shows = S.selection?.lane === "infinall";
  button.hidden = !shows;
  if (!shows) return;
  const memory = S.memory;
  // Never gate the switch on a status read. Infinall can rate-limit the memory
  // route while chat is fine, and a disabled pill there is worse than a guess.
  button.disabled = Boolean(memory.busy || memory.loading);
  button.setAttribute("aria-pressed", memory.enabled ? "true" : "false");
  button.classList.toggle("off", !memory.enabled);
  button.title = memory.busy
    ? "Updating Infinall memory\u2026"
    : memory.loading
      ? "Checking Infinall memory\u2026"
      : memory.enabled
        ? `Infinall memory is on${memory.memories ? ` (${memory.memories} saved)` : ""}. Click to stop remembering.`
        : "Infinall memory is off. Click to let it remember useful details.";
}

function saveMemoryState() {
  try {
    localStorage.setItem(
      MEMORY_KEY,
      JSON.stringify({ enabled: S.memory.enabled, memories: S.memory.memories }),
    );
  } catch {
    /* storage is optional */
  }
}

async function refreshMemory() {
  if (S.selection?.lane !== "infinall") {
    paintMemory();
    return;
  }
  // One request at a time. Overlapping polls made a throttled upstream look
  // permanently unavailable.
  if (S.memory.loading) return;
  S.memory.loading = true;
  S.memory.at = Date.now();
  paintMemory();
  try {
    const response = await fetch(`http://127.0.0.1:${infinallPort()}/memory`, { cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
    S.memory.enabled = Boolean(data.enabled);
    S.memory.memories = Number(data.memories) || 0;
    S.memory.ok = true;
    S.memory.error = "";
    saveMemoryState();
  } catch (error) {
    // Advisory only: keep the remembered state and leave the switch clickable.
    S.memory.error = error?.message || "no answer";
  }
  S.memory.loaded = true;
  S.memory.loading = false;
  paintMemory();
}

$("memory")?.addEventListener("click", async () => {
  if (S.memory.busy || S.memory.loading) return;
  const next = !S.memory.enabled;
  S.memory.busy = true;
  S.memory.enabled = next;
  paintMemory();
  try {
    const response = await fetch(`http://127.0.0.1:${infinallPort()}/memory`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: next }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
    S.memory.enabled = Boolean(data.enabled ?? next);
    S.memory.ok = true;
    S.memory.error = "";
    saveMemoryState();
    note.textContent = S.memory.enabled ? "Infinall memory on." : "Infinall memory off.";
    note.classList.remove("warn");
  } catch (error) {
    S.memory.enabled = !next;
    S.memory.error = error?.message || "no answer";
    note.textContent = `Memory did not change: ${error.message || "no answer"}`;
    note.classList.add("warn");
  } finally {
    S.memory.busy = false;
    S.noteAt = Date.now();
    setTimeout(() => {
      if (S.noteAt) {
        note.textContent = "";
        note.classList.remove("warn");
        S.noteAt = 0;
      }
    }, 4000);
    paintMemory();
  }
});

let lanePollTimer = 0;

function scheduleLanePoll() {
  if (lanePollTimer) return;
  lanePollTimer = setTimeout(() => {
    lanePollTimer = 0;
    refreshState();
  }, 900);
}

async function refreshState() {
  try {
    const response = await fetch("/api/state", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    S.lanes = (data.lanes || []).filter((lane) => lane.id !== "puter" && lane.id !== "capriole");
    S.families = (data.families || []).filter(
      (family) =>
        (family.lanes || []).some((id) => id !== "puter") &&
        !String(family.key).startsWith(PUTER_PREFIX)
    );
    S.network = data.network || null;
    // slashmodel families live in the bridge, not /api/state. Merge them after
    // the server catalogue so a saved slash: pick survives a lane refresh.
    if (window.SlashProvider) {
      syncSlashFamilies(false);
    }
    if (window.CbaiProvider) {
      syncCbaiFamilies(false);
    }
    paintNetwork(S.network);
    paintLanes();
    // A saved selection can outlive the catalogue it came from (an old Puter
    // pick, or a model the lane dropped). Do not send a family the lane no
    // longer offers; pick a fresh default instead.
    const chosen = S.selection
      ? S.families.find((family) => family.key === S.selection.family)
      : null;
    const selectedLane = S.selection?.lane && S.selection.lane !== "auto"
      ? S.lanes.find((lane) => lane.id === S.selection.lane)
      : null;
    if (
      !chosen ||
      S.selection?.lane === "puter" ||
      chosen.available === false ||
      selectedLane?.serversDown
    ) {
      S.selection = null;
    }
    if (!S.selection) pickDefault();
    paintChip();
    updateSendState();
    if (laneBooting()) scheduleLanePoll();
    if (!picker.hidden) { renderPickerLanes(); renderPicker(); }
  } catch {
    note.textContent = window.FREECLAUDE_PREVIEW
      ? "Preview data: the local bridge is not attached."
      : "The chat server is not answering.";
    note.classList.add("warn");
  }
}

function pickDefault() {
  const usable = S.families.filter((family) => family.available !== false);
  const pooled = usable.length ? usable : S.families;
  // The default seat belongs to a lane that is actually configured, so a fresh
  // window does not open on a family no lane can serve.
  const keyed = pooled.filter((family) => (family.lanes || []).some((id) => id !== "capriole"));
  const field = keyed.length ? keyed : pooled;
  const ranked = [...field].sort((a, b) => themeBrandRank(a) - themeBrandRank(b));
  const themed = ranked[0] && themeBrandRank(ranked[0]) < 999 ? ranked[0] : null;
  const preferred = themed || field.find((family) => family.featured) || field[0];
  if (!preferred) return;
  const mode = preferred.modeList.includes("fast") ? "fast" : preferred.modeList[0];
  S.selection = {
    lane: "auto",
    family: preferred.key,
    mode,
    name: preferred.name,
    provider: preferred.provider,
    context: preferred.modes[mode]?.context || preferred.context,
    modeList: preferred.modeList,
  };
  save();
}

/* ------------------------------------------------------------------- store */

function uid(prefix) {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function chatTitle(messages) {
  const first = (messages || []).find((message) => message.role === "user");
  const text = (first?.text || "").replace(/\s+/g, " ").trim();
  if (!text) return "New chat";
  return text.length > 52 ? `${text.slice(0, 51)}\u2026` : text;
}

function activeChat() {
  return S.chats.find((chat) => chat.id === S.activeId) || null;
}

function ensureChat() {
  let chat = activeChat();
  if (!chat) {
    chat = {
      id: uid("c"),
      title: chatTitle(S.messages),
      projectId: null,
      messages: [],
      selection: S.selection,
      at: Date.now(),
    };
    S.chats.unshift(chat);
    S.activeId = chat.id;
  }
  return chat;
}

function packMessages(messages) {
  return (messages || []).slice(-80).map((message) => ({
    id: message.id,
    role: message.role,
    text: message.text || "",
    reasoning: message.reasoning || "",
    meta: message.meta || null,
    error: message.error || null,
    tools: (message.tools || []).map((row) => ({
      ...row,
      result: String(row.result || "").slice(0, 4000),
    })),
    attachments: (message.attachments || []).map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      size: row.size,
    })),
    at: message.at || 0,
  }));
}

function reviveMessages(messages) {
  return (messages || [])
    .filter((message) => message && message.role)
    .map((message) => ({
      ...message,
      tools: (message.tools || []).map((row) =>
        row.state === "running" || row.state === "approval"
          ? { ...row, state: "failed", result: "The window closed before this finished." }
          : row
      ),
    }));
}

function loadChat(id) {
  const chat = S.chats.find((row) => row.id === id);
  if (!chat) return;
  S.activeId = chat.id;
  S.messages = reviveMessages(chat.messages);
  if (chat.selection && chat.selection.family) S.selection = chat.selection;}

function openChat(id) {
  if (id === S.activeId) return;
  save();
  loadChat(id);
  const stream = S.streams.get(id) || null;
  if (stream) S.messages = stream.messages;
  S.live = stream?.assistant || null;
  S.controller = stream?.controller || null;
  clearAttachments();
  renderAll();
  if (stream) {
    stream.assistant.live = true;
    paintAvatar(stream.assistant);
    setPending(stream.assistant, "Still replying\u2026");
    schedulePaint(stream.assistant);
  }
  setBusy(Boolean(stream));
  paintChip();
  save();
}

function newChat(projectId) {
  save();
  const current = activeChat();
  const chat = {
    id: uid("c"),
    title: "New chat",
    projectId: projectId ?? current?.projectId ?? null,
    messages: [],
    selection: S.selection,
    at: Date.now(),
  };
  S.chats.unshift(chat);
  S.activeId = chat.id;
  S.messages = [];
  S.live = null;
  S.controller = null;
  setBusy(false);
  clearAttachments();
  renderAll();
  paintChip();
  save();
  input.focus();
}

async function deleteChat(id) {
  const chat = S.chats.find((row) => row.id === id);
  if (!chat) return;
  const ok = await fcConfirm(`Delete \u201c${chat.title || "this chat"}\u201d and its messages?`, {
    title: "Delete chat",
    confirmLabel: "Delete",
    danger: true,
  });
  if (!ok) return;
  const doomed = S.streams.get(id);
  if (doomed) {
    doomed.doomed = true;
    doomed.controller?.abort();
    S.streams.delete(id);
  }
  S.chats = S.chats.filter((row) => row.id !== id);
  if (S.activeId === id) {
    const next = S.chats.length ? S.chats[0].id : "";
    if (next) {
      loadChat(next);
      const stream = S.streams.get(next) || null;
      if (stream) S.messages = stream.messages;
      S.live = stream?.assistant || null;
      S.controller = stream?.controller || null;
      setBusy(Boolean(stream));
    } else {
      S.activeId = "";
      S.messages = [];
      S.live = null;
      S.controller = null;
      setBusy(false);
    }
  }
  renderAll();
  paintChip();
  save();
  paintLanes();
}

function createProject(name) {
  const clean = String(name || "").trim();
  if (!clean) return;
  S.projects.push({ id: uid("p"), name: clean.slice(0, 60), at: Date.now() });
  save();
  paintLanes();
}

async function deleteProject(id) {
  const project = S.projects.find((row) => row.id === id);
  if (!project) return;
  const count = S.chats.filter((chat) => chat.projectId === id).length;
  const ok = await fcConfirm(
    `Delete the project \u201c${project.name}\u201d?${count ? ` Its ${count} chat${count === 1 ? "" : "s"} will move back to Chats.` : ""}`,
    { title: "Delete project", confirmLabel: "Delete", danger: true },
  );
  if (!ok) return;
  for (const chat of S.chats) {
    if (chat.projectId === id) chat.projectId = null;
  }
  S.projects = S.projects.filter((row) => row.id !== id);
  save();
  paintLanes();
}

function persistChat(chatId, messages) {
  const chat = S.chats.find((row) => row.id === chatId);
  if (!chat) return;
  chat.messages = packMessages(messages);
  chat.title = chatTitle(messages);
  chat.at = Date.now();
  try {
    localStorage.setItem(CHATS_KEY, JSON.stringify(S.chats.slice(0, 80)));
  } catch {
    /* storage full or blocked */
  }
}

function touchStream(stream) {
  const now = Date.now();
  if (now - (stream.savedAt || 0) < 600) return;
  stream.savedAt = now;
  persistChat(stream.chatId, stream.messages);
}

function save() {
  try {
    const chat = ensureChat();
    chat.messages = packMessages(S.messages);
    chat.selection = S.selection;
    chat.title = chatTitle(S.messages);
    chat.at = Date.now();
    const keep = S.chats.slice(0, 80);
    localStorage.setItem(CHATS_KEY, JSON.stringify(keep));
    localStorage.setItem(PROJECTS_KEY, JSON.stringify(S.projects));
    localStorage.setItem(ACTIVE_KEY, S.activeId);
  } catch {
    /* storage full or blocked: the chat still works */
  }
}

function restore() {
  try {
    const projects = JSON.parse(localStorage.getItem(PROJECTS_KEY) || "[]");
    if (Array.isArray(projects)) {
      S.projects = projects.filter((row) => row && row.id && row.name);
    }
    let chats = JSON.parse(localStorage.getItem(CHATS_KEY) || "[]");
    if (!Array.isArray(chats) || !chats.length) {
      const legacy = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
      chats = [
        {
          id: uid("c"),
          title: chatTitle(legacy.messages || []),
          projectId: null,
          messages: Array.isArray(legacy.messages) ? legacy.messages : [],
          selection: legacy.selection || null,
          at: Date.now(),
        },
      ];
    }
    S.chats = chats.filter((chat) => chat && chat.id).map((chat) => ({
      ...chat,
      messages: reviveMessages(chat.messages),
      projectId: chat.projectId || null,
      title: chat.title || chatTitle(chat.messages),
    }));
    const wanted = localStorage.getItem(ACTIVE_KEY) || "";
    S.activeId = S.chats.some((chat) => chat.id === wanted) ? wanted : S.chats[0].id;
    const chat = activeChat();
    S.messages = chat ? reviveMessages(chat.messages) : [];
    if (chat?.selection?.family) S.selection = chat.selection;
    try {
      const collapsed = JSON.parse(localStorage.getItem("freeclaude.collapsed") || "{}");
      if (collapsed && typeof collapsed === "object") S.collapsed = collapsed;
    } catch { /* ignore */ }
  } catch {
    S.messages = [];
  }
}


/* ------------------------------------------------------------------ events */

thread.addEventListener("click", async (event) => {
  const approve = event.target.closest("[data-approve]");
  if (approve) {
    const token = approve.dataset.id;
    const decision = approve.dataset.approve;
    const article = approve.closest(".msg");
    const card = approve.closest(".approval-card");
    const key = card?.dataset.tool;
    const message = S.messages.find((row) => row.id === article?.dataset.id);
    const buttons = card ? [...card.querySelectorAll("button")] : [];
    buttons.forEach((button) => { button.disabled = true; });
    approve.textContent = decision === "deny" ? "Denied" : decision === "always" ? "Always allowed" : "Allowed";
    if (message && decision === "deny") {
      const row = (message.tools || []).find((entry) => entry.id === key);
      if (row) {
        row.state = "denied";
        row.result = "You denied this call.";
      }
      paintTools(message);
    }
    try {
      const response = await fetch("/api/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: token, decision }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch {
      buttons.forEach((button) => { button.disabled = false; });
      approve.textContent = "Could not answer \u2014 try again";
    }
    return;
  }

  const copy = event.target.closest("[data-copy-code]");
  if (copy) {
    const code = copy.closest(".code-block")?.querySelector("code")?.textContent || "";
    try {
      await navigator.clipboard.writeText(code);
      const before = copy.textContent;
      copy.textContent = "Copied";
      setTimeout(() => { copy.textContent = before; }, 1200);
    } catch { /* clipboard blocked */ }
    return;
  }

  const action = event.target.closest("[data-action]");
  if (!action) return;
  const article = action.closest(".msg");
  const message = S.messages.find((row) => row.id === article?.dataset.id);
  if (!message) return;

  if (action.dataset.action === "copy") {
    try {
      await navigator.clipboard.writeText(message.text);
      action.textContent = "Copied";
      setTimeout(() => { action.textContent = "Copy"; }, 1200);
    } catch { /* clipboard blocked */ }
  }

  if (action.dataset.action === "retry") {
    retryFrom(message);
  }

  if (action.dataset.action === "center") {
    window.FreeclaudeLauncher?.open("lanes");
  }

  if (action.dataset.action === "start") {
    const lane = action.dataset.lane;
    action.disabled = true;
    action.textContent = "Starting…";
    try {
      const response = await fetch("/api/start-lane", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ lane }) });
      if (!response.ok) throw new Error("start failed");
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await refreshState();
        if (S.lanes.find((row) => row.id === lane)?.up) break;
      }
      action.textContent = "Started";
    } catch {
      action.textContent = "Open control center";
      action.dataset.action = "center";
      action.disabled = false;
    }
  }
});

thread.addEventListener(
  "toggle",
  (event) => {
    const card = event.target.closest?.(".tool-card");
    if (!card) return;
    const article = card.closest(".msg");
    const message = S.messages.find((row) => row.id === article?.dataset.id);
    const row = (message?.tools || []).find((entry) => entry.id === card.dataset.tool);
    if (row) row.open = card.open;
  },
  true
);

function retryFrom(message) {
  if (S.busy) return;
  const index = S.messages.indexOf(message);
  if (index < 0) return;
  let start = index;
  while (start > 0 && S.messages[start].role !== "user") start -= 1;
  const text = S.messages[start]?.role === "user" ? S.messages[start].text : "";
  const attachments = S.messages[start]?.attachments || [];
  S.messages.splice(start);
  renderAll();
  save();
  if (text || attachments.length) send(text, { attachments });
}

composer.addEventListener("submit", (event) => {
  event.preventDefault();
  submit();
});

stopBtn.addEventListener("click", () => {
  const stream = S.streams.get(S.activeId);
  (stream?.controller || S.controller)?.abort();
});

$("browser-top").addEventListener("click", () => toggleBrowser());
$("browser-close").addEventListener("click", () => toggleBrowser(false));
$("browser-back").addEventListener("click", () => browserAction("/back"));
$("browser-reload").addEventListener("click", () => browserAction("/reload"));
window.addEventListener("resize", layoutBrowserCanvas);
$("browser-stop").addEventListener("click", async () => {
  setBrowserStatus("stopping the browser\u2026");
  try {
    await hostAction({ action: "stop" });
    closeBrowserStream();
    browserCanvas.classList.remove("live");
    browserPlaceholder.hidden = false;
    setBrowserStatus("browser stopped");
  } catch (error) {
    setBrowserStatus(error.message || "could not stop the browser");
  }
});

browserCanvas.addEventListener("click", (event) => {
  browserCanvas.focus();
  browserInput({ kind: "click", ...browserPoint(event) });
});
browserCanvas.addEventListener("wheel", (event) => {
  event.preventDefault();
  const point = browserPoint(event);
  browserInput({
    kind: "wheel",
    x: point.x,
    y: point.y,
    deltaX: Math.round(event.deltaX),
    deltaY: Math.round(event.deltaY),
  });
}, { passive: false });
browserCanvas.addEventListener("keydown", (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const special = [
    "Enter", "Tab", "Escape", "Backspace", "Delete",
    "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
    "PageUp", "PageDown", "Home", "End",
  ];
  if (special.includes(event.key)) {
    event.preventDefault();
    browserInput({ kind: "key", key: event.key });
    return;
  }
  if (event.key === " ") {
    event.preventDefault();
    browserInput({ kind: "text", text: " " });
    return;
  }
  if (event.key.length === 1) {
    event.preventDefault();
    browserInput({ kind: "text", text: event.key });
  }
});

let composing = false;
input.addEventListener("compositionstart", () => { composing = true; });
input.addEventListener("compositionend", () => { composing = false; });

input.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey) return;
  if (composing || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  submit();
});

function autosize() {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
}
input.addEventListener("input", () => {
  autosize();
  updateSendState();
});

$("suggestions").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-prompt]");
  if (!button) return;
  input.value = button.dataset.prompt;
  autosize();
  input.focus();
  updateSendState();
});

$("newchat").addEventListener("click", () => {
  newChat();
});

$("control").addEventListener("click", () => {
  window.FreeclaudeLauncher?.open("lanes");
});

function applyTheme(mode, name) {
  themeMode = mode === "light" ? "light" : "dark";
  themeName = THEMES.some((theme) => theme.id === name) ? name : "claude";
  const root = document.documentElement;
  root.dataset.mode = themeMode;
  root.dataset.theme = themeName;
  root.classList.toggle("dark", themeMode === "dark");
  root.style.colorScheme = themeMode;
  try {
    localStorage.setItem(THEME_KEY, themeMode);
    localStorage.setItem(THEME_NAME_KEY, themeName);
  } catch { /* blocked */ }
  updateDayNight();
  paintThemeChrome();
  if (typeof paintLanes === "function" && document.getElementById("lanes")) paintLanes();
}

function updateDayNight() {
  const button = $("daynight");
  if (!button) return;
  const dark = themeMode === "dark";
  const label = $("daynight-label");
  if (label) label.textContent = dark ? "Night" : "Day";
  button.setAttribute("aria-label", dark ? "Switch to day mode" : "Switch to night mode");
  button.title = dark ? "Switch to day mode" : "Switch to night mode";
}

function themeLabel(id = themeName) {
  return THEMES.find((theme) => theme.id === id)?.label || "Claude";
}

function themeBrandRank(family) {
  const keys = THEME_BRANDS[themeName] || [];
  const haystack = `${family?.provider || ""} ${family?.name || ""} ${family?.key || ""}`.toLowerCase();
  for (let i = 0; i < keys.length; i += 1) {
    if (haystack.includes(keys[i])) return i;
  }
  return 999;
}

$("daynight")?.addEventListener("click", () => {
  applyTheme(themeMode === "dark" ? "light" : "dark", themeName);
});

document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "j") {
    event.preventDefault();
    applyTheme(themeMode === "dark" ? "light" : "dark", themeName);
  }
});

// The launcher owns the same day / night state; expose a single switch.
window.FreeclaudeTheme = {
  get name() { return themeName; },
  get mode() { return themeMode; },
  set() { /* one theme only */ },
  setMode(mode) { applyTheme(mode, themeName); },
};

attachBtn.addEventListener("click", () => attachInput.click());

attachInput.addEventListener("change", () => {
  uploadFiles(attachInput.files);
  attachInput.value = "";
});

composer.addEventListener("paste", (event) => {
  const files = [...(event.clipboardData?.files || [])];
  if (!files.length) return;
  event.preventDefault();
  uploadFiles(files);
});

composer.addEventListener("dragover", (event) => {
  if (!event.dataTransfer?.types?.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
});

composer.addEventListener("drop", (event) => {
  if (!event.dataTransfer?.files?.length) return;
  event.preventDefault();
  uploadFiles(event.dataTransfer.files);
});

window.addEventListener("beforeunload", () => {
  for (const stream of S.streams.values()) stream.controller?.abort();
});

// Tools stay on. The cookie-sized composer switch is Infinall's own memory.
window.addEventListener("pageshow", refreshMemory);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && S.selection?.lane === "infinall") refreshMemory();
});

// The chat window is the app. Tell the local host when it goes away so the
// invisible host process and the Capriole lane can stop on their own.
window.addEventListener("pagehide", () => {
  try {
    fetch("/api/host/leaving", { method: "POST", keepalive: true }).catch(() => {});
  } catch {
    /* preview or a page without a host */
  }
});

/* -------------------------------------------------------------------- boot */

function boot() {
  let mode = "dark";
  let name = "claude";
  try {
    const savedMode = localStorage.getItem(THEME_KEY);
    mode = savedMode === "light" ? "light" : "dark";
    const savedName = localStorage.getItem(THEME_NAME_KEY);
    if (savedName && THEMES.some((theme) => theme.id === savedName)) name = savedName;
  } catch {
    /* default to Claude dark */
  }
  wireThemeChrome();
  applyTheme(mode, name);

  $("greeting").textContent = greeting();
  S.toolsOn = true;
  paintMemory();
  restore();
  renderAll();
  paintChip();
  autosize();
  refreshState();
  input.focus();

  setInterval(() => fetch("/api/ping", { method: "POST" }).catch(() => {}), 5000);
  setInterval(refreshState, 20000);
}

boot();
