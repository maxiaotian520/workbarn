import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VaultSealer } from '@process/services/workbarn/workspace/browser/types';
import { siteOf } from '@process/services/workbarn/workspace/browser/vault/frames';
import {
  MIN_SECRET_LENGTH,
  Scrubber,
  SECRET_MASK,
  secretVariants,
} from '@process/services/workbarn/workspace/browser/vault/scrubber';
import {
  cleanRecipe,
  MAX_PER_ORIGIN,
  normalizeSite,
  VAULT_FILE,
  VAULT_SETTINGS_FILE,
  VaultLockedError,
  VaultStore,
} from '@process/services/workbarn/workspace/browser/vault/VaultStore';

/** Reversible and never equal to the plain text, so a test can tell sealed bytes from plain ones. */
const xorSealer: VaultSealer = {
  seal: (plain) => Buffer.from(plain.map((byte) => byte ^ 0x5a)),
  unseal: (sealed) => Buffer.from(sealed.map((byte) => byte ^ 0x5a)),
};
const brokenSealer: VaultSealer = {
  seal: () => {
    throw new Error('Encryption is not available');
  },
  unseal: () => {
    throw new Error('Encryption is not available');
  },
};

const ORIGIN = 'https://shop.example.com';
const PASSWORD = 'S3cret!pass&word';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pai-vault-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const filesIn = (folder: string): string[] => (fs.existsSync(folder) ? fs.readdirSync(folder) : []);
/** Every byte the vault wrote, as text: a password must never show up in it. */
const diskText = (folder: string): string =>
  filesIn(folder)
    .map((name) => fs.readFileSync(path.join(folder, name)).toString('latin1'))
    .join('\n');

