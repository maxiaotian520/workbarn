import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cliPath, defaultCliLocations } from '@/process/services/workbarn/updates/CliUpdateService';

const exe = (name: string): string => (process.platform === 'win32' ? name + '.exe' : name);

let dir: string;
let home: string;

const install = (folder: string, name: string): string => {
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, exe(name));
  fs.writeFileSync(file, '');
  return file;
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-cli-path-'));
  home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  // Nothing from the machine running the tests may leak into the lookup.
  vi.stubEnv('CLAUDE_CLI_PATH', '');
  vi.stubEnv('WORKBARN_CODEX_CLI', '');
  vi.stubEnv('WORKBARN_PROJECT_ROOT', '');
  vi.stubEnv('PATH', '');
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('LOCALAPPDATA', path.join(home, 'AppData', 'Local'));
  vi.stubEnv('APPDATA', path.join(home, 'AppData', 'Roaming'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('cliPath', () => {
  it('uses the environment override before anything else', () => {
    install(path.join(dir, 'bin'), 'claude');
    vi.stubEnv('PATH', path.join(dir, 'bin'));
    vi.stubEnv('CLAUDE_CLI_PATH', path.join(dir, 'pinned', 'claude-custom'));
    vi.stubEnv('WORKBARN_CODEX_CLI', path.join(dir, 'pinned', 'codex-custom'));
    expect(cliPath('claude')).toBe(path.join(dir, 'pinned', 'claude-custom'));
    expect(cliPath('codex')).toBe(path.join(dir, 'pinned', 'codex-custom'));
  });

  it('finds the executable on PATH before the default install location', () => {
    const onPath = install(path.join(dir, 'tools'), 'codex');
    install(path.dirname(defaultCliLocations('codex', home)[0]), 'codex');
    vi.stubEnv('PATH', [path.join(dir, 'missing'), path.join(dir, 'tools')].join(path.delimiter));
    expect(cliPath('codex')).toBe(onPath);
  });

  it("skips the platform's own runtime folder on PATH", () => {
    const root = path.join(dir, 'platform');
    install(path.join(root, 'runtime'), 'codex');
    const real = install(path.join(dir, 'tools'), 'codex');
    vi.stubEnv('WORKBARN_PROJECT_ROOT', root);
    vi.stubEnv('PATH', [path.join(root, 'runtime'), path.join(dir, 'tools')].join(path.delimiter));
    expect(cliPath('codex')).toBe(real);
  });

  it('falls back to the first default location that exists', () => {
    const defaults = defaultCliLocations('codex', home);
    const installed = install(path.dirname(defaults[1]), 'codex');
    expect(cliPath('codex')).toBe(installed);
    expect(cliPath('claude')).toBe(path.join(home, '.local', 'bin', exe('claude')));
  });

  it('reports the first default location when the CLI is not installed', () => {
    expect(cliPath('claude')).toBe(defaultCliLocations('claude', home)[0]);
    expect(cliPath('codex')).toBe(defaultCliLocations('codex', home)[0]);
    expect(cliPath('codex').startsWith(home)).toBe(true);
  });
});
