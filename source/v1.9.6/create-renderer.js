/* Create renderer adapter — the one file to edit to make Generate real.

   Loaded after create.js. While RENDER_ENDPOINT is empty this file does
   nothing, so the Create tab keeps its draft-only behavior. Set the endpoint
   and the same Generate button will POST the request and show the video.

   Contract details: see CREATE_INTEGRATION.md. */

(function () {
  "use strict";

  /* ── Configure this ──────────────────────────────────────────────────── */

  // Where your render service accepts a POST of the request (multipart form).
  // Example: "http://127.0.0.1:9000/render"
  const RENDER_ENDPOINT = "";

  // Optional bearer token for your service.
  const AUTH_TOKEN = "";

  // How often to poll a job status URL, in milliseconds.
  const POLL_MS = 1500;

  /* ────────────────────────────────────────────────────────────────────── */

  if (!RENDER_ENDPOINT) return;

  const api = window.FreeclaudeCreate;
  if (!api) {
    console.warn("create-renderer.js: create.js must load first");
    return;
  }

  function authHeaders() {
    return AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {};
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  function absolute(url) {
    try {
      return new URL(url, location.href).href;
    } catch {
      return String(url || "");
    }
  }

  // context = { signal, resources, onProgress }
  // resources is { [assetId]: File } for assets uploaded this session.
  async function submit(request, context) {
    const body = new FormData();
    body.append("request", JSON.stringify(request));
    for (const [id, file] of Object.entries(context.resources || {})) {
      // The service reads request.assets[].id and matches it to this field.
      body.append(`asset:${id}`, file, file.name || id);
    }

    context.onProgress?.({ status: "queued", progress: 2, message: "Uploading request…" });

    const start = await fetch(RENDER_ENDPOINT, {
      method: "POST",
      headers: { ...authHeaders() },
      body,
      signal: context.signal,
    });
    if (!start.ok) {
      throw new Error(`Render service returned HTTP ${start.status}`);
    }

    let payload = await start.json().catch(() => ({}));

    // A synchronous service can answer with the finished video directly.
    if (!payload.statusUrl) {
      const done = payload.videoUrl || payload.url;
      if (!done) {
        throw new Error("Render service returned no videoUrl and no statusUrl.");
      }
      return { videoUrl: absolute(done), poster: payload.poster };
    }

    // An asynchronous service returns a status URL; poll it until ready.
    while (true) {
      if (payload.status === "failed") {
        throw new Error(payload.error || "Render failed.");
      }
      const done = payload.videoUrl || payload.url;
      if (done) {
        return { videoUrl: absolute(done), poster: payload.poster };
      }

      context.onProgress?.({
        status: payload.status === "queued" ? "queued" : "rendering",
        progress: Number(payload.progress) || 0,
        message: payload.message || (payload.status === "queued" ? "Queued" : "Rendering…"),
      });

      await sleep(POLL_MS, context.signal);

      const status = await fetch(absolute(payload.statusUrl), {
        cache: "no-store",
        headers: { ...authHeaders() },
        signal: context.signal,
      });
      if (!status.ok) {
        throw new Error(`Status check returned HTTP ${status.status}`);
      }
      payload = await status.json();
    }
  }

  api.registerRenderer({ name: "Configured render service", submit });
})();
