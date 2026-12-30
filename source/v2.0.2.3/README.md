# freeclaude 2.0.2.3 - source snapshot

This is the source tree used to build the **freeclaude 2.0.2.3** Windows release.
It is a clean snapshot: no runtime data, no saved accounts, no credentials, no
build outputs and no old release binaries.

For the full feature overview, screenshots, download links and checksums see
the repository's top-level [`README.md`](../../README.md). The complete
changelog since 1.9.x is in [`desktop/release/RELEASE_NOTES.txt`](desktop/release/RELEASE_NOTES.txt).

## What changed in 2.0.2.3

Bundled MailFarm is now ddnss-only and picks a random supported ddnss root
(`ddnss.eu`, `ddnss.de`, `ddnss.org`, `ddnss.at` and the rest of the hosted
suffixes) with a fresh 10-character label whenever it auto-creates a domain.
When Viktor rejects an address as disposable (`signup_refused`), Viktor
excludes that domain, mints another random ddnss domain and tries again, up to
four extra domains per run (`VIKTOR_DISPOSABLE_RETRIES`). Setup and the
1min.ai flow create fresh random ddnss domains and ignore old live dynv6
zones. The bundled MailFarm core and API are synced with MailFarm 1.2.0
(per-address inboxes and alias records), `POST /api/v1/domains` accepts
`{"root": "random", "provider": "ddnss"}` with `excludeRoots` and
`excludeDomains`, and DNSHE roots are disabled in this build.

## What changed in 2.0.2.2

Signup verification codes now arrive again for MailFarm addresses. dynv6's
authoritative DNS stopped serving TXT records for new zones, so Forward
Email rejected or dropped every message. MailFarm now creates new domains
as `*.ddnss.eu` hosts with Forward Email MX and `forward-email=` TXT records,
a suffix accepted by both Viktor and 1min.ai. A clean install registers its
own ddnss account automatically in a headless browser on a temp-mail.io inbox
(no VoidCaptcha key needed); legacy `*.dynv6.net` registry entries keep
working, and saved `base_suffix=dynv6.net` settings fall back to ddnss.eu.
inboxes.com HTTP 429 responses are retried honoring Retry-After.

It also includes the 2.0.2.1 changes: Viktor signup recovers when the email
form loads late or a consent layer swallows the "Continue with email"
click, dismisses overlays in more languages, waits longer for the email
field, retries with Playwright actionability checks and a DOM-click
fallback, and finds email inputs inside child frames; plus the 2.0.2,
2.0.1-beta, 2.0.0-fix and 2.0.0 changes.

## What is in this snapshot

- The plain HTML/CSS/JavaScript UI (`index.html`, `app.js`, `launcher.js`,
  `mock.js`, `create.js`, `slash.js` and their stylesheets).
- `desktop/` - the local host, guided Setup flow, lane bridges, bundled
  MailFarm, chat backend, side-browser agent, build script and release
  packager.
- `Start freeclaude.cmd` - launches a built `desktop\dist\freeclaude\freeclaude.exe`,
  or falls back to `desktop\freeclaude.cmd`.

Not included in this snapshot:

- **Runtime data** from anyone's PC (`%LOCALAPPDATA%\freeclaude`): settings,
  accounts, domains, mail sessions, logs, media and chat history.
