#!/usr/bin/env node
/**
 * freeclaude-code — the coding front end.
 *
 * Same engine and data as the desktop app, a terminal UI instead of a window.
 * The shell is open-claude-code v2 (MIT); this file is the adapter that points
 * it at the local Capriole and Infinall bridges and adds /controlpanel.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
    applyModel,
    catalogue,
    dataHome,
    engineBase,
    ensureEngine,
    laneById,
    pickDefaultModel,
    stopEngine,
    usableModels,
} from './engine.mjs';
import { installCommand } from './path.mjs';
import { claudeVersion, hasClaudeShell, runClaudeShell } from './claude-shell.mjs';

const VERSION = '1.9.7';

function shellVersion() {
    try {
        const file = new URL('./occ/package.json', import.meta.url);
        return JSON.parse(fs.readFileSync(file, 'utf8')).version || '2.x';
    } catch {
        return '2.x';
    }
}

function usage() {
    const shell = hasClaudeShell() && process.env.FREECLAUDE_SHELL !== 'classic'
        ? `Claude Code ${claudeVersion()} shell`
        : `open-claude-code shell v${shellVersion()}`;
    return [
        `freeclaude-code ${VERSION}  (TUI shell: ${shell})`,
        '',
        'Usage:',
        '  freeclaude-code                     interactive coding TUI',
        '  freeclaude-code -p "fix the tests"  one-shot, no TUI',
        '  freeclaude-code --doctor            check engine, lanes, proxy, models',
        '',
        'Options:',
        '  -p, --print <prompt>   run one prompt and exit',
        '      --json             with -p, print one JSON result',
        '      --stream-json      with -p, print every event as JSONL',
        '      --model <id>       start on a specific model',
        '      --lane <id>        start on capriole or infinall',
        '      --engine <url>     attach to a specific engine (default http://127.0.0.1:8895)',
        '      --no-start         never spawn the engine; attach only',
        '      --install-path     add freeclaude-code to this user PATH and exit',
        '      --classic          use the open-claude-code shell instead of Claude Code',
        '      --controlpanel [tab]  open lanes/proxy/infinall/models/memory/logs',
        '  -y, --yes              auto-approve tools (same as bypassPermissions)',
        '      --version          print the version',
        '  -h, --help             this text',
        '',
        'In the Claude Code shell:',
        '  /controlpanel          open the freeclaude control panel in a new window',
        '  /model, /clear, ...    Claude Code commands work as usual',
        '  Ctrl+C exits.',
        '',
        'In the classic TUI (--classic):',
        '  /controlpanel          lanes, proxy, Infinall, models, memory, logs',
        '  /model <id>            switch model        /models   live catalogue',
        '  /lane <id>             switch lane         /doctor   health check',
        '  /proxy                 proxy route        /infinall generate/account',
        '',
        'Start on a freeclaude model with --lane/--model; the Anthropic bridge',
        'maps the Claude Code request to that lane model.',
    ].join('\n');
}

function parseArgs(argv) {
    const out = {
        prompt: '',
        json: false,
        streamJson: false,
        model: '',
        lane: '',
        engine: '',
        yes: false,
        start: true,
        help: false,
        version: false,
        doctor: false,
    };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '-p' || arg === '--print') {
            out.prompt = argv[index + 1] ?? '';
            index += 1;
        } else if (arg === '--json') {
            out.json = true;
        } else if (arg === '--stream-json') {
            out.streamJson = true;
        } else if (arg === '--model') {
            out.model = argv[index + 1] ?? '';
            index += 1;
        } else if (arg === '--lane') {
            out.lane = argv[index + 1] ?? '';
            index += 1;
        } else if (arg === '--engine') {
            out.engine = argv[index + 1] ?? '';
            index += 1;
        } else if (arg === '--yes' || arg === '-y') {
            out.yes = true;
        } else if (arg === '--no-start') {
            out.start = false;
        } else if (arg === '--install-path') {
            out.installPath = true;
        } else if (arg === '--classic') {
            out.classic = true;
        } else if (arg === '--controlpanel' || arg === '--panel') {
            out.panel = true;
            const next = argv[index + 1];
            if (next && ['lanes', 'proxy', 'infinall', 'models', 'memory', 'logs'].includes(next)) {
                out.panelTab = next;
                index += 1;
            }
        } else if (arg === '--doctor') {
            out.doctor = true;
        } else if (arg === '--version' || arg === '-v') {
            out.version = true;
        } else if (arg === '--help' || arg === '-h') {
            out.help = true;
        } else if (!arg.startsWith('-') && !out.prompt) {
            out.prompt = arg;
        }
    }
    return out;
}

function resolveModel(state, id, lanePreference = '') {
    if (!id) return pickDefaultModel(state, lanePreference);
    let wanted = String(id).trim();
    let laneId = lanePreference;
    const split = wanted.indexOf(':');
    if (split > 0) {
        const prefix = wanted.slice(0, split);
        if (prefix === 'capriole' || prefix === 'infinall') {
            laneId = prefix;
            wanted = wanted.slice(split + 1);
        }
    }
    let rows = usableModels(state, laneId);
    let row = rows.find((item) => item.id === wanted);
    if (!row) {
        rows = usableModels(state);
        row = rows.find((item) => item.id === wanted && (!laneId || item.lane === laneId))
            || rows.find((item) => item.id === wanted);
    }
    if (!row) {
        const lane = laneById(state, laneId) || (state?.lanes || []).find((item) => item.up)
            || (state?.lanes || [])[0];
        row = {
            id: wanted,
            name: wanted,
            lane: lane?.id || laneId || 'capriole',
            port: lane?.port,
            mode: '',
            context: 0,
        };
    }
    const lane = laneById(state, row.lane) || laneById(state, laneId);
    return {
        ...row,
        lane: row.lane || lane?.id || laneId || 'capriole',
        port: row.port || lane?.port || 8792,
        laneLabel: lane?.label || (row.lane === 'infinall' ? 'Infinall' : 'Capriole'),
    };
}

/**
 * Build the /model picker rows and the resolver the Anthropic shim uses.
 *
 * The real Claude Code shell asks for a model by the value it was given, so a
 * value like "infinall:FW-GLM-5.3" has to map back to that lane's bridge port.
 * Anything it does not know (the three built-in Anthropic names, "default")
 * falls back to the model this run started with.
 */
