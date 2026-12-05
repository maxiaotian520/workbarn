import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  frontMatter,
  LibraryCatalogService,
  libraryProjects,
  type LibraryPaths,
} from '@/process/services/workbarn/library/LibraryCatalog';

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const skill = (name: string, description = 'does ' + name): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

/** A fake home, platform and project with one example of every kind of source. */
function fixture(): LibraryPaths & { project: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-library-'));
  folders.push(base);
  const home = path.join(base, 'home');
  const root = path.join(base, 'platform');
  const knowledge = path.join(root, 'data', 'knowledge');
  const desktop = path.join(root, 'data', 'desktop');
  const project = path.join(base, 'Shop');
  const temp = path.join(root, 'data', 'desktop', 'conversations', 'claude-temp-1234');
  fs.mkdirSync(temp, { recursive: true });
  write(
    path.join(knowledge, 'registry.json'),
    JSON.stringify({
      projects: [
        { id: 'platform', name: 'Workbarn', workspace: root },
        { id: 'p1', name: 'Shop', workspace: project },
        { id: 'p2', name: 'claude-temp-1234', workspace: temp },
      ],
    })
  );
  write(path.join(knowledge, 'preferences.md'), '# prefs');
  write(path.join(knowledge, 'projects', 'p1', 'project.json'), JSON.stringify({ name: 'Shop' }));
  write(path.join(knowledge, 'projects', 'p1', 'notes.md'), 'shop notes');
  write(path.join(home, '.claude', 'CLAUDE.md'), '# global claude rules');
  write(path.join(home, '.codex', 'AGENTS.md'), '# global codex rules');
  write(path.join(home, '.codex', 'rules', 'default.rules'), 'prefix_rule()');
  write(path.join(home, '.claude', 'projects', 'D--Shop', 'memory', 'MEMORY.md'), 'learned');
  write(path.join(home, '.codex', 'memories', 'MEMORY.md'), 'codex learned');
  write(path.join(home, '.claude', 'skills', 'mine', 'SKILL.md'), skill('mine'));
  write(path.join(home, '.claude', 'skills', 'synced', 'bucket', 'pdf', 'SKILL.md'), skill('pdf'));
  write(path.join(home, '.claude', 'skills', '.trash', 'old', 'SKILL.md'), skill('old'));
  const plugin = path.join(home, '.claude', 'plugins', 'cache', 'market', 'watch', '1.0');
  write(path.join(plugin, 'skills', 'watch', 'SKILL.md'), skill('watch'));
  write(
    path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({ plugins: { 'watch@market': [{ installPath: plugin }] } })
  );
  write(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'watch@market': false } }));
  write(path.join(home, '.codex', 'skills', '.system', 'imagegen', 'SKILL.md'), skill('imagegen'));
  write(path.join(home, '.codex', 'memories', 'skills', 'sync', 'SKILL.md'), skill('sync'));
  write(path.join(desktop, 'workbarn', 'builtin-skills', 'mermaid', 'SKILL.md'), skill('mermaid'));
  write(path.join(desktop, 'workbarn', 'skills', 'users', 'u', 'video', 'SKILL.md'), skill('video'));
  write(path.join(project, 'CLAUDE.md'), '# shop rules');
  write(path.join(project, '.claude', 'skills', 'deploy', 'SKILL.md'), skill('deploy'));
  write(path.join(temp, 'CLAUDE.md'), '# temp chat rules');
  return { home, root, knowledge, desktop, backups: path.join(knowledge, 'library-backups'), project };
}

describe('library catalog', () => {
  it('reads name and description from skill front matter', () => {
    expect(frontMatter(skill('a', '"quoted text"'))).toEqual({ name: 'a', description: 'quoted text' });
    expect(frontMatter('# no front matter')).toEqual({});
  });

  it('lists real projects only, leaving out temporary chat folders', () => {
    const paths = fixture();
    expect(libraryProjects(paths).map((row) => row.name)).toEqual(['Workbarn', 'Shop']);
  });

  it('classifies rules, memory and skills by tool and origin', () => {
    const paths = fixture();
    const { items } = new LibraryCatalogService(paths).scan();
    const find = (name: string, kind?: string) =>
      items.find((row) => row.name === name && (!kind || row.kind === kind));
    expect(items.filter((row) => row.kind === 'rule' && row.origin === 'configured').map((row) => row.owner)).toEqual([
      'claude',
      'codex',
      'workbarn',
    ]);
    expect(find('default.rules')).toMatchObject({ owner: 'codex', origin: 'learned', editable: false });
    expect(items.find((row) => row.kind === 'rule' && row.project === 'Shop')).toMatchObject({ origin: 'project' });
    expect(items.some((row) => row.path.includes('claude-temp-1234'))).toBe(false);
    expect(items.find((row) => row.kind === 'memory' && row.owner === 'workbarn')).toMatchObject({
      origin: 'project',
      project: 'Shop',
    });
    expect(items.filter((row) => row.kind === 'memory' && row.origin === 'learned')).toHaveLength(2);
    expect(find('mine')).toMatchObject({ owner: 'claude', origin: 'learned', editable: true });
    expect(find('pdf')).toMatchObject({ origin: 'imported', group: 'claude-synced', editable: false });
    expect(find('old')).toBeUndefined();
    expect(find('watch')).toMatchObject({ origin: 'imported', group: 'watch', disabled: true });
    expect(find('imagegen')).toMatchObject({ owner: 'codex', origin: 'builtin' });
    expect(find('sync')).toMatchObject({ owner: 'codex', origin: 'learned', group: 'codex-memories' });
    expect(find('mermaid')).toMatchObject({ owner: 'workbarn', origin: 'builtin', editable: false });
    expect(find('video')).toMatchObject({ owner: 'workbarn', origin: 'imported' });
    expect(find('deploy')).toMatchObject({ origin: 'project', project: 'Shop', description: 'does deploy' });
  });

  it('saves an edit after backing up the old text, and refuses stale or read-only saves', () => {
    const paths = fixture();
    const catalog = new LibraryCatalogService(paths, () => new Date('2026-11-05T10:00:00Z'));
    const rule = catalog.scan().items.find((row) => row.path.endsWith(path.join('.claude', 'CLAUDE.md')))!;
    const opened = catalog.read(rule.id);
    expect(opened.text).toBe('# global claude rules');
    expect(() => catalog.save(rule.id, 'x', 'wrong-hash')).toThrow(/changed elsewhere/);
    const saved = catalog.save(rule.id, '# new rules', opened.hash);
    expect(fs.readFileSync(rule.path, 'utf8')).toBe('# new rules');
    const backups = fs.readdirSync(path.join(paths.backups, rule.id));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(paths.backups, rule.id, backups[0]), 'utf8')).toBe('# global claude rules');
    expect(saved.hash).not.toBe(opened.hash);
    const builtin = catalog.scan().items.find((row) => row.name === 'mermaid')!;
    expect(() => catalog.save(builtin.id, 'x', catalog.read(builtin.id).hash)).toThrow(/read-only/);
  });

  it('only opens files the catalog found', () => {
    const catalog = new LibraryCatalogService(fixture());
    expect(() => catalog.read('not-an-id')).toThrow(/no longer in the library/);
  });
});
