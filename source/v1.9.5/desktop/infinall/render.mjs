/**
 * OpenAI chat messages -> the shape Capriole's chat endpoint accepts.
 *
 * The endpoint is not OpenAI's: it takes a `history` array plus one `message`,
 * and its history entries may only be `user` or `assistant` (a `system` entry is
 * rejected with a 400). Tool messages have no equivalent at all, so they are
 * folded into the text of the nearest user turn.
 */

const MAX_TURN_CHARS = Number(process.env.FREECLAUDE_MAX_TURN_CHARS ?? 32_000);

export function contentToText(content) {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (!part || typeof part !== "object") return "";
        if (part.type === "text" || typeof part.text === "string") return part.text ?? "";
        if (part.type === "image_url" || part.type === "input_image") return "[image omitted]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (typeof content === "object" && typeof content.text === "string") return content.text;
  return String(content);
}

export function normaliseMessage(message) {
  const role = message.role === "function" ? "tool" : message.role;
  const out = { role, content: contentToText(message.content) };
  if (role === "tool") {
    out.tool_call_id = message.tool_call_id ?? "";
    out.name = message.name ?? "";
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
    out.tool_calls = message.tool_calls.map((call) => ({
      id: call?.id ?? "",
      name: call?.function?.name ?? call?.name ?? "",
      arguments:
        typeof call?.function?.arguments === "string"
          ? call.function.arguments
          : JSON.stringify(call?.function?.arguments ?? call?.arguments ?? {}),
    }));
  }
  return out;
}

export function splitSystem(messages) {
  const system = [];
  const history = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== "object") continue;
    if (message.role === "system" || message.role === "developer") {
      const text = contentToText(message.content).trim();
      if (text) system.push(text);
      continue;
    }
    history.push(normaliseMessage(message));
  }
  return { system: system.join("\n\n"), history };
}

function renderToolCall(call) {
  let args = call.arguments;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      /* keep raw */
    }
  }
  const payload = typeof args === "string" ? args : JSON.stringify(args ?? {});
  return `<tool_call>{"name":${JSON.stringify(call.name)},"arguments":${payload}}</tool_call>`;
}

/** One upstream history entry, or "" when the message carries nothing. */
function renderEntry(message) {
  if (message.role === "user") return message.content;
  if (message.role === "assistant") {
    const calls = (message.tool_calls ?? []).map(renderToolCall).join("\n");
    return [message.content, calls].filter(Boolean).join("\n");
  }
  if (message.role === "tool") {
    const label = message.name || message.tool_call_id || "tool";
    return `Output of ${label}:\n${message.content}`;
  }
  return "";
}

const TRUNCATION = "\n\n[…older turns omitted to fit the request limit…]\n\n";

function truncateEnd(text, limit) {
  if (text.length <= limit) return text;
  if (limit <= TRUNCATION.length + 40) return text.slice(0, Math.max(0, limit));
  return text.slice(0, limit - TRUNCATION.length) + TRUNCATION;
}

/** Drop the oldest turns first; the newest turn is the one being asked. */
function fitHistory(entries, room) {
  if (room <= 0) return [];
  const kept = [];
  let used = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    const cost = entry.content.length + 2;
    if (used + cost > room && kept.length) break;
    kept.unshift(entry);
    used += cost;
  }
  if (kept.length < entries.length && kept.length) {
    // Fold the note into the oldest survivor: the endpoint only accepts user
    // and assistant roles, and two user turns in a row invite a 400.
    kept[0] = { ...kept[0], content: `${TRUNCATION.trim()}\n\n${kept[0].content}` };
  }
  return kept;
}

/**
 * Build the two fields the endpoint wants.
 *
 * `history` is everything before the final turn; `message` is that turn. The
 * system prompt and the tool preamble are prepended to the first user message,
 * because that is the only place upstream will read them from.
 */
export function buildTurn(
  messages,
  { system = "", preamble = "", reminder = "", fold = "last", budget = MAX_TURN_CHARS } = {},
) {
  const turns = messages
    // OpenAI sends tool calls as {function:{name,arguments}}; the flat shape is
    // used by our own callers. Normalise before rendering or the name is
    // undefined and the model sees a malformed call.
    .map((message) => normaliseMessage(message))
    .map((message) => ({ message, text: renderEntry(message) }))
    .filter((turn) => turn.text);

  if (!turns.length) {
    return { history: [], message: system || preamble || "" };
  }

  const instructions = [system, preamble].filter(Boolean).join("\n\n");

  let last = turns[turns.length - 1];
  let history = turns.slice(0, -1);

  // The endpoint needs the new turn to be a user message. A trailing assistant
  // turn is a prefill: keep it in the history so the model sees its own words,
  // then ask it to carry on.
  if (last.message.role !== "user") {
    history = turns;
    last = { message: { role: "user" }, text: "(continue)" };
  }

  // "last" keeps the instructions beside the question, which suits the
  // Capriole endpoint. "first" puts them at the top of the conversation, which
  // reads like a native system prompt to the Infinall endpoint and stops the
  // model treating a recurring manifest as an injection.
  if (instructions && fold === "first" && history.length) {
    if (history[0].message.role === "user") {
      history = [
        { ...history[0], text: `${instructions}\n\n${history[0].text}` },
        ...history.slice(1),
      ];
    } else {
      history = [
        { message: { role: "user" }, text: instructions },
        ...history,
      ];
    }
  } else if (instructions) {
    last = { ...last, text: `${instructions}\n\n${last.text}` };
  }

  // A short trailing contract for emulated tools. It sits after the user's
  // question so the obligation survives even when the preamble is skimmed.
  if (reminder) {
    last = { ...last, text: `${last.text}\n\n${reminder}` };
  }

  const room = Math.max(0, budget - last.text.length);
  const fitted = fitHistory(
    history.map((turn) => ({ role: turn.message.role === "assistant" ? "assistant" : "user", content: turn.text })),
    room,
  );

  return { history: fitted, message: truncateEnd(last.text, budget) };
}

/** Rough token estimate used only when upstream reports nothing. */
export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? "").length / 4));
}

/**
 * Upstream appends a "Runtime context for this request: …" block to the turn it
 * builds, and a model told to "reply with exactly X" sometimes echoes that block
 * back as part of its answer. It is platform metadata, not model output, so cut
 * it off — including while streaming, by holding back only a genuine prefix of
 * the marker rather than a fixed window.
 */
const RUNTIME_MARKER = "Runtime context for this request";

function pendingPrefix(buffer) {
  const max = Math.min(buffer.length, RUNTIME_MARKER.length - 1);
  for (let length = max; length > 0; length -= 1) {
    if (buffer.endsWith(RUNTIME_MARKER.slice(0, length))) return length;
  }
  return 0;
}

export function createEchoGuard() {
  let buffer = "";
  let stopped = false;

  return {
    push(text) {
      if (stopped || !text) return "";
      buffer += text;
      const at = buffer.indexOf(RUNTIME_MARKER);
      if (at !== -1) {
        stopped = true;
        const out = buffer.slice(0, at);
        buffer = "";
        return out;
      }
      const hold = pendingPrefix(buffer);
      const out = buffer.slice(0, buffer.length - hold);
      buffer = buffer.slice(buffer.length - hold);
      return out;
    },
    end() {
      if (stopped) return "";
      const out = buffer;
      buffer = "";
      return out;
    },
  };
}