- **Build outputs**: `desktop\dist\`, the bundled `node\` runtime, the
  Playwright browser cache and PyInstaller output.
- The retired GPTree lane, its proxy relay/account helper and the old
  launcher packaging.

## Preview the UI without building

Open `index.html` in a browser. Preview mode shows a **Preview data** badge,
reports every lane as stopped and generates sample chat answers locally. It
does not load models or accounts.

## Run from source (needs Python and Node.js)

Requirements on Windows 10/11, 64-bit:

- Python 3.14 with the dependencies used by the host: PyInstaller, Playwright
  (with the `chromium-headless-shell` browser installed), opencv-python,
  numpy, Pillow, requests, pydub, SpeechRecognition, playwright-recaptcha,
  cryptography, pywin32, PyYAML and psutil.
- Node.js 22 on `PATH` (the build copies its `node.exe` into the bundle).
- Microsoft Edge for Viktor signup.

Run the host directly (without the frozen exe):

```bat
cd desktop
freeclaude.cmd
```

`freeclaude-console.cmd` keeps the console open and is handy for development.
Logs go to `%LOCALAPPDATA%\freeclaude\host.log`. Set `FREECLAUDE_DATA` to use
another data folder; a brand-new data folder starts with zero accounts, zero
domains and no mail credentials.

## Build the release

```bat
cd desktop
build.cmd
```

That produces `desktop\dist\freeclaude\freeclaude.exe` and its self-contained
`_internal` folder (UI, backend, Playwright driver, bundled headless Chromium,
vendored MailFarm and lane bridges) plus `node\node.exe`. The build fails if
`node.exe` cannot be bundled or the browser stage fails.

Package the zip and checksum (the version is read from `APP_VERSION` in
`desktop\host.py`; this snapshot is **2.0.2.2**):

```powershell
cd desktop
powershell -ExecutionPolicy Bypass -File package-release.ps1
```

The archive is `dist\freeclaude-2.0.2.2-win64.zip`, with its hash in
`dist\SHA256SUMS.txt`. The packager refuses builds missing `node.exe`, the
Playwright Chromium or the lane bridges, and refuses builds containing saved
accounts, `dynv6_account.json`, `fe_session.json` or logs. Runtime data never
enters a release zip.

## How 2.0.2.2 works

- **Viktor** is the only chat lane. Signup asks the bundled MailFarm API for a
  fresh `*.ddnss.eu` address, drives native Microsoft Edge off-screen through
  CDP (no visible window, taskbar button or tray popup), reads the six-character
  code from MailFarm and saves the login. Viktor never uses a proxy; both
  signup and chat connect directly.
- **1min.ai** powers the Create tab (images, video, audio) and never chat. The
  Create lane creates accounts end to end through MailFarm, verifies API keys
  and can auto-create an account when a chosen model costs more than the saved
  balance covers.
- **MailFarm** runs inside freeclaude at `127.0.0.1:8765`. On a clean install
  it registers its own ddnss account automatically (headless browser on a
  temp-mail.io inbox, e-mail confirmation link), provisions a live
  `*.ddnss.eu` host with Forward Email MX/TXT records backed by a throwaway
  inboxes.com inbox, and serves the readable inbox. Legacy `*.dynv6.net`
  entries keep using the dynv6 API. No operator credentials are bundled.
- **Setup** is a 5-step guided run (`desktop/setup_flow.py`):
  route check (optional; Direct recommended), MailFarm (automatic ddnss
  account), 1min.ai account, Viktor account, then saved-account checks
  and lane start/refresh. A missing or failing Crawlbase/Custom route falls
  back to Direct with a warning while saved settings stay in place.
- **Proxy** is optional and never touches Viktor. Direct, the free proxy list,
  Crawlbase and Custom exits are used only by the 1min.ai signup browser (and
  legacy chat requests). **Bright Data** is an optional 1min.ai-only remote
  browser; its zone username and password are entered by the user, stored with
  Windows DPAPI and never pre-filled.
- **Bundled runtimes**: Python 3.14 (PyInstaller), Node.js 22, Playwright 1.62
  with headless Chromium, and the Python dependencies listed above.
- **Secrets**: settings, account API keys and passwords are stored in the data
  folder with Windows DPAPI protection. The Help page's status report strips
  tokens, passwords, keys and raw emails.

## Privacy notes for contributors

Do not commit anything from `%LOCALAPPDATA%\freeclaude` or `desktop\dist\`.
Keep credentials, ddnss/dynv6/Forward Email files, saved account JSON, browser
profiles, Chromium `debug.log` files and personal paths out of source and
releases. `desktop\build.cmd` stages only the UI files it ships, and
`package-release.ps1` rejects builds containing saved state.

## License and third-party components

freeclaude's own code is licensed under the **GNU General Public License
v3.0** (see the repository `LICENSE`). Bundled and referenced components keep
their own licenses; see the repository
[`THIRD-PARTY-NOTICES.md`](../../THIRD-PARTY-NOTICES.md) for the 2.0.2.2 list
(Node.js, Playwright, headless Chromium, OpenCV, NumPy, Pillow, Python,
PyInstaller and others).

freeclaude is an independent, unofficial project and is not affiliated with
Anthropic, OpenAI, Google, Microsoft, Viktor, 1min.ai, Crawlbase, Bright Data,
ddnss, dynv6, Forward Email, inboxes.com or VoidCaptcha.
