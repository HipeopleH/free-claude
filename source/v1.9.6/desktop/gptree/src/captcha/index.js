// Token acquisition order: explicit env token (one shot) -> token file ->
// configured solver. Returns {token, source}; callers pass the token straight to
// the register call, no reuse.

import { solve } from "./capsolver.js";
import { solveTurnstile2Captcha } from "./twocaptcha.js";
import { TokenPool } from "./token-pool.js";

export { TokenPool };

export async function acquireToken({ config, root, sitekey, pageUrl, env = process.env, pool }) {
  const direct = env.TURNSTILE_TOKEN?.trim();
  if (direct) return { token: direct, source: "env" };

  const tokenPool = pool ?? new TokenPool(root);
  const manual = tokenPool.take();
  if (manual) return manual;

  const captcha = config.captcha ?? {};
  const provider = captcha.provider ?? "capsolver";
  if (provider === "2captcha") {
    return solveTurnstile2Captcha({
      apiKey: captcha.apiKey ?? env.TWOCAPTCHA_KEY,
      sitekey,
      pageUrl,
      timeoutMs: captcha.timeoutMs,
    });
  }
  return solve({ config: captcha, sitekey, pageUrl });
}
