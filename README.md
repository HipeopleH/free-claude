<div align="center">

<img src="docs/assets/app-chat.jpg" alt="freeclaude desktop app" width="760" />

# freeclaude

**A free, local-first Claude-style desktop client for Windows.**
One executable. Streaming chat, real tool calls, multiple free model lanes, and an OpenAI-compatible endpoint your other apps can share.

[![Release](https://img.shields.io/github/v/release/HipeopleH/free-claude?style=for-the-badge&color=e07a5a&label=release)](https://github.com/HipeopleH/free-claude/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/HipeopleH/free-claude/total?style=for-the-badge&color=2ea043&label=downloads)](https://github.com/HipeopleH/free-claude/releases)
[![Stars](https://img.shields.io/github/stars/HipeopleH/free-claude?style=for-the-badge&color=58a6ff&label=stars)](https://github.com/HipeopleH/free-claude/stargazers)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078d4?style=for-the-badge&logo=windows11&logoColor=white)](#quick-start)

[![Version](https://img.shields.io/badge/version-1.9.5-e07a5a?style=flat-square)](#whats-new-in-195)
[![Size](https://img.shields.io/badge/download-61.1%20MB-8957e5?style=flat-square)](#download)
[![No dependencies](https://img.shields.io/badge/Python%20%2F%20Node%20%2F%20admin-not%20required-30363d?style=flat-square)](#quick-start)
[![OpenAI compatible](https://img.shields.io/badge/API-OpenAI--compatible-10a37f?style=flat-square&logo=openai&logoColor=white)](#connect-your-editor)

<a href="https://github.com/HipeopleH/free-claude/releases/latest"><img src="https://img.shields.io/badge/Download%20freeclaude%201.9.5-Direct%20from%20GitHub-e07a5a?style=for-the-badge&logo=github&logoColor=white" alt="Download freeclaude 1.9.5" height="44" /></a>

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
4. **Create a lane account.** Open **GPTree** or **CodeByAI** in the control center and create a free account (Infinall is listed when its servers are online). Accounts are created with a disposable inbox and stored locally.
5. **Chat.** Pick a model in the composer and start typing.

Everything the app stores — `settings.json`, lane accounts, Edge profiles, logs and generated media — lives in `%LOCALAPPDATA%\freeclaude`. Delete that folder to remove the app and all of its data.

## What's new in 1.9.5

- **One exe.** freeclaude now ships as a single self-extracting `freeclaude-1.9.5.exe` instead of a zip. First run extracts, later runs reuse the cached install.
- **New lanes: GPTree and CodeByAI.** GPTree brings Claude-family models through a JSON tool-call bridge with a real system persona; CodeByAI adds 70+ models from one account. Both join the same chat picker.
- **SimplyProxies.** A one-click TLS proxy route with rotating exits. Direct, the free proxy list and custom proxies are still there.
- **Capriole removed.** The Capriole bridge, account creator, autostart and all of its UI are gone from the product. The Create tab is marked **Soon** and the Infinall lane stays parked while its servers are down.
- **Everything else you expect:** MCP / HTTP / Python tool plugins, OpenAI-compatible endpoint, editor one-click connections, side browser, slash commands and day/night theme.

## Lanes

| Lane | How you get it | What it gives you |
| --- | --- | --- |
| **GPTree** | Create a free account on the GPTree page | Claude-family models with streaming, tools and a desktop persona |
| **CodeByAI** | Create a free account on the CodeByAI page | 70+ model families (Alibaba, Anthropic, Amazon and more) |
| **Infinall** | Create a free account on the Infinall page | Additional free models when the Infinall servers are online |

A lane only starts when you ask it to, and the model picker always shows what is live right now.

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
- **Packaging** — PyInstaller onedir build inside a .NET single-file launcher that carries the app as an appended payload.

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

## Disclaimer

freeclaude is an independent, unofficial client. It is not affiliated with, endorsed by, or supported by Anthropic, OpenAI, Google, xAI, Infinall, GPTree, CodeByAI, SimplyProxies or any other model or service provider. Model and product names belong to their owners and are used only to describe compatibility. You are responsible for following the terms of the services you connect to. Use at your own risk.
