# gptree (vendored)

This is the gp-signup pipeline, bundled so the GPTree control-center tab works
without a separate checkout:

- `src/` — CLI, runner, mail providers, captcha, target adapter, browser harvest
- `scripts/proxy-scan.js` — pulls fresh public lists and finds live HTTP proxies
  (curl, 64-way concurrency, stops at `--need`; cached exits tested first)
- `scripts/proxy-probe.js` — diagnostic only: checks exits with real Chrome
  (`--dump-dom`). Not in the run path; slow free exits can need ~30s, so a short
  probe gives false negatives.
- `seed/proxies/` — seed proxy lists used when the data folder has none yet
- `node_modules/undici` — only dependency, needed for proxied HTTP
- `config.json` — defaults to the `temp-tf` mailbox provider

State does not live here. The desktop host sets `GP_STATE_DIR` to
`%LOCALAPPDATA%\freeclaude\gptree`, so accounts, tokens and logs survive app
updates. Pull a new build from the gp-signup folder and copy `src/`,
`scripts/proxy-scan.js` and `seed/` again when upstream changes.

## The chat bridge (`bridge.mjs`)

`bridge.mjs` is **not** upstream. It is the OpenAI-compatible lane the desktop
host runs on port 8799, so GPTree models appear in the normal model picker.

- Account: reads the newest `active` row from `state/accounts.jsonl` on every
  request (re-reading when the file changes), so a fresh signup works without a
  restart. `GPTREE_TOKEN` overrides it.
- System prompt: sent as a real GPTree persona (`POST /api/personas`) and
  passed as `persona_id`. Personas are cached by prompt hash in
  `state/bridge-personas.json`, scoped to the account email. A system prompt
  that is not a persona is ignored upstream, which is why the earlier chat
  answered with GPTree's own default persona.
- Conversations: `POST /api/conversations` then `POST /api/messages/generate`
  (SSE frames: `preparation`, `content`, `done`, `error`). One conversation per
  request; earlier turns ride along as a plain transcript because the endpoint
  takes a single `content` string, not an OpenAI message array.
- Models: `GET /api/providers`. `provider_profile_id` must be the **full string
  id** (`system###1###gpt-6.1-terra`); a bare model name or a numeric id is
  silently auto-routed.
- Tools: GPTree's filter returns an empty stream whenever the usual
  `<tool_call>` contract appears, and its models say local Graft needs Pro. The
  bridge therefore speaks JSON (`{"tool":"bash","arguments":{...}}`), parses it
  back into OpenAI `tool_calls`, and rewrites past tool calls in the transcript
  to the same JSON. Do not switch this lane to the XML preamble in
  `../bridge/src/tools.mjs`.
- Errors surface as OpenAI errors: a suspended account answers
  `GPTree 403: Your account has been suspended due to suspicious activity.`
  and a stale token answers `GPTree 401: Unauthenticated.` Create a new account
  in the GPTree tab to recover.

The signup pipeline's local patches (keep them when re-syncing):

- `src/cli.js` sets `config.stateRoot = STATE`, and `src/runner.js` reads the
  token pool from `config.stateRoot ?? config.root`. Without this the runner
  looks for `state/tokens.txt` in the code folder and ignores a token minted
  into `GP_STATE_DIR`.
