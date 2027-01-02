import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CategoryStore, DEFAULT_CATEGORIES } from '@/process/services/workbarn/improvement/categories';

const folders: string[] = [];
const folder = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-categories-'));
  folders.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('improvement categories', () => {
  it('creates the three default categories on first use and stores them', () => {
    const dir = folder();
    const store = new CategoryStore(dir);
    expect(store.list().map((row) => row.id)).toEqual(DEFAULT_CATEGORIES.map((row) => row.id));
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'categories.json'), 'utf8'))).toHaveLength(3);
  });

  it('shows the built-in category stored under its old name as the present one, and leaves the file alone', () => {
    const dir = folder();
    const file = path.join(dir, 'categories.json');
    const saved = JSON.stringify([{ id: 'personalai', name: 'PersonalAI 自身改进', builtin: true, createdAt: 'then' }]);
    fs.writeFileSync(file, saved);
    const store = new CategoryStore(dir);
    expect(store.list()).toEqual([{ ...DEFAULT_CATEGORIES[0], builtin: true, createdAt: 'then' }]);
    expect(store.get('workbarn')?.name).toBe(DEFAULT_CATEGORIES[0].name);
    expect(fs.readFileSync(file, 'utf8')).toBe(saved);
  });

  it('adds a trimmed category that survives a restart', () => {
    const dir = folder();
    const { category } = new CategoryStore(dir).add('  Mail   tools ');
    expect(category.name).toBe('Mail tools');
    expect(new CategoryStore(dir).get(category.id)?.name).toBe('Mail tools');
  });

  it('rejects a duplicate name regardless of case', () => {
    const store = new CategoryStore(folder());
    store.add('Mail');
    expect(() => store.add('mail')).toThrow(/already exists/);
  });

  it('rejects an empty or blank name', () => {
    const store = new CategoryStore(folder());
    expect(() => store.add('   ')).toThrow(/Enter a category name/);
    expect(() => store.add(undefined)).toThrow(/Enter a category name/);
  });

  it('rejects a name longer than the limit', () => {
    expect(() => new CategoryStore(folder()).add('x'.repeat(61))).toThrow(/too long/);
  });

  it('ignores malformed rows in the stored file', () => {
    const dir = folder();
    fs.writeFileSync(path.join(dir, 'categories.json'), JSON.stringify([{ id: 'a', name: 'A' }, { id: 3 }, null]));
    expect(new CategoryStore(dir).list().map((row) => row.id)).toEqual(['a']);
  });
});
