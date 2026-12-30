<div align="center">

<img src="docs/assets/app-chat.jpg" alt="freeclaude desktop app" width="780" />

# freeclaude

**A local-first Windows desktop client and control center.** Chat through Viktor, create images, video and audio with 1min.ai, and let the bundled MailFarm handle signup mailboxes. No API key, no installer and no separate runtime installs.

[![Release](https://img.shields.io/github/v/release/HipeopleH/free-claude?style=for-the-badge&color=e07a5a&label=release)](https://github.com/HipeopleH/free-claude/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/HipeopleH/free-claude/total?style=for-the-badge&color=2ea043&label=downloads)](https://github.com/HipeopleH/free-claude/releases)
[![Stars](https://img.shields.io/github/stars/HipeopleH/free-claude?style=for-the-badge&color=58a6ff&label=stars)](https://github.com/HipeopleH/free-claude/stargazers)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078d4?style=for-the-badge&logo=windows11&logoColor=white)](#requirements)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg?style=for-the-badge)](https://www.gnu.org/licenses/gpl-3.0)

</div>

---

## freeclaude 2.0.2.7

This is the **2.0** release line and almost everything changed since 1.9.x. The GPTree, APIModels, Infinall and old Capriole chat lanes are gone. **Viktor** is now the only chat lane, **1min.ai** powers the Create tab only, and **MailFarm** runs inside the app to create its own mail setup from scratch.

**2.0.2.7** fixes two blockers found while verifying the Viktor signup fix: MailFarm now rotates to a fresh ddnss account automatically when the free 5-host limit is reached (standalone `MailFarm.exe` rebuilt and bundled copy updated), and the accidentally dropped `_live_domains()` helper is restored so address reuse works again. Fresh random domains now prefer `myddnss.de` by default (override with `VIKTOR_DDNSS_ROOTS`). It includes everything from **2.0.2.6** (Viktor signup uses the domain's primary catch-all address so codes arrive), **2.0.2.5**, **2.0.2.4**, **2.0.2.3**, **2.0.2.2**, **2.0.2.1**, **2.0.2**, **2.0.1-beta**, **2.0.0-fix** and **2.0.0**.

**2.0.2.6** fixed Viktor signup codes going missing: after minting a fresh ddnss domain, freeclaude now uses that domain's existing catch-all address (e.g. `label@label.myddns.de`) instead of `/api/v1/addresses` minting a second address, a dedicated inboxes.com mailbox, and an extra `forward-email=local:dest` alias. In 2.0.2.5 the second inbox could land on a provider Forward Email didn't deliver to (`replyloop.com`), so the code sat in the domain's primary inbox unseen while the standalone MailFarm showed the same domain receiving mail.

**2.0.2.5** made every MailFarm build ddnss-only — DNSHE roots (`cc.cd`, `ccwu.cc`, `bbroot.com`) are disabled in both the bundled MailFarm and the standalone MailFarm app, saved DNSHE/dynv6 suffixes migrate to `ddnss.eu`, and the root picker only lists ddnss suffixes. It also speeds up Viktor signup: the carousel Continue button is spammed as soon as it is clickable, the post-code wait drops from 12s to 1.5s (`VIKTOR_OTP_ENTRY_DELAY_MS` still overrides), typing/click delays are much shorter, and MailFarm domain/inbox polling is 3-5x faster. It includes everything from **2.0.2.4**, **2.0.2.3**, **2.0.2.2**, **2.0.2.1**, **2.0.2**, **2.0.1-beta**, **2.0.0-fix** and **2.0.0**.

**2.0.2.4** fixed the Viktor model picker so it lists every model and reasoning depth from Viktor's own model settings instead of only the lone "Viktor" fallback. The bridge had been sending a browser-like User-Agent on Node.js requests, which Cloudflare treats as a bot and answers with an HTTP 403 HTML block page; removing that mismatched header restored the model catalogue and chat requests.

**2.0.2.3** made MailFarm ddnss-only and rotated to a fresh random ddnss domain when Viktor rejects the address as disposable (`signup_refused`), retrying up to four extra domains by default. Setup and the 1min.ai flow also ignore old live dynv6 domains.

**2.0.2.2** fixed signup verification codes never arriving for MailFarm addresses: dynv6's authoritative DNS stopped serving TXT records for new zones, so Forward Email dropped every message. MailFarm now provisions new domains on ddnss (starting with `*.ddnss.eu`) and automatically creates its own ddnss account through a headless browser with no VoidCaptcha key required.

Everything needed at run time ships inside the download: the Node.js runtime, the Playwright driver with headless Chromium, MailFarm's local API and all lane bridges. You do not install Node.js, Playwright, Selenium or MailFarm.

## Download

Grab the latest release from **[github.com/HipeopleH/free-claude/releases/latest](https://github.com/HipeopleH/free-claude/releases/latest)**.

| File | Size | What it is |
| --- | --- | --- |
| [`freeclaude-2.0.2.7-win64.zip`](https://github.com/HipeopleH/free-claude/releases/download/v2.0.2.7/freeclaude-2.0.2.7-win64.zip) | 388.1 MB | The desktop app: Chat, Create, Setup and the control center. |
| [`SHA256SUMS.txt`](https://github.com/HipeopleH/free-claude/releases/download/v2.0.2.7/SHA256SUMS.txt) | 96 bytes | Checksum for the archive. |

SHA-256:

```text
EF47ADE30236EEA8AE7C19B7FD7207E48F88D084BF0130E8454FA451AB3024F3  freeclaude-2.0.2.7-win64.zip
```

Verify after downloading (PowerShell):

```powershell
Get-FileHash .\freeclaude-2.0.2.7-win64.zip -Algorithm SHA256
```

The full changelog is in [`RELEASE_NOTES.txt`](source/v2.0.2.7/desktop/release/RELEASE_NOTES.txt) (also shipped as `RELEASE_NOTES.txt` beside `freeclaude.exe`). The matching source snapshot is [`source/v2.0.2.7`](source/v2.0.2.7). The previous `v2.0.2.6`, `v2.0.2.5`, `v2.0.2.4`, `v2.0.2.3`, `v2.0.2.2`, `v2.0.2.1`, `v2.0.2`, `v2.0.2-beta`, `v2.0.1-beta`, `v2.0.0-fix` and `v2.0.0` releases and snapshots stay online.

## Requirements

- **Windows 10 or 11, 64-bit.**
- **Microsoft Edge** installed (Viktor runs a native Edge window off-screen for signup).
- An internet connection. No API key or captcha key is required; MailFarm registers its own ddnss account automatically.
- No installer. Unzip `freeclaude-2.0.2.7-win64.zip` anywhere writable and run `freeclaude\freeclaude.exe`.
- The build is unsigned, so Windows SmartScreen may show *"Windows protected your PC"*: choose **More info -> Run anyway**.

## Quick start

1. Download and unzip `freeclaude-2.0.2.7-win64.zip`.
2. Run `freeclaude\freeclaude.exe`. The chat window opens; the control center lives inside it (the **Setup** button in the sidebar).
3. Open **Setup** and press **Set everything up**. Setup runs five steps in order and only does what is still missing:
   1. **Check the proxy route** - optional. Direct is the recommended default; a missing or failing Crawlbase/Custom route falls back to Direct with a warning. Viktor never uses a proxy.
   2. **Set up MailFarm** - automatic. Bundled MailFarm creates its own ddnss account (headless-browser signup on a temp-mail.io inbox), provisions a live domain on a random `*.ddnss.*` root backed by a throwaway inboxes.com inbox, and needs no VoidCaptcha key.
   3. **Create a 1min.ai account** - mints a fresh MailFarm address, signs up and verifies the account, and saves its API key for the Create tab.
   4. **Create a Viktor account** - uses MailFarm and native Edge running off-screen (no visible window, taskbar button or tray popup). Always direct.
   5. **Check saved accounts + start services** - validates 1min.ai keys, refreshes them only when broken, then starts or restarts the 1min.ai and Viktor services.
4. Go back to **Chat**, pick a model and start typing; switch to **Create** for images, video and audio.

You can close the control center while Setup is running; the host keeps working in the background and the button resumes where it left off.

## Screenshots

| Setup | Proxy (optional) |
| --- | --- |
| ![Setup](docs/assets/app-setup.jpg) | ![Proxy](docs/assets/app-proxy.jpg) |
| **Viktor** | **1min.ai** |
| ![Viktor](docs/assets/app-viktor.jpg) | ![1min.ai](docs/assets/app-onemin.jpg) |
| **MailFarm** | **Create** |
| ![MailFarm](docs/assets/app-mailfarm.jpg) | ![Create](docs/assets/app-create.jpg) |

The optional **Bright Data** page (1min.ai browser only): [`docs/assets/app-brightdata.jpg`](docs/assets/app-brightdata.jpg).

## What's new in 2.0.2.7

- **ddnss host-limit recovery (2.0.2.7).** A free ddnss account only holds five hosts. When a new domain hit `HTTP 422 host_limit_reached`, every retry failed before Viktor even opened the browser. MailFarm now registers a fresh ddnss account automatically and creates the domain there; the standalone `MailFarm.exe` was rebuilt with the same fix.
- **Live-domain lookup restored (2.0.2.7).** `_live_domains()` was accidentally removed in 2.0.2.3 while callers still used it, breaking address reuse with `'Viktor' object has no attribute '_live_domains'`. Newest live readable domains are selected again.
- **Fresh domains prefer `myddnss.de` (2.0.2.7).** Override with `VIKTOR_DDNSS_ROOTS` if you want another root. Viktor verify refusals now log the HTTP status/retry hint, and `VIKTOR_OTP_TYPE_DELAY_MS` can tune OTP typing speed. **Note:** Viktor may still return `signup_refused` for a risky exit IP (for example after several signups or on a flagged VPN exit); switching VPN servers or retrying later resolves that while the code itself arrives in MailFarm.
- **Viktor signup codes arrive again (2.0.2.6).** freeclaude now signs Viktor up with the newly minted domain's existing catch-all address (the same `label@label.myddns.de` address the standalone MailFarm shows) instead of adding a second address, a dedicated inboxes.com mailbox, and a per-address `forward-email=` alias. That second inbox could land on a provider Forward Email didn't deliver to, so the code never reached MailFarm even though the domain's primary inbox was fine.
- **DNSHE is gone from every MailFarm build (2.0.2.5).** The standalone MailFarm app and the bundled core both refuse DNSHE roots (`cc.cd`, `ccwu.cc`, `bbroot.com`). New domains always use a ddnss suffix, random auto-minting picks a random ddnss root, saved DNSHE/dynv6 base suffixes migrate to `ddnss.eu`, and the DNSHE account UI is removed. This stops `*.cc.cd` domains from being created when freeclaude attaches to a standalone MailFarm on port 8765.
- **Viktor signup is faster (2.0.2.5).** The intro carousel Continue button is clicked as soon as it is clickable with no dead pauses, the post-code wait defaults to 1.5s instead of 12s (`VIKTOR_OTP_ENTRY_DELAY_MS` / `otpDelayMs` can override it), typing and click delays are shortened, MailFarm domain/inbox polling runs 3-5x faster, and the signup no longer waits 2.5s after landing before reading cookies.
- **Viktor's full model list is back (2.0.2.4).** The model picker loads Viktor's model settings and lists every available model and reasoning depth (Claude, GPT, Gemini, Grok, DeepSeek, Kimi, GLM and the Cheap preset) instead of only the default "Viktor" entry. Cloudflare was blocking the bridge's model-settings request with an HTTP 403 HTML page because the bridge sent a browser-like User-Agent over Node.js; the bridge now sends its natural request headers, and the same fix covers thread creation, messages and model selection.
- **Viktor retries on disposable-email rejection (2.0.2.3).** When Viktor refuses an address (`signup_refused`), Viktor now excludes that domain, mints a fresh random `*.ddnss.*` domain and tries again, up to four extra domains per run (`VIKTOR_DISPOSABLE_RETRIES`). Fresh domains start on a randomly chosen ddnss root and 10-character label instead of reusing an old live domain.
- **Bundled MailFarm is ddnss-only (2.0.2.3).** DNSHE (`cc.cd`, `ccwu.cc`, `bbroot.com`) is disabled in the bundled build; saved DNSHE or dynv6 base suffixes fall back to `ddnss.eu`. Setup and the 1min.ai signup flow also create fresh random ddnss domains and ignore old live dynv6 zones.
- **MailFarm API random-root support (2.0.2.3).** `POST /api/v1/domains` accepts `{"root":"random","provider":"ddnss"}` (with `roots`, `excludeRoots` and `excludeDomains`) and `GET /api/v1/ddnss` reports the supported ddnss suffixes. The bundled core is synced with MailFarm 1.2.0, including per-address inboxes and alias records.
- **Verification codes arrive again (2.0.2.2).** dynv6's authoritative DNS stopped serving TXT records for new zones, so Forward Email dropped every message. MailFarm now creates new domains as `*.ddnss.eu` hosts with Forward Email MX + `forward-email=` TXT records: a suffix accepted by both Viktor and 1min.ai. Legacy `*.dynv6.net` registry entries keep working, and saved `base_suffix=dynv6.net` settings fall back to `ddnss.eu`.
- **Automatic ddnss account setup (2.0.2.2).** On a clean install MailFarm registers its own ddnss account on a temp-mail.io inbox, confirms the e-mail in a headless browser and saves the session. No VoidCaptcha key is needed for this flow (the field remains optional for legacy dynv6 refreshes).
- **inboxes.com HTTP 429 handled (2.0.2.2).** Mailbox create/read/delete calls honor `Retry-After` with bounded retries instead of failing a signup during a rate-limit burst.
- **Viktor email form recovery (2.0.2.1).** Signup now retries "Continue with email" with full actionability checks when a late consent layer or UI animation swallows the click, dismisses consent overlays in more languages, waits longer for the email input, and detects email fields across languages and child frames instead of failing with "Work email field missing on the signup page."
- **Show thinking box (2.0.2).** Model reasoning is streamed separately from the answer and appears in its own collapsible "Show thinking" box instead of being mixed into the reply.
- **Stronger freeclaude prompt (2.0.2).** The assistant stays freeclaude rather than role-playing as Viktor, never invents names for the user, keeps private planning out of the visible answer, and handles MCP/local tool and attachment text instructions more clearly.
- **Non-English Windows and slow dynv6 (2.0.2).** Viktor signup launches Edge in English and accepts localised picker labels; MailFarm address minting no longer calls dynv6 and works while dynv6 is slow or down; dynv6 key checks time out quickly and keep using the saved key.
- **Viktor is the only chat lane.** GPTree, APIModels, Infinall and the old Capriole lane were removed. Chat, tools, MCP servers, the side browser, the preset picker and saved Viktor logins all work through Viktor. 1min.ai is used only by the Create tab.
- **Viktor signs up and runs without a proxy.** Signup uses bundled MailFarm addresses plus native Microsoft Edge running off-screen, and both signup and chat connect directly from this PC. The Proxy tab never touches Viktor.
- **1min.ai Create studio.** Generate images, video and audio, with credit quotes, job history and a local media library. The 1min.ai lane creates accounts end to end through MailFarm.
- **Bundled MailFarm.** Runs inside freeclaude on `127.0.0.1:8765`. On a clean install it registers its own ddnss account automatically and provisions live `*.ddnss.*` domains (random root and label) with readable inboxes (legacy `*.dynv6.net` entries stay supported). No ddnss, dynv6, Forward Email or MailFarm credentials are required from you, and no operator credentials ship with the app.
- **Fresh-install Setup is unblocked.** A guided 5-step run where Direct is a valid route and a failing Crawlbase/Custom route switches back to Direct automatically.
- **Optional Proxy and Bright Data.** The Proxy page (Direct, free Proxy list, Crawlbase, Custom) is optional and is used only for 1min.ai signups; Viktor never uses it. Bright Data is an optional 1min.ai-only browser and now uses only the zone username and password you enter yourself.
- **Auto-create on low funds.** A fresh Viktor login is created automatically when every saved login runs out of funds (one at a time, with a cooldown). A fresh 1min.ai account is created when a picked Create model costs more than the best saved account can cover. Both can be toggled on their pages.
- **Account housekeeping.** Delete individual 1min.ai or Viktor accounts, or remove dead ones in one click. Saved logins are validated in the background instead of being re-provisioned while healthy.
- **Bundled runtimes, enforced.** The release contains Node.js, the Playwright driver with headless Chromium and all lane bridges. The build fails if `node.exe` cannot be bundled, and the packager refuses builds that miss bundled runtimes or contain saved accounts or credentials.
- **MailFarm address-minting fix (2.0.1-beta).** Address creation accepts the 2.0 MailFarm API's successful reply again, requires a live domain, and a slow or failed live dynv6 key check falls back to the cached local key state instead of hiding a saved VoidCaptcha key.
- **MailFarm retry fix (2.0.0-fix).** A pending or errored MailFarm domain is resumed on retry instead of creating a new random domain, DNS waits up to 300 seconds with resolver diagnostics, and the MailFarm page offers Retry for domains still waiting on dynv6 DNS.
- **Sanitized status report.** The Help page generates a status report with tokens, passwords, keys and raw emails removed.

The complete list, including setup and network notes, is in the [release notes](source/v2.0.2.7/desktop/release/RELEASE_NOTES.txt).

## What is inside

- **Chat** - streaming chat on Viktor through your saved Viktor accounts, with presets, attachments, conversation history, `/` commands and tool calls.
- **Create** - images, video and audio through 1min.ai, with live credit quotes, balances and a local gallery.
- **MailFarm** - the bundled catch-all mail relay behind `*.ddnss.eu` (legacy `*.dynv6.net` supported): ddnss account management, domain provisioning, a readable inbox and live logs.
- **Viktor** - end-to-end Viktor signup, saved-login validation, account deletion and low-funds auto-create.
- **1min.ai** - end-to-end 1min.ai signup, key validation and refresh, account deletion and cost-based auto-create.
- **Proxy** - optional shared route (Direct, free Proxy list, Crawlbase, Custom) and a repair action; never applied to Viktor.
- **Bright Data** - optional remote Scraping Browser for 1min.ai only, with encrypted password storage and a live exit-IP test.
- **Models and Tools** - model catalogue and helper tools (MCP servers, HTTP tools and Python plugins).
- **Help** - sanitized status report, quick fixes and data/log folder shortcuts.
- **Side browser** - a small in-app browser panel for pages you want open beside the chat.

## Proxy and network

Keep the **Proxy** tab on **Direct**. If Viktor or 1min.ai refuses this PC's IP or rate-limits it, turn on **your own VPN in Windows** (or on your router) and keep the Proxy tab on Direct.

Crawlbase, the free Proxy list and Custom exits remain available, but a proxy is never required. Setup tests the route you picked and switches a failing Crawlbase/Custom route back to Direct with a warning while keeping your saved settings. **Viktor never uses any proxy**, and the Proxy tab is never applied to it. Bright Data is optional and only affects the 1min.ai browser.

Crawlbase is a proxy route only, never a model provider. If Crawlbase later refuses its token, the app deletes the dead token and asks for a new one.

## Where your data lives

Runtime data lives outside the app folder in **`%LOCALAPPDATA%\freeclaude`**. Set `FREECLAUDE_DATA` to use another folder. A brand-new data folder starts clean: no accounts, no domains and no mail credentials.

| Path | Contents |
| --- | --- |
| `settings.json` | App settings, optional proxy/Bright Data settings, encrypted secrets |
| `onemin\onemin-accounts.json` | Saved 1min.ai accounts and API keys |
| `viktor\viktor-accounts.json` | Saved Viktor logins |
| `mailfarm\` | MailFarm state: `ddnss_account.json`, `dynv6_account.json`, `fe_session.json`, `domains.json`, `settings.json` |
| `host\` | Service logs and runtime state |
| `chat\` | Chat uploads, attachment cache and chat-window profile |
| `crawlbase\` | Crawlbase token automation state |

Passwords and API secrets are protected with Windows DPAPI and are never returned to the page. Chat history is kept in the app window's own local storage. Deleting `%LOCALAPPDATA%\freeclaude` resets the app completely. Runtime data is never stored in the repository or the release zip.

Progress from a 1.9.x data folder is left in place; freeclaude 2.0.2.7 starts its new lane data alongside it.

## Run from source (preview only)

The UI is plain HTML, CSS and JavaScript. You can open `index.html` directly in a browser to preview it without the desktop host. Preview mode shows a **Preview data** badge, reports every lane as stopped and generates sample chat answers locally.

The real app needs the desktop host and the bundled runtimes; use a release zip or build it yourself.

## Build from source

Building is only needed if you change the app. Build PC requirements: Windows, Python 3.14 with `pyinstaller` and the Python dependencies used by the host, plus Node.js on `PATH` (its `node.exe` is copied into the build; the build fails rather than shipping without it).

```bat
cd desktop
build.cmd
```

Output: `desktop\dist\freeclaude\freeclaude.exe` plus a self-contained `_internal` folder (UI, backend, Playwright driver and bundled headless Chromium, OpenCV, vendored MailFarm, lane bridges) and `node\node.exe`.

Package the release zip and checksum (the version is read from `APP_VERSION` in `desktop\host.py`; current version **2.0.2.7**):

```powershell
cd desktop
powershell -ExecutionPolicy Bypass -File package-release.ps1
```

That writes `dist\freeclaude-2.0.2.7-win64.zip` and `dist\SHA256SUMS.txt`. The packager refuses builds missing `node.exe`, the Playwright Chromium or the lane bridges, and refuses builds containing saved accounts, `ddnss_account.json`, `dynv6_account.json`, `fe_session.json` or logs.

## Repository layout

| Path | Purpose |
| --- | --- |
| `docs/assets/` | Screenshots used in this README |
| `source/v2.0.2.7/` | Clean source snapshot for 2.0.2.7 |
| `source/v2.0.2.6/` | Clean source snapshot for 2.0.2.6 |
| `source/v2.0.2.5/` | Clean source snapshot for 2.0.2.5 |
| `source/v2.0.2.4/` | Clean source snapshot for 2.0.2.4 |
| `source/v2.0.2.3/` | Clean source snapshot for 2.0.2.3 |
| `source/v2.0.2.2/` | Clean source snapshot for 2.0.2.2 |
| `source/v2.0.2.1/` | Clean source snapshot for 2.0.2.1 |
| `source/v2.0.2/` | Clean source snapshot for 2.0.2, kept unchanged |
| `source/v2.0.2-beta/` | Clean source snapshot for 2.0.2-beta, kept unchanged |
| `source/v2.0.1-beta/` | Clean source snapshot for 2.0.1-beta, kept unchanged |
| `source/v2.0.0-fix/` | Clean source snapshot for 2.0.0-fix, kept unchanged |
| `source/v2.0.0/` | Clean source snapshot for 2.0.0, kept unchanged |
| `source/v1.9.5/` - `source/v1.9.7/` | Earlier source snapshots, kept unchanged |
| `THIRD-PARTY-NOTICES.md` | Bundled and referenced third-party components |
| `LICENSE` | GNU General Public License v3.0 |

Inside the snapshot:

| Path | Purpose |
| --- | --- |
| `index.html`, `app.js`, `launcher.js`, `mock.js`, `create.js`, `slash.js` and CSS | App shell, chat UI, Create studio, control center and preview mode |
| `desktop/host.py` | Local host API, routes, optional proxy, Bright Data config, startup bootstrap |
| `desktop/setup_flow.py` | Guided 5-step Setup flow |
| `desktop/viktor_lane.py`, `desktop/viktor/` | Viktor signup lane and its bridge |
| `desktop/onemin_lane.py`, `desktop/onemin_auto.py`, `desktop/onemin_media.py`, `desktop/onemin/` | 1min.ai accounts, auto-create, Create studio and bridge |
| `desktop/mailfarm/`, `desktop/mailfarm_bundle.py` | Bundled MailFarm local API and relay |
| `desktop/crawlbase_lane.py` | Optional Crawlbase Smart AI Proxy token automation |
| `desktop/backend/` | Local chat server and tools |
| `desktop/browser_agent/` | Side-browser service |
| `desktop/build.cmd`, `desktop/bundle_browsers.py`, `desktop/package-release.ps1` | Build and release packaging |

## Notes and troubleshooting

- **MailFarm pauses for a VoidCaptcha key.** Create a key at <https://voidcaptcha.com/signup>, paste it on the MailFarm page (or let Setup ask for it), save it and run Setup again.
- **Viktor refused an address as disposable (`signup_refused`)?** v2.0.2.3+ handles this automatically: Viktor rotates to a new random ddnss domain (from `ddnss.eu`, `ddnss.de`, `ddnss.org`, `ddnss.at` and the other hosted roots) and tries again, up to four extra domains per run. If all fail, close the window and start a new signup; if it still fails, try turning on your own VPN in Windows.
- **MailFarm domain stuck on DNS?** Fresh `*.ddnss.*` hosts usually resolve within seconds, and legacy `*.dynv6.net` zones can take several minutes. Wait for the current job to finish, then press **Retry** on the MailFarm page (or run Setup again): it reuses the same domain, inbox and address instead of creating a new one.
- **Forward Email may greylist the first message** from a new domain for a few minutes; signup waits and retries automatically.
- **Viktor refused signup or 1min.ai rate-limited this PC?** Turn on your own VPN in Windows and keep the Proxy tab on Direct. Crawlbase Smart AI Proxy can be refused by some sites and is never used for Viktor.
- **Where are the logs?** `%LOCALAPPDATA%\freeclaude\host.log`, the per-service logs under `%LOCALAPPDATA%\freeclaude\host\`, or the **Help** page in the control center.
- **How do I start over?** Close freeclaude, delete `%LOCALAPPDATA%\freeclaude`, and run it again.

## Third-party components and credits

freeclaude bundles or references components under their own licenses: Python, PyInstaller, Node.js, Playwright with headless Chromium, OpenCV, NumPy, Pillow, requests, pydub, SpeechRecognition, cryptography, pywin32, PyYAML, psutil and protobuf/gRPC. See [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) for versions, locations and licenses.

freeclaude is an independent, unofficial project. It is not affiliated with, endorsed by or sponsored by Anthropic, OpenAI, Google, Viktor, 1min.ai, Crawlbase, Bright Data, dynv6, Forward Email, inboxes.com, VoidCaptcha, Node.js, Microsoft or any other provider. Product names belong to their owners.

## License

freeclaude's own source code is licensed under the **GNU General Public License v3.0**. See [`LICENSE`](LICENSE). Third-party components remain under their own licenses.
