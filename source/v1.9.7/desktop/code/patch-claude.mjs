/**
 * Add the freeclaude `/controlpanel` command to the vendored Claude Code shell.
 *
 * The shell is a single bundled ESM file, so the command is spliced into its
 * internal slash-command registry. The patch is idempotent: running it twice
 * does nothing. Re-run it whenever `claude/cli.js` is re-vendored.
 *
 *   node patch-claude.mjs           patch in place
 *   node patch-claude.mjs --check   report status without writing
 *   node patch-claude.mjs --unpatch remove the command again
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CODE_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(CODE_DIR, 'claude', 'cli.js');
const DEF = '__FREECLAUDE_PANEL_DEF';
const OLD = '__FREECLAUDE_PANEL_CMD';
const ANCHOR = 'R97=_1(()=>[';
const mode = process.argv.includes('--unpatch')
    ? 'unpatch'
    : process.argv.includes('--check')
        ? 'check'
        : 'patch';

const COMMAND = [
    `var ${DEF}={type:"local",name:"controlpanel",description:"Open the freeclaude control panel",supportsNonInteractive:!1,load:()=>Promise.resolve({call:async()=>{`,
    'try{',
    'const{spawn}=await import("node:child_process"),main=process.env.FREECLAUDE_MAIN;',
    'if(!main)return{type:"text",value:"The freeclaude control panel is not available in this build."};',
    'spawn(process.env.ComSpec||"cmd.exe",["/c","start","freeclaude control panel",process.execPath,main,"--controlpanel"],{detached:!0,stdio:"ignore",windowsHide:!1,env:process.env}).unref();',
    'return{type:"text",value:"Opened the freeclaude control panel in a new window."}',
    '}catch(e){return{type:"text",value:"Could not open the control panel: "+(e&&e.message||e)}}',
    '}})};',
].join('');

if (!fs.existsSync(CLI)) {
    console.error(`patch-claude: ${CLI} is missing.`);
    process.exit(1);
}

let source = fs.readFileSync(CLI, 'utf8');
// Clean up the first draft, which used a different variable name.
if (!source.includes(`var ${OLD}=`) && source.includes(`${OLD},`)) {
    source = source.replace(`${OLD},`, '');
    fs.writeFileSync(CLI, source);
    console.log('patch-claude: removed a leftover command reference.');
}
const present = source.includes(`var ${DEF}=`);

if (mode === 'check') {
    console.log(`patch-claude: ${present ? 'patched' : 'not patched'}.`);
    process.exit(present ? 0 : 1);
}

if (mode === 'unpatch') {
    if (!present) {
        console.log('patch-claude: not patched; nothing to remove.');
        process.exit(0);
    }
    // Drop the declaration and the leading registry entry in one pass.
    const restored = source.replace(COMMAND, '').replace(`${DEF},`, '');
    fs.writeFileSync(CLI, restored);
    console.log('patch-claude: removed /controlpanel.');
    process.exit(0);
}

if (present) {
    console.log('patch-claude: already patched.');
    process.exit(0);
}

const parts = source.split(ANCHOR);
if (parts.length !== 2) {
    console.error(`patch-claude: expected one command registry anchor, found ${parts.length - 1}.`);
    process.exit(1);
}

// The anchor follows `Oc2=[...].filter(Boolean),` so the trailing comma has to
// become a semicolon before the new `var` declaration.
const head = parts[0].replace(/,\s*$/, '');
const patched = `${head};${COMMAND}${ANCHOR}${DEF},${parts[1]}`;
fs.writeFileSync(CLI, patched);
console.log('patch-claude: added /controlpanel.');
