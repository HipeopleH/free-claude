/**
 * Minimal Chrome DevTools Protocol client.
 *
 * Node 22 ships a global WebSocket, so this file has no dependencies. One
 * Cdp instance talks to one page target; no flatten/session handling.
 */

export class Cdp {
  #ws;
  #nextId = 0;
  #pending = new Map();
  #listeners = new Map();

  static async open(wsUrl, { timeoutMs = 15000 } = {}) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP websocket did not open")), timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP websocket failed"));
      }, { once: true });
    });
    return new Cdp(ws);
  }

  constructor(ws) {
    this.#ws = ws;

    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (typeof msg.id === "number") {
        const slot = this.#pending.get(msg.id);
        if (!slot) return;
        this.#pending.delete(msg.id);
        if (msg.error) slot.reject(new Error(`${slot.method}: ${msg.error.message}`));
        else slot.resolve(msg.result);
        return;
      }

      if (typeof msg.method === "string") {
        for (const fn of this.#listeners.get(msg.method) ?? []) {
          try {
            fn(msg.params);
          } catch {
            /* a listener throwing must not kill the transport */
          }
        }
      }
    });

    ws.addEventListener("close", () => {
      for (const slot of this.#pending.values()) slot.reject(new Error("CDP connection closed"));
      this.#pending.clear();
    });

    ws.addEventListener("error", () => {});
  }

  send(method, params = {}, { timeoutMs = 30000, sessionId } = {}) {
    if (this.#ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP connection is closed"));
    }

    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.#pending.set(id, {
        method,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      const message = { id, method, params };
      if (sessionId) message.sessionId = sessionId;
      this.#ws.send(JSON.stringify(message));
    });
  }

  /**
   * Attach to another target (an out-of-process iframe, a worker) and return a
   * handle that speaks to it through this socket. Needed because a cross-origin
   * frame has its own renderer: input sent to the page target does not reach it.
   */
  async attach(targetId) {
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const parent = this;
    return {
      sessionId,
      send: (method, params = {}, opts = {}) => parent.send(method, params, { ...opts, sessionId }),
      evaluate: (expression, opts = {}) => parent.evaluate(expression, { ...opts, sessionId }),
      detach: () => parent.send("Target.detachFromTarget", { sessionId }).catch(() => {}),
    };
  }

  on(method, fn) {
    const set = this.#listeners.get(method) ?? new Set();
    set.add(fn);
    this.#listeners.set(method, set);
    return () => set.delete(fn);
  }

  close() {
    try {
      this.#ws.close();
    } catch {
      /* already closed */
    }
  }

  /**
   * Run an expression in the page. With awaitPromise the page value may be a
   * promise; returnByValue keeps it JSON-shaped. A thrown page error surfaces
   * here as a normal Error so callers only handle one failure type.
   */
  async evaluate(expression, { awaitPromise = true, timeoutMs = 30000, sessionId } = {}) {
    const res = await this.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise, userGesture: true },
      { timeoutMs, sessionId },
    );

    if (res?.exceptionDetails) {
      const detail = res.exceptionDetails;
      const text = detail.exception?.description || detail.text || "page script threw";
      throw new Error(String(text).split("\n")[0]);
    }

    return res?.result?.value;
  }
}
