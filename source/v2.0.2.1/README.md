# freeclaude 2.0.2.1 - source snapshot

This is the source tree used to build the **freeclaude 2.0.2.1** Windows release.
It is a clean snapshot: no runtime data, no saved accounts, no credentials, no
build outputs and no old release binaries.

For the full feature overview, screenshots, download links and checksums see
the repository's top-level [`README.md`](../../README.md). The complete
changelog since 1.9.x is in [`desktop/release/RELEASE_NOTES.txt`](desktop/release/RELEASE_NOTES.txt).

## What changed in 2.0.2.1

Viktor signup now recovers when the email form loads late or a late consent
layer or UI animation swallows the "Continue with email" click. The lane
dismisses consent overlays in more languages, waits longer for the email field,
retries the click with Playwright actionability checks and a DOM-click fallback,
and finds email inputs by type, autocomplete, inputmode or localized
placeholder/aria-label, including inside child frames.

It also includes the 2.0.2 changes: thinking rows stream through the reasoning
channel into their own collapsible "Show thinking" box; the freeclaude prompt
keeps the assistant identity as freeclaude (never Viktor), forbids guessed
user names such as Ava or Joseph, keeps private planning out of the final
reply, and clarifies MCP, local tool and attachment-text handling; Viktor
signup launches Edge in English and accepts localised picker labels; MailFarm
address minting uses the live domain's catch-all inbox without a dynv6 call;
and dynv6 key checks time out quickly while keeping a saved key in use.
Earlier 2.0.1-beta, 2.0.0-fix and 2.0.0 changes are included too.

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
`desktop\host.py`; this snapshot is **2.0.2.1**):

```powershell
cd desktop
powershell -ExecutionPolicy Bypass -File package-release.ps1
```

The archive is `dist\freeclaude-2.0.2.1-win64.zip`, with its hash in
`dist\SHA256SUMS.txt`. The packager refuses builds missing `node.exe`, the
Playwright Chromium or the lane bridges, and refuses builds containing saved
accounts, `dynv6_account.json`, `fe_session.json` or logs. Runtime data never
enters a release zip.

## How 2.0.2.1 works

- **Viktor** is the only chat lane. Signup asks the bundled MailFarm API for a
  fresh `*.dynv6.net` address, drives native Microsoft Edge off-screen through
  CDP (no visible window, taskbar button or tray popup), reads the six-character
  code from MailFarm and saves the login. Viktor never uses a proxy; both
  signup and chat connect directly.
- **1min.ai** powers the Create tab (images, video, audio) and never chat. The
  Create lane creates accounts end to end through MailFarm, verifies API keys
  and can auto-create an account when a chosen model costs more than the saved
  balance covers.
- **MailFarm** runs inside freeclaude at `127.0.0.1:8765`. On a clean install
  it registers its own dynv6 account using the user's VoidCaptcha key, mints
  its dynv6 API key, provisions a live `*.dynv6.net` zone with Forward Email
  MX/TXT records backed by a throwaway inboxes.com inbox, and serves the
  readable inbox. No operator credentials are bundled.
- **Setup** is a 5-step guided run (`desktop/setup_flow.py`):
  route check (optional; Direct recommended), MailFarm (pauses for a
  VoidCaptcha key), 1min.ai account, Viktor account, then saved-account checks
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
Keep credentials, dynv6/Forward Email files, saved account JSON, browser
profiles, Chromium `debug.log` files and personal paths out of source and
releases. `desktop\build.cmd` stages only the UI files it ships, and
`package-release.ps1` rejects builds containing saved state.

## License and third-party components

freeclaude's own code is licensed under the **GNU General Public License
v3.0** (see the repository `LICENSE`). Bundled and referenced components keep
their own licenses; see the repository
[`THIRD-PARTY-NOTICES.md`](../../THIRD-PARTY-NOTICES.md) for the 2.0.2.1 list
(Node.js, Playwright, headless Chromium, OpenCV, NumPy, Pillow, Python,
PyInstaller and others).

freeclaude is an independent, unofficial project and is not affiliated with
Anthropic, OpenAI, Google, Microsoft, Viktor, 1min.ai, Crawlbase, Bright Data,
dynv6, Forward Email, inboxes.com or VoidCaptcha.
