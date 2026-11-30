  █▀▀ █▀█ █▀▀ █▀▀ ⠀⠀█▀▀ █ ⠀⠀▄▀█ █⠀█ █▀▄ █▀▀  
  █▀⠀ █▀▄ ██▄ ██▄ ⠀⠀█▄▄ █▄▄ █▀█ █▄█ █▄▀ ██▄

**IF YOU DONT LIKE THE UI GO MAKE ONE YOURSELF**

---

Still apams api keys, but with new providers. oh and **ACE was scamming.**

This is an independent project. It is not affiliated with, endorsed by, or
sponsored by Anthropic, Doraverse, Capriole, or DeepAI.

Some capriole models will be unavaliable, this includes fable 5.2 at the time of release.

## Run it

1. Unzip or copy the whole folder anywhere.
2. Run `freeclaude.exe`.
3. Get an api key from Peak and enter it in settings -> solvers
4. Turn on capriole proxy settings (reccommended)
5. Accounts -> create accounts or link deepai

Keep the folder together: the exe finds the bridges, generators, and Node
runtime next to itself. All state is written to `data\` inside the folder, so
moving the folder moves your settings and accounts with it.

The first launch starts no lanes. Open the lane you want and press Start.

## What is inside

- `freeclaude.exe` — control center, dashboard, and the chat server
- `doraverse-bridge\`, `capriole-bridge\`, `deepai-bridge-release\` — the lanes
- `doraverse-gen\`, `capriole-gen\` — account creators
- `node\node.exe` — bundled Node runtime
- `chatui\` is compiled into the exe

## First-run setup

- **Keys.** Open Settings and enter your solver keys (Peak, NSL, or Bright Data)
  and, if you use them, your proxy credentials. They are stored in
  `data\settings.json`.
- **Accounts.** Import existing accounts or press Create. Account creation
  runs the Python generators, so it needs Python 3 with Playwright installed on
  this machine; the doctor in Setup links the installers and offers the
  Playwright install. Everything else — the app, the lanes, chat, and tools —
  works without Python.
- **OpenCode is optional.** The chat app talks to the bridges directly. The
  OpenCode provider config is only needed if you also use OpenCode.

## Chat

The Chat button opens free-claude desktop in its own window: one conversation
on top of the selected lane, a model picker (lane, family, fast or thinking),
and tools with approvals.

Tools include shell, file read/write/edit, search, web fetch, an AI-driven side
browser, and image generation. Sensitive actions ask first; you can allow once,
always allow, or ignore. Slash commands: `/btw`, `/clear`, `/new`, `/tools`,
`/model`, `/stop`, `/help`.

## Lanes and ports

| Lane | Port |
| --- | --- |
| Doraverse | 8790 |
| DeepAI | 8788 |
| Capriole | 8792 |
| Chat | 8795 (8796–8798 if busy) |

Status colours mean what they say: green is healthy, amber is stopped or
warned, red is broken, blue is busy. A model that is unavailable or an account
whose proxy died is a note, not a broken lane.

## Notes

- Windows shows a SmartScreen "unknown publisher" prompt because the exe is
  unsigned. That is expected.
- The release ships without any data: no accounts, no settings, no logs. They
  are created on first run.
- The free proxy list rotates, so Capriole chat accounts are pinned to stable
  proxies where possible. Use your own proxies or Oxylabs if you want a fixed
  exit per pair of accounts.
- Licences for bundled components are in `THIRD-PARTY-NOTICES.md`.
