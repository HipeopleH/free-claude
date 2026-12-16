/**
 * Make `freeclaude-code` work as a plain command.
 *
 * The release is a portable zip, so Windows has no idea where it lives. After
 * the first run we drop a tiny launcher into %LOCALAPPDATA%\Microsoft\WindowsApps,
 * which is already on the user PATH, so a new terminal can run
 * `freeclaude-code` with no installer and no PATH edit. If that folder is not
 * available we append the app folder to the user PATH as a fallback.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CODE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.dirname(CODE_DIR);
const KEY = 'HKCU\\Environment';

function windowsAppsBin() {
    const local = process.env.LOCALAPPDATA || '';
    return local ? path.join(local, 'Microsoft', 'WindowsApps') : '';
}

function onPath(dir, value) {
    const target = path.resolve(dir).replace(/[\\/]+$/, '').toLowerCase();
    return String(value || '')
        .split(';')
        .some((entry) => entry.trim().replace(/^"|"$/g, '').replace(/[\\/]+$/, '').toLowerCase() === target);
}

function launcherShim(target) {
    // The shim points at the folder that is running right now, so moving the
    // app and launching it once more updates the command in place.
    return `@echo off\r\n"${target}" %*\r\n`;
}

function writeShim(dir, shimPath) {
    const body = launcherShim(path.join(dir, 'freeclaude-code.cmd'));
    let current = '';
    try {
        current = fs.readFileSync(shimPath, 'utf8');
    } catch {
        /* missing is normal */
    }
    if (current === body) return false;
    fs.mkdirSync(path.dirname(shimPath), { recursive: true });
    fs.writeFileSync(shimPath, body, 'utf8');
    return true;
}

function queryUserPath() {
    const result = spawnSync('reg', ['query', KEY, '/v', 'Path'], {
        encoding: 'utf8',
        windowsHide: true,
    });
    if (result.status !== 0 || !result.stdout) return { type: 'REG_EXPAND_SZ', value: '' };
    const line = String(result.stdout)
        .split(/\r?\n/)
        .find((row) => /^\s*Path\s+REG_/i.test(row));
    const match = line && line.match(/^\s*Path\s+(REG_(?:EXPAND_)?SZ)\s+(.*)$/i);
    if (!match) return { type: 'REG_EXPAND_SZ', value: '' };
    return { type: match[1].toUpperCase(), value: match[2].trim() };
}

function broadcast() {
    // Explorer caches its environment block. Tell it the environment changed
    // so terminals opened after this run pick up the new PATH without a logout.
    const script = [
        'Add-Type -Namespace Freeclaude -Name Env -MemberDefinition \'[DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);\'',
        '$r = [UIntPtr]::Zero',
        '[Freeclaude.Env]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, "Environment", 2, 4000, [ref]$r) | Out-Null',
    ].join('\n');
    spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        timeout: 15000,
    });
}

/**
 * Register the command for this user. Returns { changed, kind, where }.
 * Runs only from a real, unpacked release (node\node.exe beside code\).
 */
export function installCommand({ force = false } = {}) {
    if (process.platform !== 'win32') return { changed: false, kind: 'skipped', where: '' };
    if (process.env.FREECLAUDE_NO_PATH === '1' && !force) {
        return { changed: false, kind: 'skipped', where: '' };
    }
    const launcher = path.join(PACKAGE_ROOT, 'freeclaude-code.cmd');
    const bundledNode = path.join(PACKAGE_ROOT, 'node', 'node.exe');
    if (!fs.existsSync(launcher) || !fs.existsSync(bundledNode)) {
        // A development checkout has no bundled runtime; do not advertise a
        // command that points at a source tree.
        return { changed: false, kind: 'skipped', where: '' };
    }

    const bin = windowsAppsBin();
    if (bin && onPath(bin, process.env.PATH)) {
        try {
            const shim = path.join(bin, 'freeclaude-code.cmd');
            return { changed: writeShim(PACKAGE_ROOT, shim), kind: 'shim', where: shim };
        } catch {
            /* fall through to the PATH entry */
        }
    }

    const user = queryUserPath();
    if (onPath(PACKAGE_ROOT, user.value)) {
        return { changed: false, kind: 'path', where: PACKAGE_ROOT };
    }
    const next = user.value ? `${user.value.replace(/;+$/, '')};${PACKAGE_ROOT}` : PACKAGE_ROOT;
    const added = spawnSync(
        'reg',
        ['add', KEY, '/v', 'Path', '/t', user.type, '/d', next, '/f'],
        { windowsHide: true, encoding: 'utf8' }
    );
    if (added.status !== 0) {
        return { changed: false, kind: 'failed', where: PACKAGE_ROOT };
    }
    broadcast();
    return { changed: true, kind: 'path', where: PACKAGE_ROOT };
}

export { PACKAGE_ROOT };
