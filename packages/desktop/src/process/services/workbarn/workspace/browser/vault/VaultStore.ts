/**
 * The vault on disk: `<dataDir>/vault.bin` is one JSON document sealed as a whole (Electron safeStorage, DPAPI on
 * Windows). Without a working sealer nothing is ever written. The settings next to it hold no secrets.
 *
 * Every encryption and decryption goes through the sealer that was passed in. A sealer that needs the user first
 * (Windows Hello, a master password) reports that with `locked()` or by throwing `VaultLockedError`; the store
 * then answers "locked" and leaves the file alone until the sealer works.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { VaultSealer } from '../types';

/** Enough to find a field again on the same page. Never anything the user typed. */
export type FieldMark = {
  id?: string;
  name?: string;
  type?: string;
  autocomplete?: string;
  placeholder?: string;
  /** Position among the inputs of its form (or of the page, without a form). */
  index?: number;
};
export type ButtonMark = { id?: string; name?: string; tag?: string; type?: string; text?: string };
/** One step of a sign-in as the user did it: the page (origin and path), the fields, the button. */
export type LoginStep = { page?: string; username?: FieldMark; password?: FieldMark; submit?: ButtonMark };
/** How a site is signed in to, learned when the sign-in was saved and when it was used. */
export type LoginRecipe = LoginStep & {
  /** The account step of a two-step sign-in (the password is asked for on a later page). */
  first?: LoginStep;
  /** Origin and path the password was sent to. */
  target?: string;
  /** `placeholder`: the site takes the password as typed, so the page only gets a stand-in. `page`: it does not. */
  mode?: 'placeholder' | 'page';
};

export type VaultEntry = {
  id: string;
  origin: string;
  username: string;
  password: string;
  createdAt: number;
  usedAt: number;
  updatedAt: number;
  recipe?: LoginRecipe;
};
export type VaultEntryInfo = Omit<VaultEntry, 'password' | 'recipe'>;
export type VaultSettings = { autoSave: boolean; neverSave: string[] };
export type VaultStatus = {
  /** Sign-ins can be saved and read. */
  available: boolean;
  /**
   * `no-encryption`: the system cannot encrypt. `corrupt`: the old file could not be opened and was set aside.
   * `locked`: the sealer waits for the user (the default sealer never does).
   */
  reason?: 'no-encryption' | 'corrupt' | 'locked';
  count: number;
  /** Unreadable vault files kept as backups next to the vault. */
  brokenFiles: number;
};
export type RecordOutcome = 'saved' | 'updated' | 'unchanged' | 'unavailable' | 'full';

/** Thrown by a sealer that cannot work until the user has confirmed (Windows Hello, a master password). */
export class VaultLockedError extends Error {
  constructor(message = 'The vault is locked.') {
    super(message);
    this.name = 'VaultLockedError';
  }
}
/** A sealer may also say that it is locked without being asked to decrypt anything. */
export type VaultKeeper = VaultSealer & { locked?: () => boolean };

export const VAULT_FILE = 'vault.bin';
export const VAULT_SETTINGS_FILE = 'vault-settings.json';
export const MAX_PER_ORIGIN = 50;
const MAX_ENTRIES = 5000;
const MAX_FIELD = 1024;
const BROKEN_PREFIX = `${VAULT_FILE}.broken-`;
const MAX_BROKEN_FILES = 3;
const MAX_BROKEN_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_MARK_TEXT = 200;
const FIELD_KEYS = ['id', 'name', 'type', 'autocomplete', 'placeholder'] as const;
const BUTTON_KEYS = ['id', 'name', 'tag', 'type', 'text'] as const;

const info = ({ password: _password, recipe: _recipe, ...rest }: VaultEntry): VaultEntryInfo => rest;
const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const isLocked = (error: unknown): boolean => (error as Error | undefined)?.name === 'VaultLockedError';
const markText = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value.slice(0, MAX_MARK_TEXT) : undefined;

