/**
 * Launch the real Claude Code shell (vendored copy of the reconstructed CLI)
 * against one freeclaude lane through the Anthropic <-> OpenAI shim.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAnthropicShim } from './anthropic.mjs';

const CODE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const CLAUDE_DIR = path.join(CODE_DIR, 'claude');
export const CLAUDE_CLI = path.join(CLAUDE_DIR, 'cli.js');

export function hasClaudeShell() {
    try {
        return fs.statSync(CLAUDE_CLI).isFile();
    } catch {
        return false;
    }
}

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return {};
    }
}

function writeJson(file, value) {
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

/**
 * Prepare an isolated Claude Code config dir.
 *
 * The reconstructed shell keeps onboarding, trust and API-key approval in
 * `.claude.json`, not in `settings.json`. Without these flags a fresh install
 * opens on a welcome/trust screen instead of the chat, and the dummy key looks
 * like an unapproved custom key. Every launch re-applies them for the current
 * folder so a new project does not ask "Do you trust the files here?".
 */
function seedConfig(home, { skipPermissions = false, models = [] } = {}) {
    fs.mkdirSync(home, { recursive: true });

    const settingsFile = path.join(home, 'settings.json');
    const settings = readJson(settingsFile);
    if (!settings.theme) settings.theme = 'dark';
    if (settings.autoUpdatesChannel === undefined) settings.autoUpdatesChannel = 'stable';
    writeJson(settingsFile, settings);

    const configFile = path.join(home, '.claude.json');
    const config = readJson(configFile);
    config.hasCompletedOnboarding = true;
    if (skipPermissions) config.bypassPermissionsModeAccepted = true;

    // Put the freeclaude lanes into the shell's /model picker. Values are
    // "lane:model" so the picker can switch lanes without a restart; the shim
    // maps the value back to a bridge port and upstream model id.
    if (models.length) {
        config.additionalModelOptionsCache = models.map((row) => ({
            value: `${row.lane}:${row.id}`,
            label: row.name && row.name !== row.id ? `${row.name} (${row.lane})` : `${row.id} (${row.lane})`,
            description: `${row.lane === 'infinall' ? 'Infinall' : 'Capriole'} · ${row.id}`,
        }));
    }

    const key = 'freeclaude';
    const hash = key.slice(-20);
    const responses = config.customApiKeyResponses || {};
    const approved = new Set(responses.approved || []);
    approved.add(hash);
    config.customApiKeyResponses = {
        approved: [...approved],
        rejected: (responses.rejected || []).filter((value) => value !== hash),
    };

    const cwd = process.cwd();
    const projectKey = cwd.replace(/\\/g, '/');
    config.projects = config.projects || {};
    for (const root of new Set([projectKey, cwd])) {
        const existing = config.projects[root] || {};
        config.projects[root] = {
            ...existing,
            hasTrustDialogAccepted: true,
            hasCompletedProjectOnboarding: true,
            projectOnboardingSeenCount: Math.max(3, existing.projectOnboardingSeenCount || 0),
        };
    }
    writeJson(configFile, config);
    return { settingsFile, configFile };
}

async function listenShim(target, startPort = 8796) {
    for (let port = startPort; port < startPort + 12; port += 1) {
        const shim = createAnthropicShim({
            port,
            target,
            log: (line) => {
                if (process.env.FREECLAUDE_DEBUG === '1') console.error(`[shim] ${line}`);
            },
        });
        try {
            const url = await shim.listen();
            return { shim, url };
        } catch (error) {
            if (error?.code !== 'EADDRINUSE') throw error;
        }
    }
    throw new Error('No free port for the Anthropic bridge (tried 8796-8807).');
}

/**
 * @param {object} options
 * @param {object} options.choice    selected model row ({id, port})
 * @param {string[]} options.args    CLI arguments for Claude Code
 * @param {string} options.home      private config dir
 * @param {boolean} options.capture  collect stdout/stderr instead of inheriting
 * @param {object[]} options.models  rows for the /model picker
 * @param {(requested:string, fallback:object) => object} [options.resolveModel]
 * @returns {Promise<number|{code:number,stdout:string,stderr:string}>}
 */
export async function runClaudeShell({
    choice,
    args = [],
    home,
    skipPermissions = false,
    capture = false,
    models = [],
    resolveModel,
}) {
    const configDir = path.join(home || path.join(CODE_DIR, '.claude-home'), 'claude');
    seedConfig(configDir, { skipPermissions, models });

    const fallback = { base: `http://127.0.0.1:${choice.port}`, model: choice.id };
    const { shim, url } = await listenShim((requested) =>
        (resolveModel ? resolveModel(requested, choice) : fallback));

    const env = {
        ...process.env,
        ANTHROPIC_BASE_URL: url,
        ANTHROPIC_AUTH_TOKEN: 'freeclaude',
        ANTHROPIC_API_KEY: 'freeclaude',
        // The shell shows this name and sends it upstream; the shim maps it to
        // the lane model, so the UI never lies about which model answers.
        ANTHROPIC_MODEL: choice.id,
        ANTHROPIC_SMALL_FAST_MODEL: choice.id,
        CLAUDE_CONFIG_DIR: configDir,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
        // Keep the reconstructed CLI from writing its own analytics.
        CLAUDE_CODE_ENABLE_TELEMETRY: '0',
        // Read by the injected /controlpanel command to relaunch this wrapper.
        FREECLAUDE_ENGINE: process.env.FREECLAUDE_ENGINE || '',
        FREECLAUDE_MAIN: path.join(CODE_DIR, 'main.mjs'),
    };

    const child = spawn(process.execPath, [CLAUDE_CLI, ...args], {
        cwd: process.cwd(),
        env,
        stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
        windowsHide: false,
    });

    let stdout = '';
    let stderr = '';
    if (capture) {
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => { stderr += chunk; });
    }

    const forward = (signal) => {
        try { child.kill(signal); } catch { /* gone */ }
    };
    process.on('SIGINT', () => forward('SIGINT'));
    process.on('SIGTERM', () => forward('SIGTERM'));

    const code = await new Promise((resolve) => {
        child.on('error', (error) => {
            stderr += `freeclaude-code: could not start the Claude Code shell: ${error.message}\n`;
            resolve(1);
        });
        child.on('exit', (value) => resolve(value ?? 1));
    });

    await shim.close().catch(() => {});
    return capture ? { code, stdout, stderr } : code;
}

export function claudeVersion() {
    try {
        return JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, 'package.json'), 'utf8')).version || '';
    } catch {
        return '';
    }
}
