# freeclaude

One window for the Infinall, GPTree and APIModels lanes, the chat and a Create
workspace. Plain HTML, CSS and JavaScript — no framework, no build step. This
folder is a standalone build of the unified freeclaude desktop UI.

## Run it

### Preview (no desktop app)

Open `index.html` directly, or serve the folder:

```powershell
cd C:\freeclaude
python -m http.server 8899 --bind 127.0.0.1
```

Then open <http://127.0.0.1:8899/>.

When `/api/state` is not answered, `mock.js` takes over and the app shows a
**Preview data** badge. In preview:

- the lane reports **stopped** — nothing pretends the bridge is running;
- model names and context windows come from the real lane catalogues;
- chat answers are generated locally, stream word by word, and say so;
- Create says the Infinall lane is offline instead of pretending to render;
- Start lane, the dashboard and the settings controls need the desktop app.

### Live (desktop app)

`desktop\` is the real host. It serves this folder, starts the lane bridges
(GPTree, APIModels and Infinall) and runs the same `chat_server` backend the
old app used. Run it with:

```powershell
cd C:\freeclaude
.\Start freeclaude.cmd
```

or directly:

```powershell
cd C:\freeclaude\desktop
.\freeclaude.cmd
```

- `freeclaude.cmd` starts with `pythonw` and no console.
- `freeclaude-console.cmd` keeps the console for debugging.
- `build.cmd` produces `dist\freeclaude\freeclaude.exe` (PyInstaller, onedir).
  It bundles this UI, the backend, the bridge and, when Node is on `PATH`,
  `node.exe`, so the folder can be copied to another PC.

The host opens the chat as a chromeless Edge app window. That window is the
whole app: the control center is the side panel inside it, and its Start lane,
Save exit, host settings and log buttons call the local host directly. There is
no second native window to find or point at.

On first run the lane starts automatically and the status you see is the real
bridge health, not a sample. With no saved proxy the guest session uses this
PC's IP (five messages a day). The **Proxy** page has one exclusive route
selector with four choices:

- **Direct** - this PC's IP, five guest messages a day. This is the default: it
  needs nothing and works on a fresh install.
- **Proxy list** - the free shared public list, no key needed. The fallback for
  more messages, at the cost of shared and often dead exits.
- **SimplyProxies** - your own account: the dashboard's username, password and
  TLS endpoint (`proxy.simplyproxies.com:6889`). Connections to the proxy run
  over TLS, and the exit IP rotates upstream on each new guest session.
- **Custom** - your own proxy with username and password, plus a **TLS to the
  proxy** tick box for providers that only answer HTTPS on the proxy port.

The selected route is highlighted immediately and restored on the next launch.
Infinall, GPTree and APIModels share this one route, so there is nothing to
configure per lane.
**Test route** makes a real request through the saved route and reports the
HTTP status, exit IP and time, so a broken route is visible before you start
the lane. SimplyProxies and custom-proxy passwords are stored with Windows
DPAPI and are never returned to the page.
Closing the chat window stops the host and the lane shortly afterwards; the
same thing happens immediately with **Settings → Quit freeclaude**.

The **Infinall** page creates an account with a disposable inbox and starts a
second bridge on port 8794. Its seven models join the chat picker. The same
saved proxy route serves both lanes.

The **GPTree** page creates an account and starts a third bridge on port 8799.
GPTree models join the chat picker, and the desktop system prompt is installed
on the account as a real persona so the model actually follows it. The bridge
speaks a JSON tool form (`{"tool":"bash","arguments":{…}}`) because GPTree's
filter kills the usual `<tool_call>` block, and turns it back into normal
OpenAI `tool_calls`. Its signup uses the shared route from the Proxy page; when
the exit needs credentials or TLS to the proxy itself, a local CONNECT relay
sits between headless Chrome and the exit. Accounts and tokens live in
`%LOCALAPPDATA%\freeclaude\gptree`.

The **APIModels** page creates an account with a temp.tf mailbox on the real
hotmail.com / outlook.com pool (never a disposable domain), confirms the $0.20
starter credit and mints an `sk_` API key. One run uses the shared proxy route
for signup; a fresh exit IP is what triggers the starter credit. If APIModels
asks for a Turnstile challenge, a hidden Edge/Chrome window clears it through
the same exit. Its models join the chat picker through a loopback bridge on
port 8800, which sends requests to `https://api.apimodels.app/v1` and rotates
saved keys on 401/402/403. Accounts and keys live in
`%LOCALAPPDATA%\freeclaude\apimodels`. Both GPTree and APIModels have an
**Automatically delete dead accounts** toggle, a **Delete dead accounts**
button and a per-account **Delete** button. A rejected or out-of-credit key is
marked dead in `state/accounts.jsonl` (and removed at once when autodelete is
on); deleting removes only the saved credentials from this app.

