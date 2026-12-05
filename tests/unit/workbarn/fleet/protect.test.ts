import {
  matchesProtectPattern,
  sanitizePatterns,
  textMentionsProtected,
} from '@process/services/workbarn/fleet/protect';
import { classify, DEFAULT_PROTECTED, isKnownKind } from '@process/services/workbarn/fleet/tiers';
import fixture from './protectExamples.json';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The original lives with the Rust agent. Point WORKBARN_FLEET_PROTOCOL_DIR at its `protocol` folder to
// also check that the host copy is identical (both sides must judge every example the same way).
const PROTOCOL_DIR = process.env.WORKBARN_FLEET_PROTOCOL_DIR || '';
const agentFile = (name: string): string => (PROTOCOL_DIR ? path.join(PROTOCOL_DIR, name) : '');

describe('operator protection matcher (rules.md §15.3)', () => {
  it('judges every shared example exactly like the agent must', () => {
    const failures: string[] = [];
    for (const ex of fixture.examples) {
      const got = matchesProtectPattern(ex.pattern, ex.path);
      if (got !== ex.protected) failures.push(`${ex.pattern} vs ${ex.path}: want ${ex.protected}, got ${got}`);
    }
    expect(failures).toEqual([]);
  });

  it.runIf(fs.existsSync(agentFile('protect-examples.json')))(
    'host fixture is a verbatim copy of the agent fixture',
    () => {
      const original = JSON.parse(fs.readFileSync(agentFile('protect-examples.json'), 'utf8')) as unknown;
      expect(fixture).toEqual(original);
    }
  );

  it("'\\**\\' needs at least one folder between its neighbours (agent behaviour)", () => {
    const pat = '**\\User Data\\**\\Login Data*';
    expect(matchesProtectPattern(pat, 'C:\\U\\w\\Chrome\\User Data\\Login Data')).toBe(false);
    expect(matchesProtectPattern(pat, 'C:\\U\\w\\Chrome\\User Data\\Default\\Login Data')).toBe(true);
    expect(matchesProtectPattern(pat, 'C:\\U\\w\\Chrome\\User Data\\a\\b\\Login Data')).toBe(true);
  });

  it('handles long-path prefixes, trailing separators and empty patterns', () => {
    expect(matchesProtectPattern('C:\\Users\\*\\OneDrive*', '\\\\?\\C:\\Users\\w\\OneDrive\\a.txt')).toBe(true);
    expect(matchesProtectPattern('C:\\Users\\*\\Desktop\\', 'C:\\Users\\w\\Desktop\\a.txt')).toBe(true);
    expect(matchesProtectPattern('   ', 'C:\\Users\\w\\a.txt')).toBe(false);
    // Regex metacharacters in a pattern are literal.
    expect(matchesProtectPattern('C:\\Users\\*\\a+b (1)', 'C:\\Users\\w\\a+b (1)\\x')).toBe(true);
    expect(matchesProtectPattern('C:\\Users\\*\\a+b (1)', 'C:\\Users\\w\\aab 1\\x')).toBe(false);
  });

  it('default list covers OneDrive, Outlook data and browser secrets', () => {
    const hit = (p: string) => DEFAULT_PROTECTED.some((pat) => matchesProtectPattern(pat, p));
    expect(hit('C:\\Users\\w\\OneDrive - Acme Corp\\x.docx')).toBe(true);
    expect(hit('D:\\mail\\archive.pst')).toBe(true);
    expect(hit('C:\\Users\\w\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data')).toBe(true);
    expect(hit('C:\\Users\\w\\.ssh\\id_rsa')).toBe(true);
    expect(hit('C:\\Users\\w\\AppData\\Local\\Temp\\x.tmp')).toBe(false);
    expect(hit('C:\\Users\\w\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cache\\Cache_Data\\f_1')).toBe(false);
  });

  it('cmd_run text check finds protected locations inside commands', () => {
    const pats = ['C:\\Users\\*\\OneDrive*', '*.pst', 'key4.db', '**\\.ssh'];
    expect(textMentionsProtected('Remove-Item "C:\\Users\\w\\OneDrive\\a.docx"', pats)).toBe('C:\\Users\\*\\OneDrive*');
    expect(textMentionsProtected('del c:/users/w/onedrive/a.docx', pats)).toBe('C:\\Users\\*\\OneDrive*');
    expect(textMentionsProtected("Remove-Item 'D:\\mail\\archive.PST'", pats)).toBe('*.pst');
    expect(textMentionsProtected('copy key4.db x', pats)).toBe('key4.db');
    // Name patterns must start at a separator, quote, space or the start.
    expect(textMentionsProtected('copy mykey4.db x', pats)).toBeUndefined();
    expect(textMentionsProtected('type C:\\Users\\w\\.ssh\\config', pats)).toBe('**\\.ssh');
    expect(textMentionsProtected('ipconfig /flushdns', pats)).toBeUndefined();
  });

  it('cleans operator-entered lists', () => {
    expect(sanitizePatterns(['  *.pst ', '', '*.PST', 'C:\\x', 42, 'a\u0001b'])).toEqual(['*.pst', 'C:\\x']);
    expect(sanitizePatterns('nope')).toEqual([]);
  });
});

