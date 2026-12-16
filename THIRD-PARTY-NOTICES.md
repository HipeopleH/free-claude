# Third-party notices

freeclaude 1.9.7 - third-party components and credits.

freeclaude's own source code is licensed under the **GNU General Public License v3.0** (see [`LICENSE`](LICENSE)). The components listed below are either bundled with the Windows release (`freeclaude-1.9.7.exe`), vendored into the source tree, or referenced by the UI. They remain under their own licenses and are **not** relicensed by freeclaude's GPLv3 license.

This file is provided for attribution and license-compliance transparency. It is not legal advice; check each upstream project for the exact, binding license text.

## Bundled in the Windows release

| Component | Version | Where in the release | License | Notes |
| --- | --- | --- | --- | --- |
| **Python** | 3.14 | `_internal/python314.dll`, `base_library.zip`, `*.pyd` | PSF License Agreement 2.0 | <https://docs.python.org/3/license.html> |
| **PyInstaller** bootloader | 6.22 | `freeclaude.exe` bootloader | GPL-2.0 **with bootloader exception** | The exception permits distributing bundled applications under any license. <https://pyinstaller.org/en/stable/license.html> |
| **OpenSSL** | 3.x | `_internal/libssl-3-x64.dll`, `libcrypto-3-x64.dll` | Apache-2.0 | <https://www.openssl.org/source/license.html> |
| **Python runtime libraries** | - | `_internal/*.pyd`, DLLs | zlib, bzip2, XZ/LZMA, Zstandard, libffi, Expat, mpdecimal, unicodedata and others | Each library keeps its own permissive license; see the Python license page above. |
| **Microsoft Visual C++ runtime** | 14.x | `VCRUNTIME140*.dll`, `ucrtbase.dll`, `api-ms-win-*.dll` | Microsoft redistributable terms | Redistributed as part of the Python runtime built with MSVC. |
| **Node.js** | 22.23.3 | `node/node.exe` | MIT | Includes third-party components (V8, OpenSSL, zlib, etc.) under their own licenses. <https://github.com/nodejs/node/blob/main/LICENSE> |
| **undici** | 6.29.2 | `_internal/gptree-node/node_modules/undici` | MIT | <https://github.com/nodejs/undici> |
| **.NET runtime** | 10 | Embedded in the self-extracting launcher `freeclaude-1.9.7.exe` | MIT | <https://github.com/dotnet/runtime/blob/main/LICENSE.TXT> |
| **freeclaude-code** (custom adapter) | 1.9.7 | `code/*.mjs` | GPLv3 (part of freeclaude) | MIT-licensed open-claude-code files remain under MIT terms. |
| **open-claude-code** (`@ruvnet/open-claude-code`) | 2.1.4 | `code/occ/` | MIT | Copyright (c) 2025 rUv. <https://github.com/ruvnet/open-claude-code> |
| **Claude Code CLI** (`@anthropic-ai/claude-code`) | 2.1.88 | `code/claude/` | **Proprietary - c Anthropic PBC. All rights reserved.** | Vendored in the packaged terminal runtime only, subject to Anthropic's legal agreements: <https://code.claude.com/docs/en/legal-and-compliance>. Excluded from `source/v1.9.7/`. **Not** licensed under GPLv3. |
| **GPTree signup pipeline** (`gp-signup`) | 2.0.0 | `_internal/gptree-node/` | Part of freeclaude (GPLv3) unless separately licensed upstream | First-party/vendored pipeline; no separate license file was present in the upstream `gp-signup` folder. |
| **APIModels signup pipeline** | - | `_internal/apimodels/` (`signup.js`, `turnstile.js`, `lib/`) | Part of freeclaude (GPLv3) | First-party scripts; talks to the public `api.apimodels.app` endpoints over HTTPS. |
| **Public proxy seed lists** | - | `_internal/gptree-node/seed/proxies/` | Data, not code | Public free-proxy lists from community sources; no warranty of availability or accuracy. |

`freeclaude-1.9.7.exe` is not code-signed.

## Included in the source repository (`source/`)

| Component | Location | License | Notes |
| --- | --- | --- | --- |
| freeclaude UI, host, lane bridges, signup automation | `source/v1.9.7/` | GPL-3.0 | Original freeclaude code. |
| Archived snapshots | `source/v1.9.6/`, `source/v1.9.5/` | GPL-3.0 | Earlier releases kept exactly as shipped, including the lane files that release contained. They are history, not part of 1.9.7. |
| Claude brand assets | `claude-ai-icon.svg`, `claude-ai-symbol.svg`, `claude-thinking.webp` | **Property of Anthropic PBC** | The Claude name, spark logo and thinking icon are Anthropic brand assets, included for visual compatibility with the Claude-style interface. They are **not** covered by the GPLv3 grant. Replace them if you fork and redistribute without Anthropic's permission. |
| open-claude-code / Claude Code CLI / `node_modules` | *not included* | MIT / proprietary / MIT | Left out of the source snapshot; present in the packaged Windows build where noted above. |

## Not bundled

- **Microsoft Edge** (and optionally Google Chrome) is used from the system at runtime for account creation and the side browser. It is not redistributed.
- **Anthropic, OpenAI, Infinall, GPTree, APIModels, SlashModel, SimplyProxies** and other services are used over the network by the user's own accounts and are not part of this repository.
- Claude-style visual design is inspired by Anthropic's Claude interface; no affiliation or endorsement is claimed.

## Trademarks

All product names, logos and brands are the property of their respective owners and are used only to describe compatibility or to give credit. freeclaude is an independent, unofficial project and is not affiliated with, endorsed by, or sponsored by Anthropic, OpenAI, Google, xAI, Infinall, GPTree, APIModels, SlashModel, SimplyProxies or any other provider.
