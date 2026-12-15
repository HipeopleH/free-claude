# freeclaude 1.9.5 — source code

This folder is the source snapshot for **freeclaude 1.9.5** (the single-exe Windows build published on the [Releases](https://github.com/HipeopleH/free-claude/releases/tag/v1.9.5) page). It is the same code that was compiled into `freeclaude-1.9.5.exe`, with runtime data, build outputs and third-party vendored bundles left out.

> Looking for the app or instructions? See the [main README](../../README.md).

## Layout

```
source/v1.9.5/
├─ index.html, app.js, launcher.js, …   chat UI + control centre (plain HTML/CSS/JS, no build step)
├─ theme.css, app.css, style.css, launcher.css, create.css, slash.css
├─ mock.js, cbai.js, slash.js, create.js, create-renderer.js
└─ desktop/
   ├─ freeclaude.py          entry point (`python freeclaude.py`)
   ├─ host.py                local host on 127.0.0.1:8895: serves the UI, owns lanes, proxy route, settings, log
   ├─ gptree_lane.py         GPTree lane lifecycle
   ├─ proxy_relay.py         local CONNECT relay for authenticated/TLS upstream proxies
   ├─ backend/               chat server, attachments, tools, MCP/HTTP/plugin tools, connections, proxy lists
   ├─ browser_agent/         local Edge/Chrome DevTools controller for the side browser
   ├─ gptree/                GPTree account signup pipeline + bridge.mjs (port 8799) + public proxy seed lists
   ├─ codebyai/              CodeByAI signup automation + bridge.mjs (port 8797)
   ├─ infinall/              Infinall bridge (port 8794) and signup script
   ├─ slashmodel/            SlashModel signup helper + bridge
   ├─ code/                  freeclaude-code terminal adapter (top-level .mjs files)
   ├─ pack/launcher/         .NET single-file launcher that extracts the bundled payload
   ├─ build.cmd              PyInstaller build script (dist/freeclaude)
   └─ RELEASE_NOTES.txt      1.9.5 release notes shipped beside the app
```

## Run from source

Requirements: Windows 10/11, **Python 3.11+** (standard library only — no `pip install` needed to run the host), **Node.js 20+** on `PATH` for the lane bridges, and **Microsoft Edge** for account creation.

```powershell
cd source\v1.9.5\desktop
python freeclaude.py
```

The host opens on <http://127.0.0.1:8895/> and serves the UI from the parent folder. Settings, lane accounts, Edge profiles, logs and generated media are written to `%LOCALAPPDATA%\freeclaude`, never into the source tree.

To build the self-contained Windows app:

```powershell
cd source\v1.9.5\desktop
.\build.cmd
```

`build.cmd` uses PyInstaller (installed automatically if missing) and produces `desktop\dist\freeclaude\freeclaude.exe`. The outer single-file launcher is a .NET 10 project:

```powershell
cd source\v1.9.5\desktop\pack\launcher
dotnet publish -c Release -r win-x64 --self-contained
```

## What is not in this snapshot

- **Runtime and personal data** — `settings.json`, lane accounts/tokens (`*.jsonl`), Edge profiles, logs, generated media, saved proxy credentials. None of that is part of the source or the release download.
- **Build outputs** — `desktop\dist\`, `desktop\release\`, `desktop\pack\out\`, `bin/`, `obj/`, `__pycache__/`.
- **Third-party vendored bundles** — `desktop\code\claude\` (vendored Claude Code CLI), `desktop\code\occ\` (open-claude-code TUI) and `desktop\gptree\node_modules\` (`undici`). The custom freeclaude adapter scripts in `desktop\code\` are included; install `undici` in `desktop\gptree` with `npm install` if you run that lane from source. Node's built-in modules are enough for every other bridge.
- **Capriole** — the Capriole bridge, installer and account creator were removed from the product in 1.9.5 and are not included.
- **Website** — the marketing site (`freeclaude.42web.io`) lives outside this snapshot.

## Notes

- `desktop\gptree\config.json` ships with empty `mail.apiKey` and `captcha.apiKey` fields; paste your own keys there or leave them blank to use the built-in temp-mail flow.
- `desktop\gptree\seed\proxies\http-*.txt` are public free proxy lists used as a fallback, not private data.
- Proxy passwords saved through the app are encrypted with Windows DPAPI and never stored in the source tree.
- Requires Windows for the host (uses DPAPI, Edge/Chrome discovery and Win32 process handling).
- freeclaude is an independent, unofficial project. Not affiliated with or endorsed by Anthropic, OpenAI, Infinall, GPTree, CodeByAI or any model provider. See the main README for the full disclaimer.
