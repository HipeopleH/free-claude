# CodeByAI lane

Local bridge for the Code By AI accounts used by the freeclaude UI.

Everything here is plain Node 22 ESM, no dependencies, no Playwright, no
Selenium, no msedgedriver. The browser is Edge, launched headless with its own
profile, driven over the DevTools Protocol. The signup flow tries
`--headless=new` first (with a normal desktop user-agent, the way GPTree mints
its tokens); if Cloudflare refuses the headless renderer it falls back to an
off-screen headful window and then a visible one. `CBAI_EDGE_MODE=visible`
(or `offscreen` / `headless`) pins the mode; `keepOpen`/`stopAtKey` runs always
use a visible window so the page can be watched.

## Files

| file          | job                                                          |
|---------------|--------------------------------------------------------------|
| `bridge.mjs`  | HTTP server on `127.0.0.1:8797`; signup jobs, keys, proxy    |
| `signup.mjs`  | the flow: register → verify email → sign in → create API key |
| `cdp.mjs`     | minimal CDP client over Node's global `WebSocket`            |
| `edge.mjs`    | Edge launcher + page target discovery                        |
| `mail.mjs`    | throwaway mailboxes (mail.tm, mail.gw, Guerrilla Mail)       |
| `turnstile.mjs` | find the widget, click its checkbox, read the token        |
| `png.mjs`     | tiny PNG reader used to locate the checkbox on screen        |

Data lives next to the scripts:

- `codebyai_accounts.jsonl` — one row per successful signup, key included
- `codebyai_failures.jsonl` — one row per failed run
- `profiles/edge/` — the Edge profile the flow reuses (Cloudflare trust lives here)

## Run

```powershell
# server (what cbai.js and chat.html talk to)
node desktop\codebyai\bridge.mjs

# one signup from the command line
node desktop\codebyai\bridge.mjs --signup 1

# three in a row, pinned to a mailbox provider
node desktop\codebyai\bridge.mjs --signup 3 --mail mailtm

# one signup that stops on the Create New API Key dialog and leaves Edge open
node desktop\codebyai\bridge.mjs --until-key

# CLI fallback: scan the public lists for a free HTTP exit
node desktop\codebyai\bridge.mjs --signup 1 --free

# signup through one exit you already trust
node desktop\codebyai\bridge.mjs --signup 1 --proxy 203.0.113.10:8080

# a paid/authenticated exit: full curl proxy URLs are accepted
node desktop\codebyai\bridge.mjs --signup 1 --proxy "https://user:pass@proxy.example.com:6889"
node desktop\codebyai\bridge.mjs --signup 1 --proxy "socks5h://user:pass@proxy.example.com:6890"
```

`--proxy` sends both the registration and the key claim through that one exit.
A bare `host:port` is treated as `http://`; `http`, `https`, `socks5` and
`socks5h` URLs with `user:pass@` credentials are passed to curl untouched. The
browser, both Turnstile widgets and the mailbox stay on this PC's connection.

In the desktop app the control center has a **CodeByAI** page: the host starts
this bridge itself, `CBAI_HOME` points at `%LOCALAPPDATA%\freeclaude\codebyai`,
and `GET /api/host/codebyai` plus `/api/host/codebyai/signup` drive it from the
UI. Signup uses the shared route from the Proxy page: the host resolves it and
passes the exits to `POST /signup { count, proxies }`. **Direct** (an empty
list) uses this PC's address. Either way Edge, both Turnstile widgets and the
mailbox stay direct; only the registration and key-creation POSTs leave
through a route exit, because those are the calls whose per-address caps decide
whether the key has balance. Each exit is tried in turn until a key with the
`$0.50` bonus verifies, so one dead or already-claimed exit does not throw the
account away. `--free` remains a CLI-only fallback that scans the public
lists with `proxies.mjs`.
`--until-key` is the hand-inspection path: everything is automated up to the key
dialog, which is left for a person to click.

`Start codebyai.cmd` in the project root is the same server with `node` on PATH.

## HTTP surface

```
GET  /health                 -> { ok, signingUp, accounts, keys }
GET  /keys                   -> masked account rows
GET  /v1/models              -> { object: "list", data: [...] }   (cached 10 min)
POST /v1/chat/completions    -> streams the upstream SSE body
POST /signup { count, proxies? } -> { jobId }     (shared route exits; empty = direct)
POST /signup { count, proxy }    -> { jobId }     (one explicit exit, CLI pace)
GET  /jobs/:id               -> { status, error, accounts, logs }
```

`/v1/chat/completions` rotates accounts on 401/402/403/429 and forwards the
first successful stream. Keys never reach the page.

## The two Cloudflare checks

Both are Turnstile widgets in a cross-site iframe. Input sent to the page
target never reaches that iframe, so the flow attaches to the challenge's own
renderer target (`Target.setDiscoverTargets`, then `Target.attachToTarget`)
and dispatches the mouse press/release there, in the frame's own coordinates.
That click is a real, trusted mouse event inside the widget.

1. **Turnstile on `/signup`.** Compact widget, about 150x140. The flow clicks
   the checkbox, reads `cf-turnstile-response`, and reloads (up to twice) if
   the site reports "verification unavailable" or the frame never mounts.
2. **Turnstile on the first API key.** The dashboard does not always open the
   key dialog, and a promo overlay can sit on top, so `openKeyDialog()` closes
   the promo and presses "Create a key and claim $0.50". The dialog's widget is
   the normal 372x65 one. After it clears, the flow types a description into the
   dialog's **Key Name** field and presses **Create key & claim $0.50** itself.
   A CDP `Fetch` interceptor catches the POST the page sends and forwards it
   through the route exits, then fulfils the request
   with the real response, so the dialog finishes as it would for a person and
   the `$0.50` is credited to an exit rather than this PC's address.
   `REWARD_VERIFICATION_REQUIRED` re-waits and retries, and
   `REWARD_RATE_LIMITED` falls back to `/api/user/api-keys` (a key without the
   `$0.50` bonus) so the account is still complete. Every new key is probed with
   one chat request; a 403 quota answer marks it unusable so the run moves on
   instead of reporting a dead key.

No challenge is solved by cracking anything: both are answered by the real
browser session that owns the cookies.

## Notes

- `CBAI_PORT` overrides the port, `CBAI_PROFILE` the Edge profile,
  `CBAI_EDGE` the binary, `CBAI_MAIL` (mailtm | mailgw | guerrilla) the provider.
- A cold profile is more suspicious than a warm one. The flow reuses
  `profiles/edge` and only clears cookies between accounts so the previous
  session does not leak into the next registration.
- If a disposable domain is refused at registration, pin another provider with
  `--mail`; the JSONL failure row records the reason.
