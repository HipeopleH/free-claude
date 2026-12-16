/**
 * freeclaude-code <-> freeclaude engine.
 *
 * The TUI is another client of the same local engine the desktop app uses.
 * This module finds a running engine, starts a headless one when needed, and
 * exposes the control API plus the merged model catalogue.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CODE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.dirname(CODE_DIR);

const DEFAULT_ENGINE = 'http://127.0.0.1:8895';

export function engineBase(value) {
    return String(value || process.env.FREECLAUDE_ENGINE || DEFAULT_ENGINE).replace(/\/+$/, '');
}

export async function api(base, route, options = {}) {
    const url = base.replace(/\/+$/, '') + route;
    const init = {
        method: options.method || 'GET',
        headers: {},
        signal: AbortSignal.timeout(options.timeout || 8000),
    };
    if (options.body !== undefined) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(options.body);
    }
    const response = await fetch(url, init);
    const raw = await response.text();
    let data = {};
    try {
        data = raw ? JSON.parse(raw) : {};
    } catch {
        data = { raw };
    }
    if (!response.ok) {
        const message = data?.error || data?.message || `HTTP ${response.status}`;
        const error = new Error(message);
        error.status = response.status;
        error.data = data;
        throw error;
    }
    return data;
}

export async function probe(base) {
    try {
        // /api/host reads both lane healths. On a cold bridge that can take a
        // couple of seconds, so a 1.5s probe would misreport a live engine.
        return await api(base, '/api/host', { timeout: 8000 });
    } catch {
        return null;
    }
}

export function exeCandidates() {
    const list = [];
    if (process.env.FREECLAUDE_EXE) list.push(process.env.FREECLAUDE_EXE);
    list.push(path.join(PACKAGE_ROOT, 'freeclaude.exe'));
    list.push(path.join(PACKAGE_ROOT, 'dist', 'freeclaude', 'freeclaude.exe'));
    list.push(path.join(PACKAGE_ROOT, '..', 'dist', 'freeclaude', 'freeclaude.exe'));
    list.push(path.join(PACKAGE_ROOT, '..', 'freeclaude.exe'));
    return [...new Set(list.map((item) => path.resolve(item)))];
}

export function findExe() {
    return exeCandidates().find((item) => {
        try {
            return fs.statSync(item).isFile();
        } catch {
            return false;
        }
    }) || '';
}

function candidateBases(base) {
    const list = [base];
    // The host walks 8895-8898 when another copy owns a port. Look at the same
    // range so a spawned headless engine is found wherever it landed.
    for (const port of [8895, 8896, 8897, 8898]) {
        list.push(`http://127.0.0.1:${port}`);
    }
    return [...new Set(list.map((item) => item.replace(/\/+$/, '')))];
}

export async function ensureEngine({ base = engineBase(), log = () => {}, start = true } = {}) {
    const bases = candidateBases(base);
    const probed = await Promise.all(bases.map(async (item) => ({ item, info: await probe(item) })));
    const found = probed.find((row) => row.info);
    if (found) return { base: found.item, info: found.info, child: null, owned: false };

    if (!start) {
        throw new Error(`The freeclaude engine is not answering on ${base}. Start the desktop app first.`);
    }

    const exe = findExe();
    if (!exe) {
        throw new Error(
            'The freeclaude engine is not running and freeclaude.exe was not found. ' +
            'Start the desktop app, or set FREECLAUDE_EXE to its path.'
        );
    }

    log(`engine: starting ${exe}`);
    const child = spawn(exe, ['--headless'], {
        cwd: path.dirname(exe),
        env: { ...process.env, FREECLAUDE_HEADLESS: '1' },
        stdio: 'ignore',
        windowsHide: true,
    });
    child.on('error', (error) => log(`engine: ${error.message}`));

    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        const round = await Promise.all(bases.map(async (item) => ({ item, info: await probe(item) })));
        const ready = round.find((row) => row.info);
        if (ready) return { base: ready.item, info: ready.info, child, owned: true };
        if (child.exitCode !== null) {
            throw new Error(`The freeclaude engine exited before it was ready (code ${child.exitCode}).`);
        }
    }
    stopEngine(child);
    throw new Error('The freeclaude engine did not become ready within 90 seconds.');
}

export function stopEngine(child) {
    if (!child || child.exitCode !== null) return;
    try {
        if (process.platform === 'win32') {
            spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
                stdio: 'ignore',
                windowsHide: true,
                timeout: 8000,
            });
        } else {
            child.kill('SIGTERM');
        }
    } catch {
        try { child.kill(); } catch { /* already gone */ }
    }
}

export async function catalogue(base) {
    return api(base, '/api/state', { timeout: 12000 });
}

export function laneBase(port) {
    return `http://127.0.0.1:${Number(port) || 0}/v1`;
}

export function laneById(state, id) {
    return (state?.lanes || []).find((lane) => lane.id === id) || null;
}

export function usableModels(state, laneId = '') {
    return (state?.models || []).filter((row) => {
        if (laneId && row.lane !== laneId) return false;
        return row.available !== false && row.id;
    });
}

export function pickDefaultModel(state, preferredLane = '') {
    const lanes = state?.lanes || [];
    const order = preferredLane
        ? [preferredLane]
        : ['capriole', 'infinall'];

    for (const laneId of order) {
        const lane = laneById(state, laneId);
        if (!lane || !lane.up) continue;
        const rows = usableModels(state, laneId);
        if (!rows.length) continue;
        const plain = rows.find((row) => row.mode !== 'thinking') || rows[0];
        return { ...plain, port: lane.port, laneLabel: lane.label || laneId };
    }

    for (const lane of lanes) {
        if (!lane.up) continue;
        const rows = usableModels(state, lane.id);
        if (rows.length) {
            const plain = rows.find((row) => row.mode !== 'thinking') || rows[0];
            return { ...plain, port: lane.port, laneLabel: lane.label || lane.id };
        }
    }
    return null;
}

export function applyModel(choice) {
    if (!choice) return null;
    process.env.FREECLAUDE_FORCE_OPENAI = '1';
    process.env.FREECLAUDE_ALLOW_NO_KEY = '1';
    process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'freeclaude';
    process.env.OPENAI_BASE_URL = laneBase(choice.port);
    return choice;
}

export function dataHome(info) {
    const fromEngine = info?.paths?.data;
    if (fromEngine) return fromEngine;
    const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local');
    return path.join(local, 'freeclaude');
}