function modelRouter(state, fallback) {
    const index = new Map();
    const rows = usableModels(state);
    for (const row of rows) {
        const lane = laneById(state, row.lane);
        const entry = {
            id: row.id,
            name: row.name || row.id,
            lane: row.lane,
            port: lane?.port || row.port,
        };
        index.set(`${entry.lane}:${entry.id}`, entry);
        if (!index.has(entry.id)) index.set(entry.id, entry);
    }
    const models = rows.map((row) => ({ id: row.id, name: row.name || row.id, lane: row.lane }));
    const resolve = (requested, choice) => {
        const wanted = String(requested || '').trim();
        const hit = index.get(wanted) || index.get(wanted.replace(/^.*:/, ''));
        const row = hit || choice || fallback;
        return {
            base: `http://127.0.0.1:${row.port || 8792}`,
            model: row.id,
        };
    };
    return { models, resolve };
}

async function main() {
    const args = parseArgs(process.argv.slice(2));

    // Make the plain `freeclaude-code` command work after this first run. The
    // release is a portable zip, so nothing else puts it on PATH. Do this even
    // for --version/--help: checking the version is the most likely first run.
    const registration = installCommand({ force: Boolean(args.installPath) });
    if (args.installPath) {
        if (registration.kind === 'failed' || registration.kind === 'skipped') {
            console.error(
                'freeclaude-code: could not register the command. ' +
                'Run this from the extracted freeclaude folder, or add it to PATH yourself: ' +
                (registration.where || process.cwd())
            );
            return 1;
        }
        console.log(
            registration.changed
                ? `Installed: run "freeclaude-code" from any new terminal (${registration.where}).`
                : `Already installed: run "freeclaude-code" from any new terminal (${registration.where}).`
        );
        return 0;
    }
    if (registration.changed) {
        const notice = registration.kind === 'shim'
            ? 'freeclaude-code: the command is now available in new terminals - just run "freeclaude-code".'
            : `freeclaude-code: added ${registration.where} to your user PATH. Open a new terminal to use "freeclaude-code".`;
        // Keep the one-line notice on stderr only when stdout is machine-read.
        if (args.json || args.streamJson) console.error(notice);
        else console.log(notice);
    }

    if (args.version) {
        const shell = hasClaudeShell() && !args.classic
            ? `Claude Code ${claudeVersion()} shell`
            : `open-claude-code shell v${shellVersion()}`;
        console.log(`freeclaude-code ${VERSION} (${shell})`);
        return 0;
    }
    if (args.help) {
        console.log(usage());
        return 0;
    }

    // The real Claude Code shell is the default when it is vendored; the
    // open-claude-code shell stays available with --classic (and is the
    // fallback for a build that does not include the vendored CLI).
    const shell = args.classic || process.env.FREECLAUDE_SHELL === 'classic' || !hasClaudeShell()
        ? 'classic'
        : 'claude';

    const wantedBase = engineBase(args.engine);
    let engine;
    try {
        engine = await ensureEngine({
            base: wantedBase,
            // The doctor starts the bundled engine when none is running, then
            // stops it again below. A self-contained download must be able to
            // prove it works without the desktop app already open.
            start: args.start,
            log: (line) => {
                if (process.env.FREECLAUDE_DEBUG === '1') console.error(line);
            },
        });
    } catch (error) {
        console.error(`freeclaude-code: ${error.message}`);
        return 1;
    }

    const base = engine.base;
    process.env.FREECLAUDE_ENGINE = base;
    process.env.FREECLAUDE_FORCE_OPENAI = '1';
    process.env.FREECLAUDE_ALLOW_NO_KEY = '1';
    process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'freeclaude';
    process.env.FREECLAUDE_CODE_HOME = path.join(dataHome(engine.info), 'code');
    globalThis.__FREECLAUDE_ENGINE__ = base;

    if (engine.owned) {
        const stop = () => stopEngine(engine.child);
        process.on('exit', stop);
        process.on('SIGINT', () => { stop(); process.exit(0); });
        process.on('SIGTERM', () => { stop(); process.exit(0); });
    }

    let state = null;
    try {
        state = await catalogue(base);
    } catch (error) {
        console.error(`freeclaude-code: the model catalogue is unavailable: ${error.message}`);
    }

    // Capriole's guest allowance is 5 messages per exit. When every saved exit
    // is spent the lane still reports "up", so start on Infinall instead of
    // failing the first prompt. An explicit --lane always wins.
    let preferredLane = args.lane;
    if (!preferredLane) {
        const session = engine.info?.session || {};
        // "ready: false" is normal while a lane is opening or rotating, so only
        // a real refusal moves the default. Rotation still gets its chance.
        const spent = /limit|registration|quota/i.test(String(session.lastError || ''));
        if (spent) preferredLane = 'infinall';
    }

    let current = args.model
        ? resolveModel(state, args.model, preferredLane)
        : pickDefaultModel(state, preferredLane);

    if (!current) {
        const lane = (state?.lanes || [])[0] || { id: 'capriole', port: 8792, label: 'Capriole' };
        current = {
            id: process.env.FREECLAUDE_MODEL || 'gpt-6.2-sol',
            name: process.env.FREECLAUDE_MODEL || 'gpt-6.2-sol',
            lane: lane.id,
            port: lane.port,
            laneLabel: lane.label,
            mode: '',
            context: 0,
        };
    }
    applyModel(current);
    const router = modelRouter(state, current);

    const [{ createAgentLoop }, { createToolRegistry }, { createPermissionChecker },
        { HookEngine }, { loadSettings }, { SessionManager }, { CheckpointManager },
        { PromptCache }, commandModule, freeCommands] = await Promise.all([
        import('./occ/src/core/agent-loop.mjs'),
        import('./occ/src/tools/registry.mjs'),
        import('./occ/src/permissions/checker.mjs'),
        import('./occ/src/hooks/engine.mjs'),
        import('./occ/src/config/settings.mjs'),
        import('./occ/src/core/session.mjs'),
        import('./occ/src/core/checkpoints.mjs'),
        import('./occ/src/core/cache.mjs'),
        import('./occ/src/ui/commands.mjs'),
        import('./commands.mjs'),
    ]);

    const settings = await loadSettings();
    if (args.yes) settings.permissions = { ...settings.permissions, defaultMode: 'bypassPermissions' };
    settings.model = current.id;

    const tools = createToolRegistry();
    const permissions = createPermissionChecker(settings.permissions);
    const hooks = new HookEngine(settings.hooks);
    const sessionManager = new SessionManager();
    const checkpointManager = new CheckpointManager();
    const promptCache = new PromptCache();

    let agentLoader = null;
    let skillsLoader = null;
    try {
        const { AgentLoader } = await import('./occ/src/agents/loader.mjs');
        agentLoader = new AgentLoader();
        agentLoader.load?.();
    } catch { /* optional */ }
    try {
        const { SkillsLoader } = await import('./occ/src/skills/loader.mjs');
        skillsLoader = new SkillsLoader();
        skillsLoader.load?.();
    } catch { /* optional */ }
    const skillTool = tools.get?.('Skill');
    if (skillTool && skillsLoader) skillTool._skillsLoader = skillsLoader;

    const loop = createAgentLoop({
        model: current.id,
        tools,
        permissions,
        settings,
        hooks,
        cascade: null,
    });
    loop.state._sessionManager = sessionManager;
    loop.state._checkpointManager = checkpointManager;
    loop.state._promptCache = promptCache;
    loop.state._hooks = settings.hooks;
    loop.state._permissionMode = settings.permissions?.defaultMode || 'default';
    loop.state._agentLoader = agentLoader;
    loop.state._skillsLoader = skillsLoader;
    loop.state._engine = base;

    // Persist the conversation after every completed prompt. The shell already
    // knows how to write a session; this just makes the save automatic.
    const rawRun = loop.run.bind(loop);
    loop.run = async function* runAndSave(message, options) {
        yield* rawRun(message, options);
        try {
            sessionManager.save(loop.state);
        } catch { /* a read-only project must not break chat */ }
    };

    let infoCache = { at: 0, value: engine.info };
    let stateCache = { at: 0, value: state };

    const ctx = {
        base,
        currentModel: () => ({
            ...current,
            model: loop.state.model,
            lane: current.lane,
        }),
        getInfo: async (force = false) => {
            if (!force && Date.now() - infoCache.at < 2500 && infoCache.value) return infoCache.value;
            const { api } = await import('./engine.mjs');
            infoCache = { at: Date.now(), value: await api(base, '/api/host', { timeout: 5000 }) };
            return infoCache.value;
        },
        getState: async (force = false) => {
            if (!force && Date.now() - stateCache.at < 5000 && stateCache.value) return stateCache.value;
            stateCache = { at: Date.now(), value: await catalogue(base) };
            return stateCache.value;
        },
        setLane: async (laneId) => {
            const latest = await catalogue(base);
            const next = pickDefaultModel(latest, laneId);
            if (!next) return null;
            applyModel(next);
            current = next;
            loop.state.model = next.id;
            return next;
        },
        setModelById: async (id) => {
            const latest = await catalogue(base);
            const next = resolveModel(latest, id, current?.lane || '');
            applyModel(next);
            current = next;
            loop.state.model = next.id;
            return next;
        },
        rotateProxy: async () => {
            const latest = await catalogue(base);
            const lane = laneById(latest, 'capriole');
            if (!lane) throw new Error('Capriole is not reported by the engine.');
            if (!lane.up) throw new Error('Capriole is down. Start it from /controlpanel lanes.');
            const { api } = await import('./engine.mjs');
            return await api(`http://127.0.0.1:${lane.port}`, '/__bridge/rotate', {
                method: 'POST',
                body: {},
                timeout: 15000,
            });
        },
    };

    freeCommands.installCommands(commandModule.COMMANDS, ctx);

    // The control panel selects a row straight from the merged catalogue.
    // Route that through the same state the slash commands use.
    globalThis.__FREECLAUDE_SELECT_MODEL__ = async (row) => {
        let port = row.port;
        if (!port) {
            try {
                const latest = await ctx.getState(true);
                port = laneById(latest, row.lane)?.port;
            } catch { /* fall back to the default port below */ }
        }
        const next = {
            ...row,
            port: port || 8792,
            laneLabel: row.lane === 'infinall' ? 'Infinall' : 'Capriole',
        };
        applyModel(next);
        current = next;
        loop.state.model = next.id;
        return next;
    };

    if (args.doctor) {
        const output = await commandModule.COMMANDS['/doctor'].handler('', loop.state);
        console.log(output);
        stopEngine(engine.child);
        return 0;
    }

    if (args.panel) {
        if (!process.stdout.isTTY || !process.stdin.isTTY) {
            console.error('freeclaude-code: the control panel needs a terminal.');
            stopEngine(engine.child);
            return 1;
        }
        const { runControlPanel } = await import('./occ/src/ui/panel.mjs');
        await runControlPanel({ engine: base, tab: args.panelTab || 'lanes', agentLoop: loop });
        stopEngine(engine.child);
        return 0;
    }

    if (args.prompt) {
        if (args.prompt.startsWith('/')) {
            const result = await commandModule.executeCommand(args.prompt, loop.state);
            console.log(result.response);
            stopEngine(engine.child);
            return result.exit ? 0 : 0;
        }
        if (shell === 'claude') {
            const extra = [];
            if (args.streamJson) extra.push('--output-format', 'stream-json', '--verbose');
            // Always ask for JSON, even in text mode: it lets this wrapper turn
            // an empty/errored run into a clear message and a non-zero exit.
            else extra.push('--output-format', 'json');
            if (args.yes) extra.push('--dangerously-skip-permissions');
            const run = await runClaudeShell({
                choice: current,
                args: ['-p', args.prompt, ...extra],
                home: process.env.FREECLAUDE_CODE_HOME,
                skipPermissions: args.yes,
                capture: !args.streamJson,
                models: router.models,
                resolveModel: router.resolve,
            });
            stopEngine(engine.child);
            if (args.streamJson) return run;

            const { code, stdout, stderr } = run;
            if (process.env.FREECLAUDE_DEBUG === '1' && stderr.trim()) process.stderr.write(stderr);
            let data = null;
            try {
                data = JSON.parse(stdout.trim());
            } catch {
                /* fall back to raw stdout below */
            }

            if (args.json) {
                // Keep the machine contract: the CLI's JSON goes out unchanged.
                if (stdout.trim()) process.stdout.write(stdout.endsWith('\n') ? stdout : `${stdout}\n`);
                if (data?.is_error) {
                    if (data.result) console.error(`error: ${data.result}`);
                    return 1;
                }
                return code ?? 0;
            }

            const result = String(data?.result ?? stdout).trim();
            if (data?.is_error) {
                console.error(`error: ${result || 'the model returned an error.'}`);
                if (stderr.trim()) console.error(stderr.trim());
                return 1;
            }
            if (!result) {
                console.error('error: the model returned no output.');
                if (stderr.trim()) console.error(stderr.trim());
                return 2;
            }
            console.log(result);
            return code ?? 0;
        }
        let failed = false;
        let streamed = false;
        const events = [];
        for await (const event of loop.run(args.prompt)) {
            events.push(event);
            if (event.type === 'error') {
                failed = true;
                if (!args.json && !args.streamJson) console.error(`error: ${event.message}`);
            }
            if (args.streamJson) {
                console.log(JSON.stringify(event));
                continue;
            }
            if (args.json) continue;
            if (event.type === 'stream_event') {
                streamed = true;
                process.stdout.write(event.text || '');
            } else if (event.type === 'assistant' && !streamed && event.content) {
                process.stdout.write(event.content);
            } else if (event.type === 'tool_progress') {
                process.stderr.write(`[${event.tool}] running\n`);
            } else if (event.type === 'result') {
                const text = typeof event.result === 'string' ? event.result : JSON.stringify(event.result);
                process.stderr.write(`[${event.tool}] ${String(text).slice(0, 160)}\n`);
            }
        }
        if (args.json) {
            const text = events
                .filter((event) => event.type === 'assistant')
                .map((event) => event.content)
                .filter(Boolean)
                .join('\n');
            console.log(JSON.stringify({
                result: text,
                model: loop.state.model,
                usage: loop.state.tokenUsage,
                events,
            }));
        } else if (!args.streamJson) {
            process.stdout.write('\n');
        }
        try { sessionManager.save(loop.state); } catch { /* ignore */ }
        stopEngine(engine.child);
        return failed ? 1 : 0;
    }

    if (!process.stdout.isTTY || !process.stdin.isTTY) {
        console.error('freeclaude-code: the interactive TUI needs a terminal. Use -p "prompt" for one-shot runs.');
        stopEngine(engine.child);
        return 1;
    }

    if (shell === 'claude') {
        const code = await runClaudeShell({
            choice: current,
            args: args.yes ? ['--dangerously-skip-permissions'] : [],
            home: process.env.FREECLAUDE_CODE_HOME,
            skipPermissions: args.yes,
            models: router.models,
            resolveModel: router.resolve,
        });
        stopEngine(engine.child);
        return code;
    }

    try {
        const { startInkApp } = await import('./occ/src/ui/app.mjs');
        const instance = startInkApp(loop, settings);
        await instance.waitUntilExit();
        // Ink leaves its last frame on screen by default, which strands the
        // input box and status bar under the shell prompt. Remove the live
        // frame so the terminal is left clean; scrollback stays intact.
        try { instance.clear(); } catch { /* already gone */ }
    } catch (error) {
        console.error(`freeclaude-code: ${error.message}`);
        stopEngine(engine.child);
        return 1;
    }

    try { sessionManager.save(loop.state); } catch { /* ignore */ }
    stopEngine(engine.child);
    return 0;
}

main().then((code) => {
    if (typeof code === 'number') process.exitCode = code;
}).catch((error) => {
    console.error(`freeclaude-code: ${error.stack || error.message}`);
    process.exitCode = 1;
});
