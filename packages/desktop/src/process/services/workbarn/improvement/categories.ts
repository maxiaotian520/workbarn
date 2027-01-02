import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { LEGACY_WORKBARN_CATEGORY, type ImprovementCategory } from '@/common/platformTypes';
import { atomicWrite, readJson } from '../memory/io';

/** Created on first use; the renderer shows them translated by id. */
export const DEFAULT_CATEGORIES: ReadonlyArray<Pick<ImprovementCategory, 'id' | 'name'>> = [
  { id: 'workbarn', name: 'Workbarn 自身改进' },
  { id: 'apps', name: '应用' },
  { id: 'other', name: '其他' },
];
export const MAX_CATEGORY_NAME = 60;
const MAX_CATEGORIES = 200;

/** Categories of the improvement workbench, kept as Workbarn's own data (never shown elsewhere). */
export class CategoryStore {
  readonly file: string;
  constructor(
    directory: string,
    private readonly now: () => Date = () => new Date()
  ) {
    this.file = path.join(directory, 'categories.json');
  }
  list(): ImprovementCategory[] {
    const saved = readJson<unknown>(this.file, null);
    if (Array.isArray(saved)) return saved.filter(isCategory).map(renamed);
    const created = this.now().toISOString();
    const defaults = DEFAULT_CATEGORIES.map((row) => ({ ...row, builtin: true, createdAt: created }));
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    atomicWrite(this.file, defaults);
    return defaults;
  }
  get(id: string): ImprovementCategory | undefined {
    return this.list().find((row) => row.id === id);
  }
  /** Adds a category; names are trimmed and must be unique regardless of case. */
  add(input: unknown): { category: ImprovementCategory; categories: ImprovementCategory[] } {
    const name = typeof input === 'string' ? input.replace(/\s+/g, ' ').trim() : '';
    if (!name) throw new Error('Enter a category name.');
    if (name.length > MAX_CATEGORY_NAME || [...name].some((char) => char.charCodeAt(0) < 32))
      throw new Error('The category name is too long.');
    const categories = this.list();
    const key = name.toLocaleLowerCase();
    if (categories.some((row) => row.name.toLocaleLowerCase() === key))
      throw new Error('A category with this name already exists.');
    if (categories.length >= MAX_CATEGORIES) throw new Error('Too many categories.');
    const category: ImprovementCategory = {
      id: 'c-' + randomBytes(5).toString('hex'),
      name,
      createdAt: this.now().toISOString(),
    };
    const next = [...categories, category];
    atomicWrite(this.file, next);
    return { category, categories: next };
  }
}

/** The built-in category saved under its old name and id is shown, and found, under the present ones. */
const renamed = (row: ImprovementCategory): ImprovementCategory =>
  row.id === LEGACY_WORKBARN_CATEGORY ? { ...row, ...DEFAULT_CATEGORIES[0] } : row;

function isCategory(value: unknown): value is ImprovementCategory {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'string' && typeof row.name === 'string';
}
