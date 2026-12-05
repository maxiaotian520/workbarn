import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cliDefaults, tomlValue } from '@/process/services/workbarn/updates/CliUpdateService';

describe('CLI defaults', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-cli-'));
    // The CLIs' own folders come from `home` here, not from the account the test happens to run under.
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    vi.stubEnv('CODEX_HOME', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('reads top-level TOML settings and ignores sections', () => {
    const toml =
      'model = "gpt-6.1-sol"\nmodel_reasoning_effort = \'xhigh\'\n\n[profiles.fast]\nmodel = "other"\nsandbox = "x"\n';
    expect(tomlValue(toml, 'model')).toBe('gpt-6.1-sol');
    expect(tomlValue(toml, 'model_reasoning_effort')).toBe('xhigh');
    expect(tomlValue(toml, 'sandbox')).toBeUndefined();
  });

  it('reads what Claude Code and Codex use on their own', () => {
    fs.mkdirSync(path.join(home, '.claude'));
    fs.mkdirSync(path.join(home, '.codex'));
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ model: 'opus', effortLevel: 'high' })
    );
    fs.writeFileSync(
      path.join(home, '.codex', 'config.toml'),
      'model = "gpt-6.1-sol"\nmodel_reasoning_effort = "xhigh"\n'
    );
    expect(cliDefaults(home)).toEqual({
      claude: { model: 'opus', effort: 'high' },
      codex: { model: 'gpt-6.1-sol', effort: 'xhigh' },
    });
  });

  it('leaves the defaults empty when the settings are missing or broken', () => {
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{ not json');
    expect(cliDefaults(home)).toEqual({
      claude: { model: undefined, effort: undefined },
      codex: { model: undefined, effort: undefined },
    });
  });
});
