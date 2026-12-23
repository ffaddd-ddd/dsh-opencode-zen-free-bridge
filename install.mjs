#!/usr/bin/env node
/**
 * Install the local bridge patch into an existing DSH profile where
 * @jiesou/dsh-opencode-zen-free-provider is already installed.
 *
 * Usage:
 *   node install.mjs [--dry-run] [--profile <name>]
 * Profile defaults to $DSH_PROFILE or "desktop".
 * DSH_HOME defaults to $DSH_HOME or "~/.dsh".
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let dryRun = false;
let profileArg;
for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--dry-run') {
        dryRun = true;
    }
    else if (arg === '--profile') {
        profileArg = args[++i];
    }
    else if (!arg.startsWith('-') && profileArg === undefined) {
        profileArg = arg;
    }
    else {
        console.error(`Unknown argument: ${arg}`);
        process.exit(2);
    }
}
const profile = profileArg ?? process.env.DSH_PROFILE ?? 'desktop';
const dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
const pluginDir = path.join(dshHome, 'profiles', profile, 'node_modules', '@jiesou', 'dsh-opencode-zen-free-provider');
const libDir = path.join(pluginDir, 'lib');
if (!fs.existsSync(libDir)) {
    console.error(`Original plugin not found at:\n  ${pluginDir}\nInstall @jiesou/dsh-opencode-zen-free-provider first, then re-run this script.`);
    process.exit(1);
}
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const indexPath = path.join(libDir, 'index.js');
const files = [
    ['lib/index.js', path.join(libDir, 'index.js')],
    ['lib/bridge.js', path.join(libDir, 'bridge.js')],
];
if (dryRun) {
    console.log(`[dry-run] profile: ${profile}`);
    console.log(`[dry-run] target:  ${libDir}`);
    if (fs.existsSync(indexPath))
        console.log(`[dry-run] would back up index.js to index.js.bak-${stamp}`);
    for (const [src, dst] of files)
        console.log(`[dry-run] would copy ${src} -> ${dst}`);
    process.exit(0);
}
if (fs.existsSync(indexPath)) {
    const backup = path.join(libDir, `index.js.bak-${stamp}`);
    fs.copyFileSync(indexPath, backup);
    console.log(`Backed up original index.js -> ${backup}`);
}
for (const [src, dst] of files) {
    const source = path.join(here, src);
    // Unlink first: the installed file may be a pnpm hardlink; replacing the
    // directory entry keeps the pnpm store copy untouched.
    fs.rmSync(dst, { force: true });
    fs.copyFileSync(source, dst);
    console.log(`Installed ${src} -> ${dst}`);
}
console.log('\nDone. Restart DSH completely so the host reloads the plugin module.');
console.log('Ensure the official opencode CLI is available: set OPENCODE_ZEN_BRIDGE_BIN,');
console.log(`place it at ${path.join(dshHome, 'tools', 'opencode-cli', process.platform === 'win32' ? 'opencode.exe' : 'opencode')}, or put it on PATH.`);
