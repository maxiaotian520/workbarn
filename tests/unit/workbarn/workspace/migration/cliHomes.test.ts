import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyCliHomes,
  cliHomeDir,
  disableSlowClaudePlugins,
  workbarnClaudeFolders,
  transcriptRoots,
  userClaudeConfigFile,
  userCliEnvironment,
  withCodexDefaults,
} from '@/process/services/workbarn/workspace/cliHomes';

function fixture(): { root: string; home: string } {
  const dir = path.join(process.cwd(), 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const root = fs.mkdtempSync(path.join(dir, 'cli-homes-unit-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.claude', 'skills', 'demo'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# global rules');
  fs.writeFileSync(
    path.join(home, '.claude', 'settings.json'),
    JSON.stringify({ model: 'opus', disableRemoteControl: false })
  );
  fs.writeFileSync(path.join(home, '.claude', 'skills', 'demo', 'SKILL.md'), 'skill');
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"secret":"user-login"}');
  fs.mkdirSync(path.join(home, '.claude', 'projects', 'p'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'projects', 'p', 'session.jsonl'), '{}');
  fs.writeFileSync(path.join(home, '.claude.json'), '{"mcpServers":{"alpaca":{"env":{"KEY":"secret"}}}}');
  fs.writeFileSync(path.join(home, '.codex', 'AGENTS.md'), '# codex rules');
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "gpt"');
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"token":"user-login"}');
  return { root, home };
}

describe('Workbarn own CLI folders', () => {
  it('copies settings but never logins, history or keys, and keeps the user folders until signed in', () => {
    const { root, home } = fixture();
    const env: NodeJS.ProcessEnv = {};
    const states = applyCliHomes(root, env, home);

    expect(states.map((row) => row.state)).toEqual(['not-logged-in', 'not-logged-in']);
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(env.CODEX_HOME).toBeUndefined();
    const claude = cliHomeDir(root, 'claude');
    const codex = cliHomeDir(root, 'codex');
    expect(fs.readFileSync(path.join(claude, 'CLAUDE.md'), 'utf8')).toBe('# global rules');
    expect(fs.existsSync(path.join(claude, 'skills', 'demo', 'SKILL.md'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'))).toEqual({
      model: 'opus',
      disableRemoteControl: true,
    });
    expect(fs.readFileSync(path.join(codex, 'AGENTS.md'), 'utf8')).toBe('# codex rules');
    expect(fs.existsSync(path.join(codex, 'config.toml'))).toBe(true);
    // Logins, history and the config file with the user's MCP keys are not copied.
    expect(fs.existsSync(path.join(claude, '.credentials.json'))).toBe(false);
    expect(fs.existsSync(path.join(claude, 'projects'))).toBe(false);
    expect(fs.existsSync(path.join(claude, '.claude.json'))).toBe(false);
    expect(fs.existsSync(path.join(codex, 'auth.json'))).toBe(false);
  });

  it('switches each CLI once the user has signed in there, and keeps the user folders for the hub and updates', () => {
    const { root, home } = fixture();
    fs.mkdirSync(cliHomeDir(root, 'claude'), { recursive: true });
    fs.writeFileSync(path.join(cliHomeDir(root, 'claude'), '.credentials.json'), '{}');
    const env: NodeJS.ProcessEnv = {};
    // Without the list of Workbarn's conversations the records cannot be moved, so it waits.
    expect(applyCliHomes(root, { ...env }, home)[0].state).toBe('not-logged-in');
    const states = applyCliHomes(root, env, home, { claude: ['session'], codex: [] });

    expect(states.map((row) => row.state)).toEqual(['active', 'not-logged-in']);
    // Workbarn's own session moved over; the user's other history did not.
    expect(fs.existsSync(path.join(cliHomeDir(root, 'claude'), 'projects', 'p', 'session.jsonl'))).toBe(true);
    expect(env.CLAUDE_CONFIG_DIR).toBe(cliHomeDir(root, 'claude'));
    expect(env.CODEX_HOME).toBeUndefined();
    expect(userClaudeConfigFile(env, home)).toBe(path.join(home, '.claude.json'));
    expect(transcriptRoots(env, home).map((row) => row.root)).toEqual([
      path.join(home, '.claude', 'projects'),
      path.join(cliHomeDir(root, 'claude'), 'projects'),
      path.join(home, '.codex', 'sessions'),
    ]);
    // A user setting the variable themselves wins.
    const own: NodeJS.ProcessEnv = { CODEX_HOME: path.join(root, 'mine') };
    expect(applyCliHomes(root, own, home)[1]).toMatchObject({ state: 'external', dir: path.join(root, 'mine') });
    expect(own.CODEX_HOME).toBe(path.join(root, 'mine'));
  });

  it('runs CLI updates with the user own folders', () => {
    const { root, home } = fixture();
    fs.mkdirSync(cliHomeDir(root, 'claude'), { recursive: true });
    fs.writeFileSync(path.join(cliHomeDir(root, 'claude'), '.credentials.json'), '{}');
    const env: NodeJS.ProcessEnv = { PATH: 'x' };
    applyCliHomes(root, env, home, { claude: [], codex: [] });
    const update = userCliEnvironment({ ...env, WORKBARN_USER_CLAUDE_CONFIG_DIR: path.join(root, 'custom') });
    expect(update.CLAUDE_CONFIG_DIR).toBe(path.join(root, 'custom'));
    expect(update.PATH).toBe('x');
  });

  it('copies only the records of Workbarn conversations and the CLI memory notes, once', () => {
    const { root, home } = fixture();
    fs.writeFileSync(path.join(home, '.claude', 'projects', 'p', 'terminal.jsonl'), '{}');
    fs.mkdirSync(path.join(home, '.claude', 'projects', 'p', 'session'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'projects', 'p', 'session', 'agent.jsonl'), '{}');
    fs.mkdirSync(path.join(home, '.claude', 'projects', 'p', 'memory'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'projects', 'p', 'memory', 'MEMORY.md'), 'note');
    const thread = '01a1c8b2-7951-77a2-b462-70fa0aa1e660';
    fs.mkdirSync(path.join(home, '.codex', 'sessions', '2026', '11', '10'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'sessions', '2026', '11', '10', `rollout-x-${thread}.jsonl`), '{}');
    fs.writeFileSync(
      path.join(home, '.codex', 'sessions', '2026', '11', '10', 'rollout-x-01a1c8b2-0000-0000-0000-000000000000.jsonl'),
      '{}'
    );
    fs.mkdirSync(path.join(home, '.codex', 'memories'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'memories', 'MEMORY.md'), 'codex note');
    for (const engine of ['claude', 'codex'] as const) {
      fs.mkdirSync(cliHomeDir(root, engine), { recursive: true });
      fs.writeFileSync(
        path.join(cliHomeDir(root, engine), engine === 'claude' ? '.credentials.json' : 'auth.json'),
        '{}'
      );
    }
    const env: NodeJS.ProcessEnv = {};
    applyCliHomes(root, env, home, { claude: ['session'], codex: [thread] });
    const claude = path.join(cliHomeDir(root, 'claude'), 'projects', 'p');
    expect(fs.readdirSync(claude).toSorted()).toEqual(['memory', 'session', 'session.jsonl']);
    expect(fs.existsSync(path.join(claude, 'session', 'agent.jsonl'))).toBe(true);
    const codexDay = path.join(cliHomeDir(root, 'codex'), 'sessions', '2026', '11', '10');
    expect(fs.readdirSync(codexDay)).toEqual([`rollout-x-${thread}.jsonl`]);
    expect(fs.readFileSync(path.join(cliHomeDir(root, 'codex'), 'memories', 'MEMORY.md'), 'utf8')).toBe('codex note');
    expect(env.CODEX_HOME).toBe(cliHomeDir(root, 'codex'));
    // Later starts do not copy again (the user's folder may have changed meanwhile).
    fs.writeFileSync(path.join(home, '.claude', 'projects', 'p', 'late.jsonl'), '{}');
    applyCliHomes(root, {}, home, { claude: ['late'], codex: [] });
    expect(fs.existsSync(path.join(claude, 'late.jsonl'))).toBe(false);
  });
});

describe('slow Claude Code plugins', () => {
  it('turns desktop-commander off in every Workbarn Claude folder, keeping the other settings', () => {
    const { root } = fixture();
    try {
      const own = cliHomeDir(root, 'claude');
      const account = path.join(root, 'data', 'platform', 'accounts', 'claude-abc');
      const codexAccount = path.join(root, 'data', 'platform', 'accounts', 'codex-abc');
      for (const dir of [own, account, codexAccount]) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(own, 'settings.json'),
        JSON.stringify({ disableRemoteControl: true, enabledPlugins: { 'design@synced': true } })
      );
      const folders = workbarnClaudeFolders(root);
      expect(folders).toEqual([own, account]);
      for (const dir of folders) expect(disableSlowClaudePlugins(dir)).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(own, 'settings.json'), 'utf8'))).toEqual({
        disableRemoteControl: true,
        enabledPlugins: { 'design@synced': true, 'desktop-commander@synced': false },
      });
      expect(JSON.parse(fs.readFileSync(path.join(account, 'settings.json'), 'utf8'))).toEqual({
        enabledPlugins: { 'desktop-commander@synced': false },
      });
      // Already off: the file is left alone.
      expect(disableSlowClaudePlugins(account)).toBe(false);
      expect(fs.existsSync(path.join(codexAccount, 'settings.json'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('withCodexDefaults', () => {
  it('sets the default model and effort at the top level only and keeps everything else', () => {
    const own =
      'notify = ["x"]\nmodel = "gpt-6.1-sol"\nmodel_reasoning_effort = "medium"\nproject_doc_max_bytes = 65536\n\n[profiles.fast]\nmodel = "other"\n';
    const next = withCodexDefaults(own);
    expect(next).toBe(
      'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\nnotify = ["x"]\nproject_doc_max_bytes = 65536\n\n[profiles.fast]\nmodel = "other"\n'
    );
    expect(withCodexDefaults(next)).toBe(next);
    expect(withCodexDefaults('')).toBe('model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\n');
  });
});