/** Keeps only the known, short, non-empty properties of a mark. */
function cleanMark<T extends string>(value: unknown, keys: readonly T[]): Partial<Record<T, string>> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const out: Partial<Record<T, string>> = {};
  for (const key of keys) {
    const text = markText((value as Record<string, unknown>)[key]);
    if (text) out[key] = text;
  }
  return Object.keys(out).length ? out : undefined;
}
function cleanField(value: unknown): FieldMark | undefined {
  const mark: FieldMark | undefined = cleanMark(value, FIELD_KEYS);
  const index = (value as { index?: unknown } | null | undefined)?.index;
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return mark;
  return { ...mark, index };
}
function cleanStep(value: unknown): LoginStep | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const page = markText(raw.page);
  const username = cleanField(raw.username);
  const password = cleanField(raw.password);
  const submit: ButtonMark | undefined = cleanMark(raw.submit, BUTTON_KEYS);
  const step: LoginStep = {
    ...(page ? { page } : {}),
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ...(submit ? { submit } : {}),
  };
  return Object.keys(step).length ? step : undefined;
}
/** A recipe as it may be stored: known properties only, bounded in size, nothing the user typed. */
export function cleanRecipe(value: unknown): LoginRecipe | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const first = cleanStep(raw.first);
  const target = markText(raw.target);
  const mode = raw.mode === 'placeholder' || raw.mode === 'page' ? raw.mode : undefined;
  const recipe: LoginRecipe = {
    ...cleanStep(raw),
    ...(first ? { first } : {}),
    ...(target ? { target } : {}),
    ...(mode ? { mode } : {}),
  };
  return Object.keys(recipe).length ? recipe : undefined;
}
/** What was learned earlier (where the password goes, which way works) stays unless the newer sign-in knows better. */
function mergeRecipe(old: LoginRecipe | undefined, next: LoginRecipe | undefined): LoginRecipe | undefined {
  if (!next) return old;
  return { ...(old?.target ? { target: old.target } : {}), ...(old?.mode ? { mode: old.mode } : {}), ...next };
}

/** `example.com`, `https://example.com/login`, `Example.com:8443/x` → `example.com`; nothing usable → ''. */
export function normalizeSite(input: string): string {
  const text = input.trim().toLowerCase();
  if (!text) return '';
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(text) ? text : `http://${text}`).hostname;
  } catch {
    return '';
  }
}

function isEntry(value: unknown): value is VaultEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === 'string' &&
    typeof entry.origin === 'string' &&
    typeof entry.username === 'string' &&
    typeof entry.password === 'string' &&
    typeof entry.createdAt === 'number' &&
    typeof entry.usedAt === 'number' &&
    typeof entry.updatedAt === 'number'
  );
}
function loadEntry(entry: VaultEntry): VaultEntry {
  const { recipe: stored, ...rest } = entry;
  const recipe = cleanRecipe(stored);
  return recipe ? { ...rest, recipe } : rest;
}

export class VaultStore {
  private entries: VaultEntry[] = [];
  private loaded = false;
  private problem: VaultStatus['reason'];
  private cachedSettings?: VaultSettings;

  constructor(
    private readonly dataDir: string,
    private readonly sealer?: VaultKeeper,
    private readonly now: () => number = Date.now
  ) {}

  private get file(): string {
    return path.join(this.dataDir, VAULT_FILE);
  }

  /** Whether the sealer encrypts and decrypts right now, or waits for the user. */
  private sealerState(): 'ok' | 'locked' | 'no-encryption' {
    if (!this.sealer) return 'no-encryption';
    try {
      if (this.sealer.locked?.()) return 'locked';
      const probe = Buffer.from('workbarn-vault-probe');
      return this.sealer.unseal(this.sealer.seal(probe)).equals(probe) ? 'ok' : 'no-encryption';
    } catch (error) {
      return isLocked(error) ? 'locked' : 'no-encryption';
    }
  }