describe('vault store', () => {
  it('saves sealed, reads back, and keeps the password out of the file', () => {
    const store = new VaultStore(dir, xorSealer);
    const saved = store.record({ origin: ORIGIN, username: 'alice', password: PASSWORD, kind: 'login' });
    expect(saved.outcome).toBe('saved');
    expect(saved.entry).not.toHaveProperty('password');
    expect(diskText(dir)).not.toContain(PASSWORD);
    expect(diskText(dir)).not.toContain('alice');
    expect(filesIn(dir)).toEqual([VAULT_FILE]);

    const reopened = new VaultStore(dir, xorSealer);
    expect(reopened.status()).toEqual({ available: true, count: 1, brokenFiles: 0 });
    expect(reopened.list(ORIGIN).map((entry) => entry.username)).toEqual(['alice']);
    expect(reopened.get(saved.entry!.id)?.password).toBe(PASSWORD);
    expect(JSON.stringify(reopened.list())).not.toContain(PASSWORD);
  });

  it('tells a repeat, a changed password and a new account apart', () => {
    let clock = 1000;
    const store = new VaultStore(dir, xorSealer, () => clock);
    const first = store.record({ origin: ORIGIN, username: 'alice', password: PASSWORD, kind: 'login' });
    clock = 2000;
    const again = store.record({ origin: ORIGIN, username: 'Alice', password: PASSWORD, kind: 'login' });
    expect(again.outcome).toBe('unchanged');
    expect(again.entry).toMatchObject({ id: first.entry!.id, usedAt: 2000, updatedAt: 1000 });
    clock = 3000;
    const changed = store.record({ origin: ORIGIN, username: 'alice', password: 'another-one', kind: 'login' });
    expect(changed.outcome).toBe('updated');
    expect(changed.entry).toMatchObject({ id: first.entry!.id, updatedAt: 3000 });
    clock = 4000;
    expect(store.record({ origin: ORIGIN, username: 'bob', password: 'bobs-pass', kind: 'login' }).outcome).toBe(
      'saved'
    );
    // The same account on another site is a different sign-in.
    expect(
      store.record({ origin: 'https://other.example.org', username: 'alice', password: 'x-pass', kind: 'login' })
        .outcome
    ).toBe('saved');
    expect(store.list()).toHaveLength(3);
    expect(store.list(ORIGIN).map((entry) => entry.username)).toEqual(['bob', 'alice']);
  });

  it('puts a new password without an account name on the account used last (change-password form)', () => {
    let clock = 1;
    const store = new VaultStore(dir, xorSealer, () => clock);
    store.record({ origin: ORIGIN, username: 'old-account', password: 'first-pass', kind: 'login' });
    clock = 2;
    const recent = store.record({ origin: ORIGIN, username: 'alice', password: PASSWORD, kind: 'login' });
    clock = 3;
    const changed = store.record({ origin: ORIGIN, username: '', password: 'brand-new-pass', kind: 'new' });
    expect(changed).toMatchObject({ outcome: 'updated', entry: { id: recent.entry!.id, username: 'alice' } });
    // A password-only re-authentication with a known password adds nothing.
    clock = 4;
    expect(store.record({ origin: ORIGIN, username: '', password: 'first-pass', kind: 'login' }).outcome).toBe(
      'unchanged'
    );
    expect(store.list(ORIGIN)).toHaveLength(2);
  });

  it('writes nothing without a sealer, or when the sealer cannot encrypt', () => {
    for (const sealer of [undefined, brokenSealer]) {
      const store = new VaultStore(dir, sealer);
      expect(store.record({ origin: ORIGIN, username: 'alice', password: PASSWORD, kind: 'login' }).outcome).toBe(
        'unavailable'
      );
      expect(store.status()).toEqual({ available: false, reason: 'no-encryption', count: 0, brokenFiles: 0 });
      expect(store.list()).toEqual([]);
      expect(filesIn(dir)).toEqual([]);
    }
  });

  it('does not touch a good file while encryption is unavailable', () => {
    new VaultStore(dir, xorSealer).record({ origin: ORIGIN, username: 'alice', password: PASSWORD, kind: 'login' });
    const before = fs.readFileSync(path.join(dir, VAULT_FILE));
    const store = new VaultStore(dir, brokenSealer);
    expect(store.record({ origin: ORIGIN, username: 'bob', password: 'bobs-pass', kind: 'login' }).outcome).toBe(
      'unavailable'
    );
    expect(filesIn(dir)).toEqual([VAULT_FILE]);
    expect(fs.readFileSync(path.join(dir, VAULT_FILE)).equals(before)).toBe(true);
  });

  it('sets an unreadable file aside instead of overwriting it', () => {
    const garbage = Buffer.from('this is not a vault');
    fs.writeFileSync(path.join(dir, VAULT_FILE), garbage);
    const store = new VaultStore(dir, xorSealer, () => 42);
    expect(store.status()).toEqual({ available: true, reason: 'corrupt', count: 0, brokenFiles: 1 });
    expect(filesIn(dir)).toEqual([`${VAULT_FILE}.broken-42`]);
    expect(fs.readFileSync(path.join(dir, `${VAULT_FILE}.broken-42`)).equals(garbage)).toBe(true);
    // The new vault works, and the backup stays.
    expect(store.record({ origin: ORIGIN, username: 'alice', password: PASSWORD, kind: 'login' }).outcome).toBe(
      'saved'
    );
    expect(filesIn(dir).toSorted()).toEqual([VAULT_FILE, `${VAULT_FILE}.broken-42`]);
  });

  it('keeps the old file when a write fails half-way', () => {
    const store = new VaultStore(dir, xorSealer);
    store.record({ origin: ORIGIN, username: 'alice', password: PASSWORD, kind: 'login' });
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(store.record({ origin: ORIGIN, username: 'bob', password: 'bobs-pass', kind: 'login' }).outcome).toBe(
      'unavailable'
    );
    rename.mockRestore();
    expect(filesIn(dir)).toEqual([VAULT_FILE]);
    expect(store.list().map((entry) => entry.username)).toEqual(['alice']);
    expect(new VaultStore(dir, xorSealer).list().map((entry) => entry.username)).toEqual(['alice']);
  });

  it('deletes entries and keeps settings in a plain file without secrets', () => {
    const store = new VaultStore(dir, xorSealer);
    const { entry } = store.record({ origin: ORIGIN, username: 'alice', password: PASSWORD, kind: 'login' });
    expect(store.settings()).toEqual({ autoSave: true, neverSave: [] });
    const next = store.setSettings({
      autoSave: false,
      neverSave: ['Bank.Example.com', 'https://pay.example.org/login', 'bank.example.com', '  ', 7],
    });
    expect(next).toEqual({ autoSave: false, neverSave: ['bank.example.com', 'pay.example.org'] });
    expect(JSON.parse(fs.readFileSync(path.join(dir, VAULT_SETTINGS_FILE), 'utf8'))).toEqual(next);
    expect(new VaultStore(dir, xorSealer).settings()).toEqual(next);
    expect(store.neverSaves('login.bank.example.com')).toBe(true);
    expect(store.neverSaves('notbank.example.com')).toBe(false);
    expect(store.remove(entry!.id)).toBe(true);
    expect(store.remove(entry!.id)).toBe(false);
    expect(new VaultStore(dir, xorSealer).list()).toEqual([]);
  });

  it('keeps how the site is signed in to with the entry, without anything the user typed', () => {
    const store = new VaultStore(dir, xorSealer);
    const recipe = {
      page: `${ORIGIN}/login`,
      username: { id: 'user', name: 'login', type: 'text', index: 0, value: 'alice', junk: 1 },
      password: { name: 'pass', type: 'password', autocomplete: 'current-password', index: 1 },
      submit: { tag: 'BUTTON', text: 'Sign in', onclick: 'steal()' },
      first: { page: `${ORIGIN}/start`, username: { name: 'identifier' } },
      secret: PASSWORD,
    };
    const { entry } = store.record({ origin: ORIGIN, username: 'alice', password: PASSWORD, kind: 'login', recipe });
    expect(entry).not.toHaveProperty('recipe');
    expect(JSON.stringify(store.list())).not.toContain('Sign in');
    expect(store.get(entry!.id)?.recipe).toEqual({
      page: `${ORIGIN}/login`,
      username: { id: 'user', name: 'login', type: 'text', index: 0 },
      password: { name: 'pass', type: 'password', autocomplete: 'current-password', index: 1 },
      submit: { tag: 'BUTTON', text: 'Sign in' },
      first: { page: `${ORIGIN}/start`, username: { name: 'identifier' } },
    });
    // What a later sign-in with the entry taught survives a new capture, and a restart.
    store.learn(entry!.id, { target: `${ORIGIN}/session`, mode: 'placeholder' });
    store.record({
      origin: ORIGIN,
      username: 'alice',
      password: PASSWORD,
      kind: 'login',
      recipe: { page: `${ORIGIN}/signin` },
    });
    expect(new VaultStore(dir, xorSealer).get(entry!.id)?.recipe).toEqual({
      page: `${ORIGIN}/signin`,
      target: `${ORIGIN}/session`,
      mode: 'placeholder',
    });
    // An entry without a recipe can still learn.
    const bob = store.record({ origin: ORIGIN, username: 'bob', password: 'bobs-pass', kind: 'login' }).entry!;
    store.learn(bob.id, { mode: 'page' });
    expect(store.get(bob.id)?.recipe).toEqual({ mode: 'page' });
    expect(cleanRecipe({ nothing: 'useful' })).toBeUndefined();
  });

  it('answers "locked" for a sealer that waits for the user, and leaves the file alone', () => {
    new VaultStore(dir, xorSealer).record({ origin: ORIGIN, username: 'alice', password: PASSWORD, kind: 'login' });
    const before = fs.readFileSync(path.join(dir, VAULT_FILE));
    let unlocked = false;
    const guard = <T>(work: () => T): T => {
      if (!unlocked) throw new VaultLockedError();
      return work();
    };
    const throwing: VaultSealer = {
      seal: (plain) => guard(() => xorSealer.seal(plain)),
      unseal: (sealed) => guard(() => xorSealer.unseal(sealed)),
    };
    const asking = { ...xorSealer, locked: () => !unlocked };
    for (const sealer of [throwing, asking]) {
      unlocked = false;
      const store = new VaultStore(dir, sealer);
      expect(store.status()).toEqual({ available: false, reason: 'locked', count: 0, brokenFiles: 0 });
      expect(store.passwords()).toBeUndefined();
      expect(store.record({ origin: ORIGIN, username: 'bob', password: 'bobs-pass', kind: 'login' }).outcome).toBe(
        'unavailable'
      );
      expect(filesIn(dir)).toEqual([VAULT_FILE]);
      expect(fs.readFileSync(path.join(dir, VAULT_FILE)).equals(before)).toBe(true);
      unlocked = true;
      expect(store.status()).toEqual({ available: true, count: 1, brokenFiles: 0 });
      expect(store.passwords()).toEqual([PASSWORD]);
    }
    // Locked again in the middle of a write: nothing is lost, nothing stays in memory.
    unlocked = true;
    const store = new VaultStore(dir, throwing);
    expect(store.list()).toHaveLength(1);
    unlocked = false;
    expect(store.record({ origin: ORIGIN, username: 'bob', password: 'bobs-pass', kind: 'login' }).outcome).toBe(
      'unavailable'
    );
    expect(store.status()).toMatchObject({ available: false, reason: 'locked' });
    expect(store.list()).toEqual([]);
    unlocked = true;
    expect(store.list().map((entry) => entry.username)).toEqual(['alice']);
  });

  it('keeps the three newest backups of unreadable files, none older than a month, and deletes them on request', () => {
    const day = 24 * 60 * 60 * 1000;
    const today = 100 * day;
    for (const age of [1, 2, 3, 4, 40])
      fs.writeFileSync(path.join(dir, `${VAULT_FILE}.broken-${today - age * day}`), 'x');
    fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'keep me');
    const store = new VaultStore(dir, xorSealer, () => today);
    expect(store.status()).toEqual({ available: true, count: 0, brokenFiles: 3 });
    expect(filesIn(dir).toSorted()).toEqual(
      [1, 2, 3]
        .map((age) => `${VAULT_FILE}.broken-${today - age * day}`)
        .concat('unrelated.txt')
        .toSorted()
    );
    expect(store.removeBroken()).toBe(3);
    expect(store.status()).toEqual({ available: true, count: 0, brokenFiles: 0 });
    expect(filesIn(dir)).toEqual(['unrelated.txt']);
  });

  it('says "full" at the limit of one site instead of dropping the oldest', () => {
    const store = new VaultStore(dir, xorSealer);
    for (let index = 0; index < MAX_PER_ORIGIN; index++) {
      store.record({ origin: ORIGIN, username: `user-${index}`, password: `password-${index}`, kind: 'login' });
    }
    expect(store.record({ origin: ORIGIN, username: 'one-more', password: 'xxxx-xxxx', kind: 'login' }).outcome).toBe(
      'full'
    );
    // Existing accounts still update, other sites still save.
    expect(store.record({ origin: ORIGIN, username: 'user-3', password: 'changed-3', kind: 'login' }).outcome).toBe(
      'updated'
    );
    expect(
      store.record({ origin: 'https://other.example.org', username: 'a', password: 'yyyy-yyyy', kind: 'login' }).outcome
    ).toBe('saved');
  });

  it('tells sites apart roughly the way the public-suffix list does', () => {
    expect(siteOf('a.b.example.co.uk')).toBe('example.co.uk');
    expect(siteOf('login.example.com')).toBe('example.com');
    expect(siteOf('localhost')).toBe('localhost');
    expect(siteOf('127.0.0.1')).toBe('127.0.0.1');
  });

  it('normalizes what the user types into the "never save" list', () => {
    expect(normalizeSite(' Example.com ')).toBe('example.com');
    expect(normalizeSite('https://a.example.com:8443/login?x=1')).toBe('a.example.com');
    expect(normalizeSite('example.com/path')).toBe('example.com');
    expect(normalizeSite('')).toBe('');
  });
});