The **Create** tab is covered by a **Soon** overlay for now, while the image
and voiceover studio is finished. The workspace, bridge and job code remain in
place under the overlay, so removing it brings the tab back. When it is live,
**Image** turns a prompt and an aspect ratio into a PNG with the model picker
defaulting to GPT Image 2.5 Flare, and **Voiceover** gives the full audio studio
— engine, voice, language, emotion style (for expressive voices), speed, pitch
and ad length — then saves the MP3. Files are downloaded into
`%LOCALAPPDATA%\freeclaude\media`, so they stay available after the session
ends. The status line says whether port 8794 is up, and the Generated list
keeps View, Reuse and Delete for each file.

The built app is already at `desktop\dist\freeclaude\freeclaude.exe`; rebuild
with `build.cmd` after changing the UI or backend.

| Desktop file | Purpose |
| --- | --- |
| `desktop\freeclaude.py` | Entry point. |
| `desktop\host.py` | Serves the UI, owns the lanes, exposes host settings to the panel. |
| `desktop\backend\` | Vendored `chat_server`, attachments, tools, netcheck. |
| `desktop\infinall\` | Infinall lane, account generator and media bridge. |
| `desktop\gptree\` | Vendored gp-signup pipeline plus the GPTree chat bridge. |
| `desktop\apimodels\` | APIModels signup/claim/key scripts, Turnstile fallback and chat bridge. |
| `desktop\build.cmd` | Builds a self-contained `dist\freeclaude\`. |

Settings, logs and the chat port live in `%LOCALAPPDATA%\freeclaude`; each
lane writes its own log under `%LOCALAPPDATA%\freeclaude\<lane>`.


## What is where

| File | Purpose |
| --- | --- |
| `index.html` | The chat shell plus the control center side panel. |
| `app.js` | Chat, SSE reader, model picker, conversations, day/night. |
| `launcher.js` | Control center pages: Proxy, Models, Connections, Settings. |
| `create.js` | Create workspace: image and voice jobs, preview, history. |
| `create.css` | Create workspace styles. |
| `mock.js` | Preview API: same routes, real catalogue, honest stopped state. |
| `theme.css` | Vendored Claude-style design tokens. |
| `app.css`, `style.css` | Chat shell, sidebar, composer, picker, preview styles. |
| `launcher.css` | Control center surfaces. |

## API contract

The app uses the same loopback endpoints as the desktop chat:

- `GET /api/state` — lanes, families, models, network
- `GET /api/health` — app and port
- `POST /api/chat` — `{lane, family, mode, tools, messages}` → SSE
  (`meta`, `retry`, `notice`, `approval`, `tool_start`, `tool`, `error`,
  `done`, plus OpenAI `choices[0].delta.content`)
- `POST /api/approve` — `{id, decision}` where decision is `once|always|deny`
- `POST /api/upload`, `POST /api/extract` — attachments
- `POST /api/start-lane` — `{lane}`
- `GET /api/host` — lane health, proxy route, paths, session
- `POST /api/host/proxy`, `POST /api/host/proxy/clear` — save or clear the route
- `POST /api/host/proxy/test` — real request through the saved route
- `POST /api/host/settings` — lane port and launch behaviour
- `POST /api/host/start-lane`, `POST /api/host/stop-lane`,
  `POST /api/host/restart-lane`
- `GET /api/host/gptree`, `POST /api/host/gptree/run|stop|lane|accounts` — GPTree page
- `GET /api/host/apimodels`, `POST /api/host/apimodels/run|stop|lane|accounts` — APIModels page
- `GET /api/host/log?lines=180` — bridge log tail
- `POST /api/host/open` — `{target: "data" | "logs" | "dashboard"}`
- `POST /api/host/leaving` — the chat window is closing
- `POST /api/ping` — keepalive
- `POST /api/quit` — stop the lane and exit

Create talks to the Infinall bridge on loopback port 8794, not to host routes:

- `GET /health` — lane state, account email, proxy count
- `POST /create` — `{kind: "image", prompt, aspect}` or
  `{kind: "voice", text, voice, engine}` → `{jobId, statusUrl}`
- `GET /jobs/<id>` — `{status, progress, message, url}` until `ready` or `failed`
- `GET /media/<file>` — the saved PNG or MP3
- `POST /v1/chat/completions` — the OpenAI-compatible chat endpoint

The panel never receives a saved password or endpoint list. `GET /api/host`
reports only whether a password exists and how many endpoints are saved
(`hasPassword`, `count`); leaving the field blank when saving keeps it. Secrets
are encrypted with Windows DPAPI, so `settings.json` holds ciphertext, not the
password.

## Appearance

One theme, Claude. The rail switch, Settings → Appearance and `Ctrl+J` all flip
between day and night. The choice is stored in the keys the desktop app already
uses:

- `freeclaude.theme` = `light` | `dark`
- `freeclaude.theme.name` = `claude`

Conversations and the selected family/mode are stored per chat in
`localStorage` (`freeclaude.chats.v1`, `freeclaude.active.v1`).

## Notes

- Three lanes ship in this build: GPTree, APIModels and Infinall. Create a free
  account on the GPTree and APIModels pages; GPTree carries Claude-family and
  other free models with tools and a persona, APIModels carries the catalogue
  from `api.apimodels.app`, and Infinall stays parked while its servers are
  down. The **Create** tab is a separate image/voice workspace behind a Soon
  overlay, not account signup.
- Infinall stores its refresh cookie in the app's data folder and rotates it on
  every refresh. The bridge writes the new cookie back, so a long session does
  not die after fifteen minutes.
- Create files live in `%LOCALAPPDATA%\freeclaude\media`. Clearing the
  Generated list in the page does not delete those files.
- The proxy route lives in the desktop host as `proxy.mode`. The Proxy page
  edits it in place; a saved password or endpoint list is never sent back to
  the page. SimplyProxies and Custom serve every lane: the free list rotates per
  signup attempt, and Direct uses this PC's IP. A custom host and credentials are
  still supported, including an Oxylabs host typed by hand and an HTTPS proxy
  endpoint with the TLS box ticked.
- SimplyProxies forwards the connection without re-signing TLS, so it sees the
  chat traffic it carries and can log it. It is a proxy, not a privacy tool.
- APIModels is a paid API with a small trial balance: the $0.20 starter credit
  is normally granted once per person and IP, so sign up from **Direct** on a
  fresh address. The bridge rotates saved `sk_` keys on 401/402/403, and a key
  that is out of credit is marked dead. GPTree and APIModels both have an
  **Automatically delete dead accounts** toggle plus sweep and per-account
  delete buttons; account rows live in `state/accounts.jsonl` under each lane's
  data folder.
- The control center is a side panel over the chat, not a second app. There is
  no separate home screen or native window; opening it lands on Proxy and the
  chat stays in place behind it. It follows the same day / night switch.
- Connections lists the common clients that accept an OpenAI-compatible base
  URL: OpenCode, Codex CLI, Cursor, Cline, Roo Code, Continue, Aider, Zed and
  Kilo Code. Claude Code and Windsurf are listed as not-yet, with the reason.
- freeclaude is an independent, unofficial client. It is not affiliated with,
  endorsed by, or supported by Anthropic or any model provider. Model and
  product names belong to their owners and describe compatibility only.
