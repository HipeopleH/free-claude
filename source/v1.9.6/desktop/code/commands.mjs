/**
 * freeclaude-code commands.
 *
 * The open-claude-code shell already ships Claude Code's command set. These
 * commands bolt the freeclaude control plane onto it: lanes, proxy, Infinall,
 * the merged model catalogue and a single /controlpanel entry point.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

function pad(value, width) {
    return String(value).padEnd(width);
}

function mask(value) {
    const text = String(value || '');
    if (!text) return '(not set)';
    return text.length <= 4 ? '****' : `${text.slice(0, 2)}${'*'.repeat(Math.min(10, text.length - 4))}${text.slice(-2)}`;
}

function laneName(id) {
    return id === 'infinall' ? 'Infinall' : id === 'capriole' ? 'Capriole' : id || 'auto';
}

function sessionLine(info) {
    const session = info?.session || {};
    if (!session.mode) return '';
    const parts = [`${session.mode} session`];
    if (session.used != null || session.limit != null) {
        parts.push(`${session.used ?? 0}/${session.limit ?? '?'} messages`);
    }
    if (session.rotations != null) parts.push(`${session.rotations} rotation(s)`);
    if (session.rotateEvery) parts.push(`auto-rotate every ${session.rotateEvery}`);
    const exit = session.ip || session.proxyHost || '';
    if (exit) parts.push(`exit ${exit}`);
    return parts.join(' · ');
}

function sessionError(info) {
    const text = String(info?.session?.lastError || '').trim();
    if (!text) return '';
    try {
        const parsed = JSON.parse(text);
        return parsed?.detail?.message || parsed?.message || text;
    } catch {
        return text.slice(0, 180);
    }
}

export function installCommands(COMMANDS, ctx) {
    const open = (tab) => {
        const hook = globalThis.__FREECLAUDE_TUI__;
        if (hook && typeof hook.openPanel === 'function') {
            hook.openPanel(tab);
            return true;
        }
        return false;
    };

    COMMANDS['/controlpanel'] = {
        description: 'Open the freeclaude control panel (lanes, proxy, Infinall, models, memory, logs)',
        handler(args) {
            const tab = String(args || '').trim().split(/\s+/)[0].toLowerCase() || 'lanes';
            const known = ['lanes', 'proxy', 'infinall', 'models', 'memory', 'logs'];
            const target = known.includes(tab) ? tab : 'lanes';
            return open(target)
                ? `Opening the control panel: ${target}. Esc returns to chat.`
                : 'The control panel needs the interactive TUI. Run freeclaude-code without -p.';
        },
    };

    COMMANDS['/lanes'] = {
        description: 'Open the lane control tab',
        handler() {
            return open('lanes') ? 'Opening lanes.' : 'Run freeclaude-code interactively to use the panel.';
        },
    };

    COMMANDS['/proxy'] = {
        description: 'Open the shared proxy route tab',
        handler() {
            return open('proxy') ? 'Opening the proxy route.' : 'Run freeclaude-code interactively to use the panel.';
        },
    };

    COMMANDS['/infinall'] = {
        description: 'Open the Infinall account and lane tab',
        handler() {
            return open('infinall') ? 'Opening Infinall.' : 'Run freeclaude-code interactively to use the panel.';
        },
    };

    COMMANDS['/account'] = {
        description: 'Alias for /infinall',
        handler() {
            return open('infinall') ? 'Opening Infinall.' : 'Run freeclaude-code interactively to use the panel.';
        },
    };

    COMMANDS['/models'] = {
        description: 'Open the live model catalogue (Capriole + Infinall)',
        async handler() {
            if (open('models')) return 'Opening the live catalogue.';
            // Print mode has no panel; list the same merged catalogue instead.
            const state = await ctx.getState(true);
            const lines = [];
            for (const lane of state?.lanes || []) {
                const rows = (state.models || []).filter(
                    (row) => row.lane === lane.id && row.available !== false
                );
                lines.push(`${lane.label || lane.id}${lane.up ? '' : ' (down)'}`);
                for (const row of rows) {
                    lines.push(`  ${row.id}${row.mode === 'thinking' ? '  [thinking]' : ''}`);
                }
                if (!rows.length) lines.push('  no models reported');
            }
            return lines.join('\n') || 'No models reported by the engine.';
        },
    };

    COMMANDS['/infinall-memory'] = {
        description: 'Open the Infinall memory toggle',
        handler() {
            return open('memory') ? 'Opening Infinall memory.' : 'Run freeclaude-code interactively to use the panel.';
        },
    };

    COMMANDS['/logs'] = {
        description: 'Tail the engine, bridge and Infinall logs',
        handler() {
            return open('logs') ? 'Opening logs.' : 'Run freeclaude-code interactively to use the panel.';
        },
    };

    COMMANDS['/lane'] = {
        description: 'Show or switch lane (capriole, infinall, auto)',
        async handler(args, state) {
            const wanted = String(args || '').trim().toLowerCase();
            if (!wanted) {
                const current = ctx.currentModel();
                let stateNow = null;
                try { stateNow = await ctx.getState(); } catch { /* engine may be busy */ }
                const lanes = stateNow?.lanes || [];
                const rows = lanes.map((lane) => {
                    const count = (stateNow?.models || []).filter(
                        (row) => row.lane === lane.id && row.available !== false
                    ).length;
                    return `  ${pad(laneName(lane.id), 10)} ${lane.up ? 'up  ' : 'down'}  ${count} models` +
                        (lane.note ? `  (${lane.note})` : '');
                });
                return [
                    `Current: ${laneName(current?.lane)} · ${current?.model || 'no model'}`,
                    ...rows,
                ].join('\n');
            }
            if (!['capriole', 'infinall', 'auto'].includes(wanted)) {
                return 'Usage: /lane capriole|infinall|auto';
            }
            try {
                const choice = await ctx.setLane(wanted === 'auto' ? '' : wanted);
                if (!choice) return `No usable model is up on ${laneName(wanted)}.`;
                state.model = choice.id;
                return `Lane ${laneName(wanted)} · model ${choice.id} · ${choice.laneLabel}`;
            } catch (error) {
                return `Lane switch failed: ${error.message}`;
            }
        },
    };

    COMMANDS['/route'] = {
        description: 'Alias for /lane',
        async handler(args, state) {
            return COMMANDS['/lane'].handler(args, state);
        },
    };

    COMMANDS['/model'] = {
        description: 'Show or switch model (use /models to browse the live catalogue)',
        async handler(args, state) {
            if (!args) {
                const current = ctx.currentModel();
                return [
                    `Current model: ${current?.model || state.model || 'default'}`,
                    `Lane: ${laneName(current?.lane)}`,
                    'Browse the live catalogue with /models.',
                ].join('\n');
            }
            try {
                const choice = await ctx.setModelById(String(args).trim());
                if (!choice) return `No model matches "${args}".`;
                state.model = choice.id;
                return `Model switched to ${choice.id} on ${laneName(choice.lane)}.`;
            } catch (error) {
                return `Model switch failed: ${error.message}`;
            }
        },
    };

    COMMANDS['/doctor'] = {
        description: 'Check the engine, both lanes, proxy and the active model',
        async handler(args, state) {
            const lines = [];
            let info = null;
            let catalog = null;
            try {
                info = await ctx.getInfo(true);
                catalog = await ctx.getState(true);
            } catch (error) {
                return `Engine check failed: ${error.message}`;
            }
            const current = ctx.currentModel();
            lines.push(`freeclaude engine: ${ctx.base}  (v${info?.version || '?'})`);
            lines.push(`Model: ${state.model || current?.model || 'default'}  lane ${laneName(current?.lane)}`);
            lines.push(`Data: ${info?.paths?.data || '?'}`);
            for (const lane of catalog?.lanes || []) {
                const count = (catalog.models || []).filter(
                    (row) => row.lane === lane.id && row.available !== false
                ).length;
                lines.push(
                    `  ${pad(laneName(lane.id), 10)} ${lane.up ? 'up  ' : 'down'}  port ${lane.port}  ${count} models` +
                    (lane.accounts != null ? `  ${lane.accounts} account(s)` : '') +
                    (lane.note ? `  ${lane.note}` : '')
                );
            }
            const proxy = info?.proxy || {};
            const exit = info?.session?.ip || info?.session?.proxyHost || '';
            lines.push(
                `Proxy: ${proxy.mode || 'direct'}` +
                (exit ? `  exit ${exit}` : '') +
                (proxy.configured ? '' : '  (not configured)')
            );
            const line = sessionLine(info);
            if (line) lines.push(`Capriole ${line}`);
            const sessionNote = sessionError(info);
            if (sessionNote) lines.push(`  ${sessionNote}`);
            const infinall = info?.infinall || {};
            lines.push(
                `Infinall account: ${infinall.email || 'none'}` +
                (infinall.hasSession ? '' : '  (generate one from /infinall)')
            );
            lines.push(`Tools: ${state.tools?.list?.()?.length || 0}`);
            return lines.join('\n');
        },
    };

    COMMANDS['/init'] = {
        description: 'Write FREECLAUDE.md with the project layout',
        handler() {
            const file = path.join(process.cwd(), 'FREECLAUDE.md');
            if (fs.existsSync(file)) return `FREECLAUDE.md already exists at ${file}.`;
            let entries = [];
            try {
                entries = fs.readdirSync(process.cwd(), { withFileTypes: true })
                    .filter((entry) => !entry.name.startsWith('.') && entry.name !== 'node_modules')
                    .slice(0, 80)
                    .map((entry) => `- ${entry.isDirectory() ? `${entry.name}/` : entry.name}`);
            } catch { /* empty directory */ }
            const body = [
                '# FREECLAUDE.md',
                '',
                'Project notes for freeclaude-code. Keep this file short and specific.',
                '',
                '## Layout',
                ...(entries.length ? entries : ['- (empty project)']),
                '',
                '## Commands',
                '- Build: ',
                '- Test: ',
                '',
                '## Rules',
                '- Read before editing.',
                '- Keep changes focused.',
                '',
            ].join('\n');
            fs.writeFileSync(file, body, 'utf8');
            return `Wrote ${file}.`;
        },
    };

    COMMANDS['/new'] = {
        description: 'Start a fresh conversation',
        handler(args, state) {
            state.messages.length = 0;
            state.turnCount = 0;
            state.tokenUsage = { input: 0, output: 0 };
            return 'New conversation.';
        },
    };

    COMMANDS['/resume'] = {
        description: 'Resume the saved session for this project',
        handler(args, state) {
            const manager = state._sessionManager;
            if (!manager || typeof manager.resume !== 'function') {
                return 'No saved session is available for this project.';
            }
            const restored = manager.resume(state);
            return restored
                ? `Resumed ${manager.sessionId} (${state.messages.length} messages).`
                : 'No saved session is available for this project.';
        },
    };

    COMMANDS['/chats'] = {
        description: 'Show the saved session for this project',
        handler(args, state) {
            const manager = state._sessionManager;
            if (!manager) return 'No session manager.';
            const dir = manager.getSessionDir?.() || '';
            const file = dir ? path.join(dir, 'session.json') : '';
            if (!file || !fs.existsSync(file)) return `No saved session yet. It will be written to ${dir || 'the data folder'}.`;
            return `Saved session: ${file}`;
        },
    };

    COMMANDS['/files'] = {
        description: 'List project files (git-aware, ignores node_modules and .git)',
        handler() {
            try {
                const out = execFileSync('git', ['ls-files'], {
                    cwd: process.cwd(),
                    encoding: 'utf8',
                    timeout: 5000,
                    windowsHide: true,
                }).trim();
                const rows = out.split(/\r?\n/).filter(Boolean).slice(0, 200);
                return rows.length ? rows.join('\n') : 'No tracked files.';
            } catch {
                let rows = [];
                try {
                    rows = fs.readdirSync(process.cwd(), { withFileTypes: true })
                        .filter((entry) => !entry.name.startsWith('.') && entry.name !== 'node_modules')
                        .map((entry) => entry.name + (entry.isDirectory() ? '/' : ''));
                } catch { /* nothing */ }
                return rows.length ? rows.join('\n') : 'Empty project.';
            }
        },
    };

    COMMANDS['/connect'] = {
        description: 'Show the local OpenAI-compatible endpoints',
        async handler() {
            let catalog = null;
            try { catalog = await ctx.getState(); } catch { /* ignore */ }
            const rows = ['Local OpenAI-compatible endpoints:'];
            for (const lane of catalog?.lanes || []) {
                rows.push(`  ${pad(laneName(lane.id), 10)} http://127.0.0.1:${lane.port}/v1   (${lane.up ? 'up' : 'down'})`);
            }
            rows.push('Any key works on loopback. Point OpenCode, Continue, Aider or the TUI at one of these.');
            return rows.join('\n');
        },
    };

    COMMANDS['/proxy-status'] = {
        description: 'Show the saved proxy route and its last exit',
        async handler() {
            const info = await ctx.getInfo(true);
            const proxy = info?.proxy || {};
            const lines = [`Mode: ${proxy.mode || 'direct'}`];
            if (proxy.proxyscrape) {
                lines.push(`ProxyScrape: ${proxy.proxyscrape.username || '(no username)'} · ${proxy.proxyscrape.count || 0} host(s)`);
            }
            if (proxy.custom) {
                lines.push(`Custom: ${proxy.custom.host || ''}:${proxy.custom.port || ''} ${proxy.custom.username ? `(${proxy.custom.username})` : ''}`);
            }
            const exit = info?.session?.ip || info?.session?.proxyHost || info?.session?.proxy || '';
            lines.push(exit ? `Last exit: ${exit}` : 'Last exit: not reported yet');
            const line = sessionLine(info);
            if (line) lines.push(`Capriole ${line}`);
            const sessionNote = sessionError(info);
            if (sessionNote) lines.push(`  ${sessionNote}`);
            return lines.join('\n');
        },
    };

    COMMANDS['/rotate'] = {
        description: 'Rotate the Capriole exit now (same route the GUI uses)',
        async handler() {
            const session = await ctx.rotateProxy();
            const exit = session?.ip || session?.proxyHost || 'a new exit';
            return `Rotating the Capriole exit → ${exit}. The next message uses the new IP.`;
        },
    };

    COMMANDS['/rotate-proxy'] = {
        description: 'Alias for /rotate',
        async handler() {
            return COMMANDS['/rotate'].handler();
        },
    };

    return COMMANDS;
}