describe('scrubbing', () => {
  const scrubber = (): Scrubber => {
    const created = new Scrubber();
    created.setSaved([PASSWORD]);
    return created;
  };

  it('replaces a saved password as plain text, everywhere it occurs', () => {
    expect(scrubber().scrub(`value="${PASSWORD}" and again ${PASSWORD}.`)).toBe(
      `value="${SECRET_MASK}" and again ${SECRET_MASK}.`
    );
  });

  it('replaces the URL-encoded, form-encoded, JSON, HTML, base64 and hex forms', () => {
    const scrub = scrubber();
    const tricky = 'p@ss "wörd"/<1>&2 é';
    scrub.note('typed', tricky);
    const forms = [
      encodeURIComponent(tricky),
      encodeURIComponent(tricky).toLowerCase(),
      new URLSearchParams({ password: tricky }).toString(),
      JSON.stringify({ password: tricky }),
      JSON.stringify(JSON.stringify({ password: tricky })),
      '<input value="p@ss &quot;wörd&quot;/&lt;1&gt;&amp;2 é">',
      Buffer.from(tricky).toString('base64'),
      Buffer.from(tricky).toString('base64url'),
      Buffer.from(tricky).toString('hex'),
      // Inside a longer base64 text, at each of the three alignments.
      Buffer.from(`user:${tricky}`).toString('base64'),
      Buffer.from(`{"u":"a","p":"${tricky}"}`).toString('base64'),
      Buffer.from(`ab${tricky}cd`).toString('base64'),
    ];
    for (const form of forms) {
      const cleaned = scrub.scrub(`before ${form} after`);
      expect(cleaned, form).toContain(SECRET_MASK);
      for (const variant of secretVariants(tricky)) expect(cleaned, form).not.toContain(variant);
    }
    // base64 of exactly the secret leaves nothing of it behind.
    expect(scrub.scrub(Buffer.from(PASSWORD).toString('base64'))).toBe(SECRET_MASK);
  });

  it('leaves values under the minimum length alone', () => {
    const scrub = new Scrubber();
    scrub.setSaved(['abc']);
    scrub.note('typed', 'xyz');
    expect(MIN_SECRET_LENGTH).toBe(4);
    expect(secretVariants('abc')).toEqual([]);
    expect(scrub.scrub('abc xyz abcd')).toBe('abc xyz abcd');
    scrub.note('typed', 'abcd');
    expect(scrub.scrub('abc xyz abcd')).toBe(`abc xyz ${SECRET_MASK}`);
  });

  it('keeps one value per field, forgets old ones, and stays bounded', () => {
    let clock = 0;
    const scrub = new Scrubber(() => clock);
    scrub.note('tab:1:1', 'first-try');
    scrub.note('tab:1:1', 'second-try');
    expect(scrub.scrub('first-try second-try')).toBe(`first-try ${SECRET_MASK}`);
    clock = 13 * 60 * 60 * 1000;
    expect(scrub.scrub('second-try')).toBe('second-try');
    for (let index = 0; index < 400; index++) scrub.note(`field:${index}`, `typed-value-${index}`);
    expect(scrub.scrub('typed-value-0 ')).toBe('typed-value-0 ');
    expect(scrub.scrub('typed-value-399 ')).toBe(`${SECRET_MASK} `);
  });

  it('is fast enough to run on every tool result', () => {
    const scrub = new Scrubber();
    scrub.setSaved(Array.from({ length: 50 }, (_, index) => `Passw0rd-${index}-${'x'.repeat(index % 7)}!`));
    const text = `${'lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(4000)}Passw0rd-49-!`;
    scrub.scrub(text);
    const started = performance.now();
    const cleaned = scrub.scrub(text);
    expect(performance.now() - started).toBeLessThan(250);
    expect(cleaned.endsWith(SECRET_MASK)).toBe(true);
  });
});
