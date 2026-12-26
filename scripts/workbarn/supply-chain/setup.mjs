#!/usr/bin/env node
/**
 * Puts the install check in place on this computer (run by Setup-Runtime.ps1 and every night by
 * Clean-Leftovers.ps1, so new tools and new Claude accounts are covered too):
 *   - runtime/guard: commands named npm, npx, bun, … that check first; the app puts this folder first in PATH
 *   - a Claude Code hook in the settings of every Claude account Workbarn uses (never in ~/.claude)
 *   - OfficeCLI: its silent self-update off
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GUARD_MARK, realTool } from './tools.mjs';
import { ROOT, STATE } from './vet.mjs';

const TOOLS = ['npm', 'npx', 'pnpm', 'yarn', 'bun', 'bunx', 'uv', 'uvx', 'pip', 'cargo'];
const guard = path.join(path.dirname(fileURLToPath(import.meta.url)), 'guard.mjs');
const node = path.join(ROOT, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');

function commands() {
  const dir = path.join(ROOT, 'runtime', 'guard');
  fs.mkdirSync(dir, { recursive: true });
  // A command for a tool that is not installed would make other programs believe it is there.
  const present = TOOLS.filter((tool) => {
    try {
      return Boolean(realTool(tool));
    } catch {
      return false;
    }
  });
  for (const tool of TOOLS)
    if (!present.includes(tool))
      for (const name of [tool, `${tool}.cmd`]) fs.rmSync(path.join(dir, name), { force: true });
  for (const tool of present) {
    fs.writeFileSync(
      path.join(dir, `${tool}.cmd`),
      `@"%~dp0..\\node.exe" --no-warnings "%~dp0..\\..\\scripts\\workbarn\\supply-chain\\guard.mjs" ${tool} %*\r\n`
    );
    fs.writeFileSync(
      path.join(dir, tool),
      `#!/bin/sh\nhere=$(cd "$(dirname "$0")/../.." && { pwd -W 2>/dev/null || pwd; })\nexec "$here/runtime/node" --no-warnings "$here/scripts/workbarn/supply-chain/guard.mjs" ${tool} "$@"\n`,
      { mode: 0o755 }
    );
  }
  fs.writeFileSync(
    path.join(dir, GUARD_MARK),
    '{"what":"Workbarn install check; see scripts/workbarn/supply-chain"}\n'
  );
  console.log(`Install check: ${present.length} commands in ${dir}`);
}

/** Settings with the hook in them, or `null` when it is there already. */
export function withHook(settings, command) {
  const before = settings.hooks?.PreToolUse ?? [];
  const mine = (group) => (group.hooks ?? []).some((hook) => String(hook.command).includes('supply-chain/guard.mjs'));
  if (before.some((group) => mine(group) && group.hooks[0].command === command)) return null;
  const entry = { matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command, timeout: 600 }] };
  return { ...settings, hooks: { ...settings.hooks, PreToolUse: [...before.filter((group) => !mine(group)), entry] } };
}

function hooks() {
  const slash = (file) => file.replaceAll('\\', '/');
  const command = `"${slash(node)}" --no-warnings "${slash(guard)}" --hook`;
  const accounts = path.join(ROOT, 'data/platform/accounts');
  const homes = [
    path.join(ROOT, 'data/cli-home/claude'),
    ...(fs.existsSync(accounts)
      ? fs
          .readdirSync(accounts)
          .filter((name) => name.startsWith('claude'))
          .map((name) => path.join(accounts, name))
      : []),
  ];
  for (const home of homes.filter((dir) => fs.existsSync(dir))) {
    const file = path.join(home, 'settings.json');
    const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    const next = withHook(settings, command);
    if (!next) continue;
    fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
    fs.renameSync(`${file}.tmp`, file);
    console.log(`Install check: hook in ${file}`);
  }
}

function officeCli() {
  const file = path.join(os.homedir(), '.officecli', 'config.json');
  if (!fs.existsSync(file) || JSON.parse(fs.readFileSync(file, 'utf8')).autoUpdate !== true) return;
  execFileSync('officecli', ['config', 'autoUpdate', 'false'], { stdio: 'ignore', windowsHide: true });
  console.log('OfficeCLI: silent self-update switched off');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fs.mkdirSync(STATE, { recursive: true });
  commands();
  hooks();
  try {
    officeCli();
  } catch (error) {
    console.log(`OfficeCLI self-update could not be switched off: ${error.message}`);
  }
}