  /** Loads the file on first use. False ⇒ nothing can be saved or read. */
  private ready(): boolean {
    if (this.loaded) return true;
    const state = this.sealerState();
    if (state !== 'ok') {
      this.problem = state;
      return false;
    }
    let sealed: Buffer;
    try {
      sealed = fs.readFileSync(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.problem = 'corrupt';
        return false;
      }
      this.problem = undefined;
      this.loaded = true;
      this.pruneBroken();
      return true;
    }
    try {
      const data = JSON.parse(this.sealer!.unseal(sealed).toString('utf8')) as { entries?: unknown };
      if (!Array.isArray(data.entries)) throw new Error('no entries');
      this.entries = data.entries.filter(isEntry).map(loadEntry);
      this.problem = undefined;
    } catch (error) {
      if (isLocked(error)) {
        this.problem = 'locked';
        return false;
      }
      // Unreadable (damaged, or sealed by another Windows account): keep it as a backup, never overwrite it.
      try {
        fs.renameSync(this.file, path.join(this.dataDir, `${BROKEN_PREFIX}${this.now()}`));
      } catch {
        this.problem = 'corrupt';
        return false;
      }
      this.entries = [];
      this.problem = 'corrupt';
    }
    this.loaded = true;
    this.pruneBroken();
    return true;
  }

  /** The backups of unreadable vault files, newest first. */
  private brokenFiles(): Array<{ file: string; at: number }> {
    let names: string[];
    try {
      names = fs.readdirSync(this.dataDir);
    } catch {
      return [];
    }
    return names
      .filter((name) => name.startsWith(BROKEN_PREFIX))
      .map((name) => ({ file: path.join(this.dataDir, name), at: Number(name.slice(BROKEN_PREFIX.length)) || 0 }))
      .toSorted((a, b) => b.at - a.at);
  }

  /** Keeps the newest few backups and none older than a month. */
  private pruneBroken(): void {
    const oldest = this.now() - MAX_BROKEN_AGE_MS;
    this.brokenFiles().forEach((broken, index) => {
      if (index >= MAX_BROKEN_FILES || broken.at < oldest) fs.rmSync(broken.file, { force: true });
    });
  }

  /** Deletes every backup of an unreadable vault file; returns how many there were. */
  removeBroken(): number {
    const files = this.brokenFiles();
    for (const broken of files) fs.rmSync(broken.file, { force: true });
    if (this.loaded && this.problem === 'corrupt') this.problem = undefined;
    return files.length;
  }

