# Third-party notices

freeclaude 2.0.2-beta - third-party components and credits.

freeclaude's own source code is licensed under the **GNU General Public License v3.0** (see [`LICENSE`](LICENSE)). The components listed below are either bundled with the Windows release (`freeclaude-2.0.2-beta-win64.zip`), vendored into the source tree, or referenced by the UI. They remain under their own licenses and are **not** relicensed by freeclaude's GPLv3 license.

This file is provided for attribution and license-compliance transparency. It is not legal advice; check each upstream project for the exact, binding license text.

## Bundled in the Windows release

`freeclaude-2.0.2-beta-win64.zip` ships one self-contained app folder.

| Component | Version | Where in the release | License | Notes |
| --- | --- | --- | --- | --- |
| **Python** | 3.14 | `_internal\python314.dll`, `python3.dll`, `base_library.zip`, `*.pyd` | PSF License Agreement 2.0 | <https://docs.python.org/3/license.html> |
| **PyInstaller** bootloader | 6.22 | `freeclaude.exe` | GPL-2.0 **with bootloader exception** | The exception permits distributing bundled applications under any license. <https://pyinstaller.org/> |
| **Node.js** | 22.23.3 | `node\node.exe` | MIT | Runs the lane bridges and the Playwright driver. <https://nodejs.org/> |
| **Playwright** (Python package and Node driver) | 1.62.0 | `_internal\playwright`, `_internal\playwright-1.62.0.dist-info` | Apache-2.0 | <https://playwright.dev/> |
| **Chromium Headless Shell** (Google Chrome for Testing) | 151.0.7922.34, Playwright build 1234 | `_internal\playwright\driver\package\.local-browsers\chromium_headless_shell-1234\chrome-headless-shell-win64\` | BSD-3-Clause plus third-party licenses | Full text in `LICENSE.headless_shell` beside the executable. <https://www.chromium.org/> |
| **Patchright** | 1.64.4 | `_internal\patchright` | Apache-2.0 | Undetected Playwright driver used by the reCAPTCHA helper. <https://github.com/Kaliiiiiiiiii-Vinyzu/patchright-python> |
| **playwright-recaptcha** | 0.5.1 | bundled Python modules under `_internal` | MIT | Used by the MailFarm dynv6 signup helper. |
| **OpenCV** (`opencv-python-headless`, `opencv-python`) | 5.0.0.93 | `_internal\cv2` | Apache-2.0 | Used by the slider puzzle solver. <https://opencv.org/> |
| **NumPy** | 2.5.4 | `_internal\numpy`, `_internal\numpy.libs` | BSD-3-Clause and bundled component licenses | <https://numpy.org/> |
| **Pillow** | 13.0.0 | `_internal\PIL` | MIT-CMU | <https://python-pillow.org/> |
| **requests** + **urllib3** + **idna** + **certifi** + **charset-normalizer** | 2.31.0 / 2.8.0 / 3.20 / 2026.10.23 / 3.5.2 | bundled Python modules under `_internal` (data folders `certifi`, `charset_normalizer`) | Apache-2.0 / MIT / BSD-3-Clause / MPL-2.0 / MIT | HTTP client stack used by the browser helpers. |
| **pydub** | 0.25.1 | bundled Python modules under `_internal` | MIT | Audio conversion helper. |
| **SpeechRecognition** | 3.14.4 | `_internal\speech_recognition` | BSD-3-Clause | Audio transcription helper for the 1min.ai lane. |
| **cryptography** | 50.0.2 | `_internal\cryptography`, `_internal\cryptography-50.0.2.dist-info` | Apache-2.0 OR BSD-3-Clause | <https://cryptography.io/> |
| **pycryptodome** | 4.8.0 | `_internal\Crypto` | BSD-2-Clause AND Unlicense AND MIT | <https://www.pycryptodome.org/> |
| **pywin32** | 312 | `_internal\win32`, `_internal\pywin32_system32` | PSF | Windows API access. |
| **PyYAML** | 6.0.3 | `_internal\yaml` | MIT | <https://pyyaml.org/> |
| **psutil** | 7.2.2 | `_internal\psutil` | BSD-3-Clause | Process inspection. <https://github.com/giampaolo/psutil> |
| **greenlet** | 3.5.6 | `_internal\greenlet` | MIT AND PSF-2.0 | Playwright coroutine helper. |
| **google-api-core** | 2.25.2 | `_internal\google`, `_internal\google_api_core-2.25.2.dist-info` | Apache-2.0 | Google API client core. |
| **gRPC** (`grpcio`) | 1.84.0 | `_internal\grpc` | Apache-2.0 | <https://grpc.io/> |
| **Protocol Buffers** (Python runtime) | 5.29.6 | bundled Python modules under `_internal` | BSD-3-Clause | <https://protobuf.dev/> |
| **setuptools** (`pkg_resources`) | 84.2.1 | bundled Python modules under `_internal` | MIT | Runtime resource helper pulled in by dependencies. |
| **OpenSSL** | 3.x | `_internal\libcrypto-3.dll`, `_internal\libssl-3.dll` | Apache-2.0 | Ships with the Python runtime. <https://www.openssl.org/> |
| **zlib, bzip2, XZ Utils, zstd, Brotli** | Python 3.14 runtime versions | `*.pyd` / `*.dll` modules under `_internal` | zlib / bzip2 BSD-style, XZ Utils public domain, zstd BSD, Brotli MIT | Standard compression modules shipped with Python. |
| **Microsoft Visual C++ runtime** | as redistributed with Python 3.14 | `_internal\VCRUNTIME140.dll`, `VCRUNTIME140_1.dll`, `ucrtbase.dll`, `api-ms-win-crt-*.dll` | Microsoft redistributable terms | Required by the Python runtime and native extensions. |

## Vendored in the source tree

| Component | Location | License | Notes |
| --- | --- | --- | --- |
| **MailFarm** local API, relay and dynv6 browser helper | `desktop/mailfarm/` | GPL-3.0 | First-party freeclaude code, maintained in this repository. It calls the third-party dynv6, Forward Email, inboxes.com and VoidCaptcha services but bundles none of their code. |

## Used through bundled or external services (not distributed here)

- **Viktor** (viktor.com) - chat and signup endpoints used by the Viktor lane with the user's own accounts.
- **1min.ai** - Create-tab image, video and audio API plus account signup, used with the user's own accounts.
- **inboxes.com**, **dynv6**, **Forward Email**, **VoidCaptcha** - mail relay and verification services used by MailFarm with the user's own credentials and domains.
- **Crawlbase** - optional Smart AI Proxy route and token automation, used with the user's own account.
- **Bright Data** - optional Scraping Browser endpoint for 1min.ai, used with the user's own zone credentials.
- **Microsoft Edge** - the locally installed browser driven off-screen for Viktor signup. Edge is not bundled.
- **Anthropic Claude** - Claude-style visual design is inspired by Anthropic's Claude interface; no affiliation or endorsement is claimed.

No provider's code, model weights or accounts are included in the release. Accounts created by the app belong to the person using the app.

## License texts

Where a component's license requires including a copy of the license text, that text is available from the upstream project link above or from the package's own files (for example, Playwright's `LICENSE`, `NOTICE` and `ThirdPartyNotices.txt`, and Chromium's `LICENSE.headless_shell`). To obtain the corresponding source for GPL-licensed components, see this repository and its source snapshots.

## Trademarks

All product names, logos and brands are the property of their respective owners and are used only to describe compatibility or to give credit. freeclaude is an independent, unofficial project and is not affiliated with, endorsed by, or sponsored by Anthropic, OpenAI, Google, Microsoft, Viktor, 1min.ai, Crawlbase, Bright Data, dynv6, Forward Email, inboxes.com, VoidCaptcha, Node.js, OpenJS Foundation or any other provider.
