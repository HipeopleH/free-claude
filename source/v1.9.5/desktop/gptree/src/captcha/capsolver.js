// Captcha sources. Turnstile tokens are single-use and expire ~300s, so the
// solver returns one token per signup attempt, never a cached one.

import { request, sleep } from "../lib/http.js";

const CAPSOLVER_CREATE = "https://api.capsolver.com/createTask";
const CAPSOLVER_RESULT = "https://api.capsolver.com/getTaskResult";

async function capsolverCall(url, payload) {
  const res = await request(url, { method: "POST", headers: { "content-type": "application/json" }, body: payload });
  if (res.status !== 200 || !res.json) throw new Error(`capsolver HTTP ${res.status}: ${res.text.slice(0, 160)}`);
  if (res.json.errorId) throw new Error(`capsolver ${res.json.errorCode}: ${res.json.errorDescription}`);
  return res.json;
}

export async function solveTurnstile({ apiKey, sitekey, pageUrl, action, cdata, timeoutMs = 120_000 }) {
  if (!apiKey) throw new Error("capsolver: apiKey missing");
  if (!sitekey || !pageUrl) throw new Error("capsolver: sitekey and pageUrl required");

  const task = { type: "AntiTurnstileTaskProxyLess", websiteURL: pageUrl, websiteKey: sitekey };
  if (action || cdata) task.metadata = { ...(action && { action }), ...(cdata && { cdata }) };

  const created = await capsolverCall(CAPSOLVER_CREATE, { clientKey: apiKey, task });
  if (!created.taskId) throw new Error(`capsolver: no taskId in ${JSON.stringify(created).slice(0, 120)}`);

  const deadline = Date.now() + timeoutMs;
  let interval = 2_000;
  while (Date.now() < deadline) {
    const poll = await capsolverCall(CAPSOLVER_RESULT, { clientKey: apiKey, taskId: created.taskId });
    if (poll.status === "ready") {
      if (!poll.solution?.token) throw new Error("capsolver: ready with empty solution.token");
      return { token: poll.solution.token, userAgent: poll.solution.userAgent ?? null, source: "capsolver" };
    }
    await sleep(interval);
    interval = Math.min(interval + 1000, 6000);
  }
  throw new Error(`capsolver: task ${created.taskId} timed out after ${timeoutMs}ms`);
}

export async function solve({ config, sitekey, pageUrl }) {
  const provider = config.provider ?? "capsolver";
  if (provider === "capsolver") {
    return solveTurnstile({
      apiKey: config.apiKey ?? process.env.CAPSOLVER_KEY,
      sitekey,
      pageUrl,
      timeoutMs: config.timeoutMs ?? 120_000,
    });
  }
  throw new Error(`unknown captcha provider "${provider}"`);
}