  /** Seals and writes `next` (temporary file, then rename); memory changes only after the file did. */
  private commit(next: VaultEntry[]): boolean {
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      const sealed = this.sealer!.seal(Buffer.from(JSON.stringify({ version: 1, entries: next }), 'utf8'));
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(temporary, sealed);
      fs.renameSync(temporary, this.file);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      if (isLocked(error)) {
        // Locked again: what is in memory goes, the file stays; it is read again once the sealer works.
        this.entries = [];
        this.loaded = false;
        this.problem = 'locked';
      }
      return false;
    }
    this.entries = next;
    return true;
  }

  status(): VaultStatus {
    const available = this.ready();
    return {
      available,
      ...(this.problem ? { reason: this.problem } : {}),
      count: available ? this.entries.length : 0,
      brokenFiles: this.brokenFiles().length,
    };
  }

  /** Saved sign-ins without their passwords, most recently used first; of one origin when given. */
  list(origin?: string): VaultEntryInfo[] {
    if (!this.ready()) return [];
    return this.entries
      .filter((entry) => !origin || entry.origin === origin)
      .toSorted((a, b) => b.usedAt - a.usedAt)
      .map(info);
  }

  get(id: string): VaultEntry | undefined {
    return this.ready() ? this.entries.find((entry) => entry.id === id) : undefined;
  }

  /** Every saved password, or `undefined` while the vault cannot be read (so a caller keeps what it knew). */
  passwords(): string[] | undefined {
    return this.ready() ? this.entries.map((entry) => entry.password) : undefined;
  }

  /**
   * Stores what the user submitted. Same account and password ⇒ only "last used" moves; a changed password ⇒
   * update; otherwise a new entry. An empty account name falls back to the entry the password belongs to, or —
   * on a change-password form — to the account used last on that site.
   */
  record(input: {
    origin: string;
    username: string;
    password: string;
    kind: 'login' | 'new';
    /** How the user signed in; kept with the entry for `browser_login`. */
    recipe?: LoginRecipe;
  }): { outcome: RecordOutcome; entry?: VaultEntryInfo } {
    if (!input.password || input.password.length > MAX_FIELD || input.username.length > MAX_FIELD) {
      return { outcome: 'unchanged' };
    }
    if (!this.ready()) return { outcome: 'unavailable' };
    const now = this.now();
    const site = this.entries.filter((entry) => entry.origin === input.origin).toSorted((a, b) => b.usedAt - a.usedAt);
    let match = site.find((entry) => sameName(entry.username, input.username));
    if (!input.username) {
      match = site.find((entry) => entry.password === input.password) ?? (input.kind === 'new' ? site[0] : match);
    }
    const learned = cleanRecipe(input.recipe);
    let outcome: RecordOutcome;
    let next: VaultEntry[];
    let entry: VaultEntry;
    if (match) {
      const changed = match.password !== input.password;
      const recipe = mergeRecipe(match.recipe, learned);
      outcome = changed ? 'updated' : 'unchanged';
      entry = {
        ...match,
        password: input.password,
        usedAt: now,
        updatedAt: changed ? now : match.updatedAt,
        ...(recipe ? { recipe } : {}),
      };
      next = this.entries.map((existing) => (existing === match ? entry : existing));
    } else {
      if (site.length >= MAX_PER_ORIGIN || this.entries.length >= MAX_ENTRIES) return { outcome: 'full' };
      outcome = 'saved';
      entry = {
        id: this.newId(),
        origin: input.origin,
        username: input.username,
        password: input.password,
        createdAt: now,
        usedAt: now,
        updatedAt: now,
        ...(learned ? { recipe: learned } : {}),
      };
      next = [...this.entries, entry];
    }
    if (!this.commit(next)) return { outcome: 'unavailable' };
    return { outcome, entry: info(entry) };
  }

  /** Marks a sign-in as used now. */
  touch(id: string): void {
    if (!this.ready()) return;
    const now = this.now();
    this.commit(this.entries.map((entry) => (entry.id === id ? { ...entry, usedAt: now } : entry)));
  }

  /** Adds what a sign-in with this entry taught: where the password goes, whether the site takes a stand-in. */
  learn(id: string, patch: Pick<LoginRecipe, 'target' | 'mode'>): void {
    const entry = this.get(id);
    if (!entry) return;
    const recipe = cleanRecipe({ ...entry.recipe, ...patch });
    if (!recipe) return;
    this.commit(this.entries.map((existing) => (existing === entry ? { ...entry, recipe } : existing)));
  }

  remove(id: string): boolean {
    if (!this.ready() || !this.entries.some((entry) => entry.id === id)) return false;
    return this.commit(this.entries.filter((entry) => entry.id !== id));
  }

  private newId(): string {
    for (;;) {
      const id = randomBytes(4).toString('hex');
      if (!this.entries.some((entry) => entry.id === id)) return id;
    }
  }

  // ---- settings (plain JSON, no secrets) ----

  settings(): VaultSettings {
    if (this.cachedSettings) return this.cachedSettings;
    let stored: { autoSave?: unknown; neverSave?: unknown } = {};
    try {
      stored = JSON.parse(fs.readFileSync(path.join(this.dataDir, VAULT_SETTINGS_FILE), 'utf8')) as typeof stored;
    } catch {
      // Missing or unreadable: the defaults apply.
    }
    this.cachedSettings = {
      autoSave: stored.autoSave !== false,
      neverSave: Array.isArray(stored.neverSave)
        ? stored.neverSave.filter((site): site is string => typeof site === 'string')
        : [],
    };
    return this.cachedSettings;
  }

  setSettings(patch: { autoSave?: unknown; neverSave?: unknown }): VaultSettings {
    const current = this.settings();
    const sites = Array.isArray(patch.neverSave)
      ? [...new Set(patch.neverSave.map((site) => (typeof site === 'string' ? normalizeSite(site) : '')))]
          .filter(Boolean)
          .slice(0, 1000)
      : current.neverSave;
    const next: VaultSettings = {
      autoSave: typeof patch.autoSave === 'boolean' ? patch.autoSave : current.autoSave,
      neverSave: sites,
    };
    const file = path.join(this.dataDir, VAULT_SETTINGS_FILE);
    const temporary = `${file}.${process.pid}.tmp`;
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(next, null, 2));
    fs.renameSync(temporary, file);
    this.cachedSettings = next;
    return next;
  }

  /** The user asked not to record this site (a listed host covers its subdomains). */
  neverSaves(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return this.settings().neverSave.some((site) => host === site || host.endsWith(`.${site}`));
  }
}
