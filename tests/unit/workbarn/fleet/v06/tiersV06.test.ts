import { classify, isKnownKind, PROTECTED_KINDS, requiredCapability } from '@process/services/workbarn/fleet/tiers';
import { injectProtectedPaths } from '@process/services/workbarn/fleet/service';
import hostRules from '@process/services/workbarn/fleet/tierRules.json';
import { describe, expect, it } from 'vitest';

describe('fleet v0.6 tier rules (messages.md §9)', () => {
  it('knows every v0.6 kind with the tiers.json base tier', () => {
    const v06 = {
      desk_start: 1,
      desk_stop: 0,
      desk_screen: 0,
      desk_input: 0,
      user_run: 1,
      job_start: 2,
      job_status: 0,
      job_cancel: 0,
      file_pull: 0,
      file_push: 0,
      browser_do: 0,
      maint_window: 1,
    };
    for (const [kind, tier] of Object.entries(v06)) {
      expect(isKnownKind(kind), kind).toBe(true);
      expect((hostRules.kinds as Record<string, number>)[kind], kind).toBe(tier);
    }
  });

  it('user_run: forbidden 3, protected text 3, elevated 2, otherwise 1 user-command', () => {
    expect(classify('user_run', { command: 'git pull' })).toEqual({ tier: 1, rule: 'user-command' });
    expect(classify('user_run', { command: 'Restart-Computer' })).toEqual({ tier: 2, rule: 'power' });
    expect(classify('user_run', { command: 'vssadmin delete shadows /all' }).tier).toBe(3);
    expect(
      classify('user_run', { command: 'Remove-Item C:\\Users\\w\\mail.pst' }, { protectedPaths: ['*.pst'] })
    ).toEqual({ tier: 3, rule: 'operator-protected' });
    // A recoverable command is still "as the employee" (tier 1), never lower.
    expect(classify('user_run', { command: 'ipconfig /flushdns' })).toEqual({ tier: 1, rule: 'user-command' });
  });

  it('job_start: like cmd_run, or like user_run with asUser', () => {
    expect(classify('job_start', { command: 'npm run build' })).toEqual(
      classify('cmd_run', { command: 'npm run build' })
    );
    expect(classify('job_start', { command: 'npm run build', asUser: true })).toEqual({
      tier: 1,
      rule: 'user-command',
    });
    expect(classify('job_start', { command: 'winget install X', asUser: true }).tier).toBe(2);
    expect(classify('job_start', { command: 'x', undoCommand: 'bcdedit /set y' }).tier).toBe(3);
  });

  it('file_push: protected prefix / list 3, startup 1, overwrite 1, new file 0', () => {
    const push = (path: string, extra: Record<string, unknown> = {}) =>
      classify('file_push', { path, sha256: 'ab', size: 1, transferId: 't', ...extra } as never);
    expect(push('C:\\Users\\w\\a.txt')).toEqual({ tier: 0, rule: 'file_push' });
    expect(push('C:\\Users\\w\\a.txt', { overwrite: true })).toEqual({ tier: 1, rule: 'overwrite' });
    expect(push('C:\\Program Files\\x.exe')).toEqual({ tier: 3, rule: 'protected-path' });
    expect(push('C:\\Users\\w\\b.pst', { protectedPaths: ['*.pst'] })).toEqual({
      tier: 3,
      rule: 'operator-protected',
    });
    expect(push('C:\\Users\\w\\a.txt', { minTier: 2 }).tier).toBe(2);
  });

  it('file_pull: protection list / agent data 3, sensitive 1, otherwise 0', () => {
    expect(classify('file_pull', { path: 'C:\\Windows\\Logs\\CBS\\CBS.log' })).toEqual({ tier: 0, rule: 'file_pull' });
    expect(classify('file_pull', { path: 'C:\\ProgramData\\Workbarn Fleet Agent\\ledger.json' }).tier).toBe(3);
    expect(classify('file_pull', { path: 'C:\\Users\\w\\a.pst', protectedPaths: ['*.pst'] }).tier).toBe(3);
    expect(classify('file_pull', { path: 'C:\\Users\\w\\a.pdf', sensitive: true })).toEqual({
      tier: 1,
      rule: 'sensitive-read',
    });
  });

  it('session kinds keep their table tier; minTier raises them', () => {
    expect(classify('desk_input', { actions: [] }).tier).toBe(0);
    expect(classify('desk_screen', { minTier: 1 })).toEqual({ tier: 1, rule: 'min-tier' });
    expect(classify('maint_window', { minutes: 30 }).tier).toBe(1);
  });

  it('protectedPaths are injected for the new command and file kinds', () => {
    for (const kind of ['user_run', 'job_start', 'file_pull', 'file_push'] as const) {
      expect(PROTECTED_KINDS.has(kind)).toBe(true);
      expect(injectProtectedPaths(kind, { protectedPaths: ['x'] }, ['*.pst'])).toEqual({ protectedPaths: ['*.pst'] });
    }
    expect(injectProtectedPaths('desk_input', { actions: [] }, ['*.pst'])).toEqual({ actions: [] });
  });

  it('maps v0.6 kinds to the capability the agent must report', () => {
    expect(requiredCapability('desk_screen')).toBe('desk');
    expect(requiredCapability('user_run')).toBe('user_run');
    expect(requiredCapability('job_cancel')).toBe('jobs');
    expect(requiredCapability('file_push')).toBe('files');
    expect(requiredCapability('browser_do')).toBe('browser_do');
    expect(requiredCapability('maint_window')).toBeUndefined();
    expect(requiredCapability('cmd_run')).toBeUndefined();
  });
});