describe('v0.4 classification beyond the shared fixture', () => {
  const prot = ['C:\\Users\\*\\OneDrive*', '*.pst'];

  it('fs_* params carrying protectedPaths make protected targets tier 3', () => {
    expect(classify('fs_create', { path: 'C:\\Users\\w\\OneDrive\\n.txt', protectedPaths: prot })).toEqual({
      tier: 3,
      rule: 'operator-protected',
    });
    expect(
      classify('fs_move', { path: 'C:\\Users\\w\\a.txt', to: 'C:\\Users\\w\\OneDrive\\a.txt', protectedPaths: prot })
        .tier
    ).toBe(3);
    expect(classify('fs_write', { path: 'C:\\Users\\w\\notes.txt', protectedPaths: prot }).tier).toBe(1);
  });

  it('cmd_run mentioning a protected location is tier 3 operator-protected', () => {
    const params = { command: 'Remove-Item "C:\\Users\\w\\Documents\\mail.pst"', undoCommand: '' };
    expect(classify('cmd_run', params, { protectedPaths: prot })).toEqual({ tier: 3, rule: 'operator-protected' });
    // The backup and undo commands are checked too.
    expect(
      classify(
        'cmd_run',
        { command: 'ipconfig /flushdns', undoCommand: 'copy x C:\\Users\\w\\OneDrive\\y' },
        { protectedPaths: prot }
      ).rule
    ).toBe('operator-protected');
    // Without a list the same command is judged by the normal rules.
    expect(classify('cmd_run', params).tier).toBe(2);
    // Forbidden rules still win (same tier, more specific reason).
    expect(classify('cmd_run', { command: 'vssadmin delete shadows /all' }, { protectedPaths: prot }).rule).toBe(
      'delete-restore-points'
    );
  });

  it('disk_cleanup edge cases', () => {
    const many = Array.from({ length: 201 }, (_, i) => `C:\\Users\\w\\Downloads\\${i}.bin`);
    expect(classify('disk_cleanup', { categories: [], files: many, protectedPaths: [] }).rule).toBe(
      'cleanup-too-many-files'
    );
    expect(classify('disk_cleanup', { files: ['C:\\Users\\w\\..\\..\\Windows\\x.dll'] }).tier).toBe(3);
    expect(classify('disk_cleanup', { files: ['C:\\Users\\x.txt'] }).tier).toBe(3);
    expect(classify('disk_cleanup', { categories: 'user_temp' } as never).tier).toBe(3);
    expect(classify('disk_cleanup', { categories: ['toString'] }).tier).toBe(3);
    expect(classify('disk_cleanup', { categories: ['crash_dumps'], minTier: 2 }).tier).toBe(2);
    expect(classify('disk_scan', {}).tier).toBe(0);
  });

  it('knows exactly the kinds of tiers.json', () => {
    expect(isKnownKind('disk_scan')).toBe(true);
    expect(isKnownKind('disk_cleanup')).toBe(true);
    expect(isKnownKind('format_disk')).toBe(false);
    expect(isKnownKind('toString')).toBe(false);
  });
});
