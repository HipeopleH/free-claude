<div align="center">

<img src="docs/assets/app-chat.jpg" alt="freeclaude desktop app" width="760" />

# freeclaude

**A free, local-first Claude-style desktop client for Windows.**
One executable. Streaming chat, real tool calls, multiple free model lanes, and an OpenAI-compatible endpoint your other apps can share.

[![Release](https://img.shields.io/github/v/release/HipeopleH/free-claude?style=for-the-badge&color=e07a5a&label=release)](https://github.com/HipeopleH/free-claude/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/HipeopleH/free-claude/total?style=for-the-badge&color=2ea043&label=downloads)](https://github.com/HipeopleH/free-claude/releases)
[![Stars](https://img.shields.io/github/stars/HipeopleH/free-claude?style=for-the-badge&color=58a6ff&label=stars)](https://github.com/HipeopleH/free-claude/stargazers)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078d4?style=for-the-badge&logo=windows11&logoColor=white)](#quick-start)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg?style=for-the-badge)](https://www.gnu.org/licenses/gpl-3.0)

</div>

---

## Why freeclaude?

Most "free Claude" projects hand you a script and a pile of setup. freeclaude is a finished Windows desktop app: download one exe, run it, and get a chat window with a control center behind it.

- **No Python, no Node, no admin rights.** The runtime is bundled in one self-extracting exe.
- **No API bill, no Anthropic or OpenAI key.** Create a free account on a lane and start chatting.
- **Real streaming and real tools.** Responses stream token by token, and tool calls actually run on your PC.
- **One route for every lane.** Direct, the free proxy list, SimplyProxies, or your own proxy — set it once.
- **One local endpoint for your editor.** Point OpenCode, Continue, Aider, Cursor, Cline and friends at the built-in OpenAI-compatible server.
- **Your data stays with you.** Settings, chats and credentials live in `%LOCALAPPDATA%\freeclaude`, never inside the download.

> freeclaude is an independent, unofficial project. It is not affiliated with, endorsed by, or sponsored by Anthropic or any model provider.

## Screenshots

<table>
<tr>
<td width="50%"><img src="docs/assets/app-chat.jpg" alt="Chat window" /><br /><sub><b>Chat</b> — one clean window with lanes, chats and model picker</sub></td>
<td width="50%"><img src="docs/assets/app-models.jpg" alt="Models page" /><br /><sub><b>Models</b> — every live family from every running lane</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/assets/app-connections.jpg" alt="Connections page" /><br /><sub><b>Connections</b> — one-click setup for your editor and CLI agents</sub></td>
<td width="50%"><img src="docs/assets/app-tools.jpg" alt="Tools page" /><br /><sub><b>Tools</b> — MCP servers, HTTP tools and Python plugins</sub></td>
</tr>
</table>

<p align="center"><img src="docs/assets/app-settings.jpg" alt="Settings page" width="760" /><br /><sub><b>Settings</b> — lanes, proxy, files, host log and appearance in one place</sub></p>

## Download

Grab the latest build from **[GitHub Releases](https://github.com/HipeopleH/free-claude/releases/latest)**.

| File | Version | Size | SHA-256 |
| --- | --- | --- | --- |
| `freeclaude-1.9.5.exe` | 1.9.5 | 64,037,060 bytes (61.1 MB) | `B91601EB4AA89598C7E25C0A36908E768257170F060F223E580C7361509DF57D` |

Verify before running (PowerShell):

```powershell
Get-FileHash .\freeclaude-1.9.5.exe -Algorithm SHA256
```

The build is unsigned, so Windows SmartScreen will show **"Windows protected your PC"** on first launch. Check the hash, then choose **More info → Run anyway**.

## Quick start

1. **Download** `freeclaude-1.9.5.exe` from [Releases](https://github.com/HipeopleH/free-claude/releases/latest) and verify the SHA-256 above.
2. **Run it.** There is no installer. The first launch unpacks the app to `%LOCALAPPDATA%\freeclaude\app\1.9.5` and opens it; later launches start straight away.
3. **Open the Control center** and pick a **Proxy** route:
   - **Direct** — this PC's IP. Zero setup, works immediately.
   - **Proxy list** — shared public exits, no account needed.
   - **SimplyProxies** — your own credentials over TLS, rotating exit IP. Recommended for regular use.
   - **Custom** — any proxy, with HTTP or TLS to the proxy.
4. **Create a lane account (this is not the Create tab).** Open **GPTree** or **CodeByAI** in the control center and press the create-account button on that lane's page. Signup runs locally with a disposable inbox (and, for CodeByAI, a headless Edge window), and the account is stored in `%LOCALAPPDATA%\freeclaude`. The **Create** tab is the separate image/voice studio and is covered by a **Soon** overlay in 1.9.5.
5. **Chat.** Pick a model in the composer and start typing.

Everything the app stores — `settings.json`, lane accounts, Edge profiles, logs and generated media — lives in `%LOCALAPPDATA%\freeclaude`. Delete that folder to remove the app and all of its data.

## What's new in 1.9.5

- **One exe.** freeclaude now ships as a single self-extracting `freeclaude-1.9.5.exe` instead of a zip. First run extracts, later runs reuse the cached install.
- **New lanes: GPTree and CodeByAI.** GPTree brings Claude-family models through a JSON tool-call bridge with a real system persona; CodeByAI adds 70+ models from one account. Both join the same chat picker.
- **SimplyProxies.** A one-click TLS proxy route with rotating exits. Direct, the free proxy list and custom proxies are still there.
- **Capriole removed.** The Capriole bridge, account creator, autostart and all of its UI are gone from the product.
- **Create tab parked.** The **Create** tab (the image and voice studio) is covered by a **Soon** overlay in 1.9.5. This does not affect account signup: creating GPTree or CodeByAI accounts lives on those lane pages in the control center and works as before. The Infinall lane is listed but parked while its servers are down.
- **Everything else you expect:** MCP / HTTP / Python tool plugins, OpenAI-compatible endpoint, editor one-click connections, side browser, slash commands and day/night theme.

## Lanes

| Lane | How you get it | What it gives you |
| --- | --- | --- |
| **GPTree** | Press create account on the **GPTree** page in the control center | Claude-family models with streaming, tools and a desktop persona |
| **CodeByAI** | Press create account on the **CodeByAI** page in the control center | 70+ model families (Alibaba, Anthropic, Amazon and more) |
| **Infinall** | Listed, but parked in 1.9.5: its servers are down, so account creation and model selection are paused | Additional free models when Infinall is back online |

A lane only starts when you ask it to, and the model picker always shows what is live right now.

## Account creation and signup pipelines

Account signup is part of the **GPTree** and **CodeByAI** lane pages — it is **not** the Create tab. Pressing create account runs the bundled Node scripts locally on your PC:

- **Disposable inbox** — the signup flow registers with a public temp-mail provider and waits for the verification mail.
- **Real browser, headless by default** — CodeByAI drives Microsoft Edge over the DevTools Protocol (headless first, with off-screen/visible fallbacks) and clicks the Cloudflare Turnstile checkbox on the real page. Its Edge profile is stored in `%LOCALAPPDATA%\freeclaude\codebyai`.
- **GPTree pipeline** — the vendored `gp-signup` runner handles mailbox providers, an optional captcha backend (keys in `desktop/gptree/config.json`, empty by default), a browser harvest step and public free-proxy seed lists as a fallback.
- **Proxy routing** — signup traffic follows the saved Proxy route; with **Direct** it uses this PC's connection.
- **No shipped accounts** — no accounts, API keys, cookies or browser profiles are included in the exe or the source snapshot; everything is created locally and stored in `%LOCALAPPDATA%\freeclaude`.

The full signup automation is in [`source/v1.9.5/desktop/`](source/v1.9.5/README.md) (`gptree/src/`, `codebyai/`, `infinall/`). `slashmodel/` is a legacy SlashModel bridge from an earlier lane: 1.9.5's host does not start it and it is not in the control-center lane list. The **Create** tab is a separate image/voice workspace, currently disabled with a Soon overlay.

## Proxy routes

One saved route serves **every** lane and both signup pipelines. Pick it on **Control center → Proxy**:

| Route | Needs | Notes |
| --- | --- | --- |
| **Direct** | nothing | Uses this PC's connection. Best for a first try. |
| **Proxy list** | nothing | Shared public exits; free, but often busy. |
| **SimplyProxies** | SimplyProxies account | TLS to `proxy.simplyproxies.com:6889`; exit IP rotates per session. |
| **Custom** | your proxy | Username/password and optional TLS to the proxy. |

**Test route** sends a real request through the saved route and reports status, exit IP and latency. Passwords are encrypted with Windows DPAPI and never sent back to the UI.

## Tools, MCP and connections

- **MCP servers** over stdio or streamable HTTP are added to the same tool list the model already uses.
- **HTTP tools** and **Python plugins** (drop a plugin into `%LOCALAPPDATA%\freeclaude\plugins`) extend the model without touching the proxy lane.
- **OpenAI-compatible endpoint** exposed on loopback (the exact base URL, e.g. `http://127.0.0.1:8797/v1`, is shown on the Connections page) lets other apps share the running lane.
- **One-click setup** writes the provider config for **OpenCode**, **Continue** and **Aider** with a timestamped backup. **Cursor**, **Cline**, **Roo Code**, **Zed** and **Kilo Code** get copy-and-paste details.

## Under the hood

- **UI** — plain HTML, CSS and JavaScript served on loopback; no framework and no build step.
- **Host** — a Python process that serves the chat UI, owns lanes, proxy settings and the host log on `http://127.0.0.1:8895`.
- **Lanes** — bundled Node bridges (`GPTree`, `CodeByAI`, `Infinall`) with headless Edge for account creation and token minting.
- **Signup automation** — bundled Node scripts with temp-mail clients, optional captcha handlers, headless Edge and public proxy seed lists; see [Account creation and signup pipelines](#account-creation-and-signup-pipelines).
- **Packaging** — PyInstaller onedir build inside a .NET single-file launcher that carries the app as an appended payload.
- **Source** — the 1.9.5 snapshot is in [`source/v1.9.5/`](source/v1.9.5/README.md).

```
%LOCALAPPDATA%\freeclaude\
├─ app\1.9.5\      extracted runtime (replaced on update)
├─ settings.json   host settings (secrets DPAPI-encrypted)
├─ gptree\         GPTree accounts and tokens
├─ codebyai\       CodeByAI keys and Edge profile
├─ media\          generated images and audio
└─ host.log        host and lane log
```

## FAQ

**Is freeclaude really free?** Yes. The client costs nothing; you only create free accounts on the lanes you want to use.

**Does it need Python, Node or a proxy?** No. Everything is bundled and Direct works out of the box. A proxy is optional and only helps when a lane rate-limits your IP.

**Why does SmartScreen warn me?** The exe is not code-signed. Verify the SHA-256 from the release page before running it.

**Can I move my data?** Your data is already separate from the app in `%LOCALAPPDATA%\freeclaude`. Replacing the exe or updating the app leaves it untouched.

**Is Capriole still included?** No. Capriole was removed from the product in 1.9.5.

**Is freeclaude open source?** Yes. The 1.9.5 source snapshot is in [`source/v1.9.5/`](source/v1.9.5/README.md) and the project's own code is licensed under GPLv3. See [License](#license).

## Credits

freeclaude's own code is GPLv3. It is built with and/or bundles these third-party components, which remain under their own licenses:

- **Python 3.14** runtime (PSF License 2.0), packaged with **PyInstaller** (GPL-2.0 with the PyInstaller bootloader exception)
- **Node.js 22** runtime (MIT) and **undici** 6.29.2 (MIT)
- **open-claude-code** (`@ruvnet/open-claude-code` 2.1.4, MIT) — the terminal TUI, patched by the freeclaude adapter
- **Claude Code CLI** (`@anthropic-ai/claude-code` 2.1.88 © Anthropic PBC, proprietary, used under Anthropic's terms) — included in the packaged terminal runtime only; **not** covered by freeclaude's GPLv3 license
- **.NET 10 runtime** (MIT) inside the self-extracting launcher

Full details, including the Anthropic brand/icon assets and the excluded vendored bundles, are in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## License

freeclaude's original source code is licensed under the **GNU General Public License v3.0 (GPLv3)**. You may redistribute it and/or modify it under those terms — see [LICENSE](LICENSE) for the full text.

Third-party components bundled with the Windows release or referenced by the UI keep their own licenses and are **not** relicensed under the GPLv3: see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). In particular, the bundled Claude Code CLI is proprietary Anthropic software and the Claude name/logo assets belong to Anthropic PBC.

## Disclaimer

freeclaude is an independent, unofficial client. It is not affiliated with, endorsed by, or supported by Anthropic, OpenAI, Google, xAI, Infinall, GPTree, CodeByAI, SimplyProxies or any other model or service provider. Model and product names belong to their owners and are used only to describe compatibility. You are responsible for following the terms of the services you connect to. Use at your own risk.
