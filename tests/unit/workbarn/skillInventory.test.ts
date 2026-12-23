import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error A plain script without type declarations.
import * as script from '../../../scripts/workbarn/skill-inventory.mjs';

type Row = { name: string; owner: string; uses: number; copies: unknown[]; copiesDiffer: boolean; models: string[] };
let base: string;
const skill = (folder: string, body = 'text', name = path.basename(folder)): void => {
  fs.mkdirSync(path.join(base, folder), { recursive: true });
  fs.writeFileSync(
    path.join(base, folder, 'SKILL.md'),
    `---\nname: ${name}\ndescription: >\n  Two\n  lines.\n---\n${body}\n`
  );
};
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-skill-inventory-'));
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe('skill inventory', () => {
  it('joins copies of one skill, marks differing ones, and leaves out trash and synced skills of others', () => {
    skill('a/debug', 'use gpt-6.1-sol and Opus 5.5');
    skill('b/debug', 'another text');
    skill('a/.trash/old');
    skill('a/synced/account/pdf');
    const rows = script.inventory(
      [
        ['own', path.join(base, 'a')],
        ['own', path.join(base, 'b')],
        ['own', path.join(base, 'missing')],
      ],
      { debug: 3 }
    ) as Row[];
    expect(rows.map((row) => [row.name, row.owner])).toEqual([
      ['debug', 'own'],
      ['pdf', 'vendor'],
    ]);
    expect(rows[0]).toMatchObject({ uses: 3, copiesDiffer: true, models: ['gpt-6.1-sol', 'Opus 5.5'] });
    expect(rows[0].copies).toHaveLength(2);
  });

  it.runIf(process.platform === 'win32')('names the paths that no longer exist, not placeholders', () => {
    const gone = path.join(base, 'gone', 'tool.exe');
    const text = `Run \`${gone}\` or '${gone}' --x, in ${base}\\<project>\\x, ${base}, C:\\Program Files\\x, https://a.b/c.`;
    expect(script.missingPaths(text)).toEqual([gone]);
  });

  it('reads folded and quoted front matter', () => {
    expect(script.frontMatter('---\nname: x\ndescription: >\n  Two\n  lines.\n---\n')).toEqual({
      name: 'x',
      description: 'Two lines.',
    });
    expect(script.frontMatter('---\nname: "y"\ndescription: One: line\n---\n').description).toBe('One: line');
  });

  it('counts skill calls that span the pieces a large session file is read in', () => {
    const sessions = path.join(base, 'data', 'cli-home', 'claude', 'projects');
    fs.mkdirSync(sessions, { recursive: true });
    const call = '{"name":"Skill","input":{"skill":"anthropic-skills:pdf"}}';
    fs.writeFileSync(path.join(sessions, 's.jsonl'), Array.from({ length: 50 }, () => call).join('\n'));
    expect(script.countUsage(base, 60)).toMatchObject({ counts: { pdf: 50 }, files: 1, complete: true });
    expect([...script.chunks(path.join(sessions, 's.jsonl'), 70)].join('')).toBe(
      Array.from({ length: 50 }, () => call).join('\n')
    );
  });
});
