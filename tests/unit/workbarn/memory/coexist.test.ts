import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import { MemoryIntelligence } from '@/process/services/workbarn/memory/intelligence';
import { coexistVerdict, releaseHidden, restoreHidden } from '@/process/services/workbarn/memory/intelligence/coexist';
import { validateFacts } from '@/process/services/workbarn/memory/intelligence/extraction';
import type { MemoryCategory, MemoryFact, ProjectMemoryEntry } from '@/common/platformTypes';

const stores: MemoryStore[] = [];
afterEach(() => stores.splice(0).forEach((store) => store.close()));
async function fixture(): Promise<{
  store: MemoryStore;
  engine: MemoryIntelligence;
  scope: string;
  other: string;
  root: string;
}> {
  const reports = path.join(process.cwd(), 'reports');
  fs.mkdirSync(reports, { recursive: true });
  const root = fs.mkdtempSync(path.join(reports, 'memory-coexist-'));
  fs.mkdirSync(path.join(root, 'a'));
  fs.mkdirSync(path.join(root, 'b'));
  const store = new MemoryStore(root);
  stores.push(store);
  return {
    store,
    engine: new MemoryIntelligence(store),
    scope: (await store.register(path.join(root, 'a'))).id,
    other: (await store.register(path.join(root, 'b'))).id,
    root,
  };
}
type Claim = { said: string; by?: 'user' | 'assistant'; fact: string; title?: string; category?: MemoryCategory };
/** One message goes through extraction and yields one fact about the subject `app.port`. */
async function learn(store: MemoryStore, engine: MemoryIntelligence, scope: string, claim: Claim): Promise<void> {
  // Two claims never share a millisecond, so "newest" is unambiguous.
  await new Promise((resolve) => setTimeout(resolve, 5));
  await store.remember(scope, {
    title: 'Message',
    text: claim.said,
    kind: claim.by === 'assistant' ? 'result' : 'request',
    conversationId: 'chat-1',
  });
  await engine.runOnce(scope, async (sources) => ({
    facts: [
      {
        title: claim.title || 'Server port',
        text: claim.fact,
        category: claim.category || 'fact',
        key: 'app.port',
        sourceIds: [sources[0].id],
        supersedes: [],
      } satisfies MemoryFact,
    ],
  }));
}
const extracted = (store: MemoryStore, scope: string): ProjectMemoryEntry[] =>
  store.view(scope).entries.filter((entry) => entry.extracted);
const payload = (store: MemoryStore, scope: string, id: string): string =>
  String(store.database.prepare('SELECT payload FROM entries WHERE scope=? AND id=?').get(scope, id)?.payload);
function entry(id: string, patch: Partial<ProjectMemoryEntry>): ProjectMemoryEntry {
  return {
    id,
    title: 'Title ' + id,
    text: 'Text ' + id,
    kind: 'fact',
    category: 'fact',
    semanticKey: 'app.port',
    extracted: true,
    verification: 'reported',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    validFrom: '2026-10-01T00:00:00.000Z',
    revision: 1,
    pinned: false,
    ...patch,
  };
}

describe('same-subject memories coexist', () => {
  it('decides what a new claim about a known subject becomes', () => {
    const active = [entry('a', { text: 'The port is 3000.' })];
    const later = { text: 'The port moved to 3100', at: '2026-10-05T00:00:00.000Z' };
    expect(coexistVerdict(later, [])).toBe('active');
    expect(coexistVerdict(later, active)).toBe('active');
    expect(coexistVerdict({ ...later, text: 'the port is 3000' }, active)).toBe('duplicate');
    expect(coexistVerdict({ ...later, at: '2026-09-01T00:00:00.000Z' }, active)).toBe('disputed');
    expect(coexistVerdict(later, [entry('a', { pinned: true })])).toBe('disputed');
    expect(coexistVerdict(later, [entry('a', { edited: true })])).toBe('disputed');
    const stated = [entry('a', { category: 'decision', verification: 'user' })];
    expect(coexistVerdict({ ...later, category: 'decision', verification: 'reported' }, stated)).toBe('disputed');
    expect(coexistVerdict({ ...later, category: 'decision', verification: 'user' }, stated)).toBe('active');
    // A fact or task status the assistant reports later joins what the user said earlier.
    expect(coexistVerdict({ ...later, category: 'fact', verification: 'reported' }, stated)).toBe('active');
  });

  it('keeps a later claim next to the earlier memory and leaves the earlier one untouched', async () => {
    const { store, engine, scope } = await fixture();
    await learn(store, engine, scope, { said: 'The server port is 3000', fact: 'The server listens on port 3000' });
    const first = extracted(store, scope)[0];
    const before = payload(store, scope, first.id);
    await learn(store, engine, scope, {
      said: 'I moved the server to 3100',
      by: 'assistant',
      fact: 'The server now listens on port 3100',
      title: 'Server port moved',
    });
    expect(extracted(store, scope).map((item) => item.status)).toEqual(['active', 'active']);
    expect(payload(store, scope, first.id)).toBe(before);
    const block = store.context(scope, 'server port');
    expect(block).toContain('The server now listens on port 3100');
    expect(block).toContain('earlier, same subject');
    // The newest of the subject is the one shown in full; the earlier one is a single line with its id.
    expect(block).not.toContain('The server listens on port 3000');
    expect(block).toContain('fact/' + first.id);
  });

  it('does not store a claim that only repeats an active memory', async () => {
    const { store, engine, scope } = await fixture();
    await learn(store, engine, scope, { said: 'The server port is 3000', fact: 'The server listens on port 3000.' });
    await learn(store, engine, scope, { said: 'Port is still 3000', fact: 'the server listens on port 3000' });
    expect(extracted(store, scope)).toHaveLength(1);
  });

  it('holds back an assistant report on a decision the user stated', async () => {
    const { store, engine, scope } = await fixture();
    await learn(store, engine, scope, { said: 'Use pnpm here', fact: 'Use pnpm', category: 'decision' });
    await learn(store, engine, scope, {
      said: 'I switched the project to bun',
      by: 'assistant',
      fact: 'The project uses bun',
      category: 'decision',
    });
    expect(extracted(store, scope).find((item) => item.text === 'The project uses bun')?.status).toBe('disputed');
    expect(store.context(scope, 'package manager bun pnpm')).not.toContain('The project uses bun');
  });
});

describe('one-time release of memories the earlier rule hid', () => {
  async function hidden(): Promise<{ store: MemoryStore; engine: MemoryIntelligence; scope: string; root: string }> {
    const { store, engine, scope, root } = await fixture();
    const save = (row: ProjectMemoryEntry): void => store.saveEntry(scope, row);
    const later = '2026-10-05T00:00:00.000Z';
    save(entry('active', {}));
    save(entry('newer', { status: 'disputed', validFrom: later }));
    save(entry('older', { status: 'disputed', validFrom: '2026-09-01T00:00:00.000Z' }));
    save(entry('repeat', { status: 'disputed', validFrom: later, text: 'text NEWER' }));
    save(entry('touched', { status: 'disputed', validFrom: later, edited: true }));
    save(entry('stated', { semanticKey: 'pm', category: 'decision', verification: 'user' }));
    save(entry('report', { semanticKey: 'pm', category: 'decision', status: 'disputed', validFrom: later }));
    save(entry('kept', { semanticKey: 'rule', pinned: true }));
    save(entry('beside', { semanticKey: 'rule', status: 'disputed', validFrom: later }));
    return { store, engine, scope, root };
  }
  const status = (store: MemoryStore, scope: string, id: string): string | undefined =>
    store.readEntry(scope, id)?.status;

  it('releases only what the coexist rule accepts, changes no active memory and can be undone', async () => {
    const { store, scope, root } = await hidden();
    const untouched = ['active', 'stated', 'kept'].map((id) => payload(store, scope, id));
    expect(releaseHidden(store)).toEqual({ released: 1, kept: 4 });
    expect(status(store, scope, 'newer')).toBe('active');
    for (const id of ['older', 'repeat', 'touched', 'report', 'beside'])
      expect(status(store, scope, id)).toBe('disputed');
    expect(['active', 'stated', 'kept'].map((id) => payload(store, scope, id))).toEqual(untouched);
    // The released memory keeps its date, so listings stay in order; its earlier state is in the revisions.
    expect(store.readEntry(scope, 'newer')?.updatedAt).toBe('2026-10-01T00:00:00.000Z');
    expect(store.details(scope, 'newer').revisions[0].status).toBe('disputed');
    const log = JSON.parse(fs.readFileSync(path.join(root, 'data/knowledge/migrations/coexist-v1.json'), 'utf8'));
    expect(log.released).toEqual([{ scope, id: 'newer', revision: 1 }]);
    expect(restoreHidden(store)).toEqual({ restored: 1, skipped: 0 });
    expect(status(store, scope, 'newer')).toBe('disputed');
    expect(restoreHidden(store)).toEqual({ restored: 0, skipped: 0 });
  });

  it('does not undo a released memory the user changed afterwards', async () => {
    const { store, scope } = await hidden();
    releaseHidden(store);
    const released = store.readEntry(scope, 'newer')!;
    await store.edit(scope, 'newer', released.revision, { text: 'The user corrected this' }, true);
    expect(restoreHidden(store)).toEqual({ restored: 0, skipped: 1 });
    expect(status(store, scope, 'newer')).toBe('active');
  });

  it('runs once with the background worker and requeues batches the old validation rejected', async () => {
    const { store, engine, scope } = await hidden();
    store.database
      .prepare('INSERT INTO memory_jobs(scope,id,hash,state,attempts,retry_at,error) VALUES(?,?,?,?,?,?,?)')
      .run(scope, 'gone', '', 'failed', 3, 0, 'Extracted memory has invalid provenance or replacement evidence.');
    await engine.runOnce(scope, async () => ({ facts: [] }));
    expect(status(store, scope, 'newer')).toBe('active');
    expect(
      store.database.prepare('SELECT state,attempts FROM memory_jobs WHERE scope=? AND id=?').get(scope, 'gone')
    ).toMatchObject({ state: 'queued', attempts: 0 });
    store.saveEntry(scope, entry('after', { status: 'disputed', validFrom: '2026-10-09T00:00:00.000Z' }));
    await new MemoryIntelligence(store).runOnce(scope, async () => ({ facts: [] }));
    expect(status(store, scope, 'after')).toBe('disputed');
  });
});

describe('extraction keeps what it can support', () => {
  it('drops an unsupported fact and a fabricated replacement instead of the whole batch', async () => {
    const { store, scope, other } = await fixture();
    const here = await store.remember(scope, { title: 'Here', text: 'said here', kind: 'request' });
    const elsewhere = await store.remember(other, { title: 'Elsewhere', text: 'said elsewhere', kind: 'request' });
    const fact = (sourceId: string, supersedes: string[] = []): MemoryFact => ({
      title: 'Port',
      text: 'The port is 3000',
      category: 'fact',
      key: 'app.port',
      sourceIds: [sourceId],
      supersedes,
    });
    const kept = validateFacts({ facts: [fact(here.id, ['fabricated-id']), fact(elsewhere.id)] }, [here], []);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ sourceIds: [here.id], supersedes: [] });
    // Nothing usable at all is still an error, so the batch is retried rather than archived empty.
    expect(() => validateFacts({ facts: [fact(elsewhere.id)] }, [here], [])).toThrow('provenance');
    expect(validateFacts({ facts: [] }, [here], [])).toEqual([]);
  });
});

describe('what an agent saves and reads', () => {
  it('keeps one copy of a repeated fact and updates a subject saved with a key', async () => {
    const { store, scope } = await fixture();
    const first = await store.rememberFact(scope, { title: 'Rule', text: 'Delete temp files when done' });
    const again = await store.rememberFact(scope, { title: 'Rule (again)', text: 'Delete temp files when done' });
    expect(again.id).toBe(first.id);
    const keyed = await store.rememberFact(scope, { title: 'Temp rule', text: 'v1', key: 'rules.temp' });
    const updated = await store.rememberFact(scope, { title: 'Temp rule', text: 'v2', key: 'rules.temp' });
    expect(updated.id).toBe(keyed.id);
    expect(updated).toMatchObject({ text: 'v2', revision: 2, semanticKey: 'rules.temp' });
    expect(store.details(scope, keyed.id).revisions[0].text).toBe('v1');
    expect(store.view(scope).entries).toHaveLength(2);
  });

  it('lists the decisions the user stated at the start of a conversation only', async () => {
    const { store, engine, scope } = await fixture();
    await learn(store, engine, scope, {
      said: 'Always answer in Chinese',
      fact: 'Answer in Chinese',
      title: 'Reply language',
      category: 'preference',
    });
    const first = store.context(scope, 'unrelated question about colours', 'chat-core');
    expect(first).toContain('Decisions and preferences the user stated in this project');
    expect(first).toContain('- Reply language (');
    expect(store.context(scope, 'unrelated question about colours', 'chat-core')).not.toContain('- Reply language (');
  });

  it('names the sections of notes that do not fit', async () => {
    const { store, scope } = await fixture();
    const notes = '# Project\n' + 'intro line\n'.repeat(200) + '## Build rules\nrun the full build\n## Release steps\n';
    await store.saveNotes(scope, notes, store.view(scope).notesHash);
    const block = store.context(scope, 'anything');
    expect(block).toContain('Sections of the full notes');
    expect(block).toContain('Project | Build rules | Release steps');
    expect(block).toContain(path.join('projects', scope, 'notes.md'));
    const shown = block.slice(block.indexOf('Project notes'), block.indexOf('Workbarn map'));
    expect(shown.length).toBeLessThan(1900);
  });

  it('finds what was said in an archived conversation and reads around it', async () => {
    const { store, engine, scope, other, root } = await fixture();
    const said = await store.remember(scope, {
      title: 'Question',
      text: 'Where is the ZEBRA_LEDGER_55 export kept?',
      kind: 'request',
      conversationId: 'chat-9',
      messageId: 'm2',
    });
    await engine.runOnce(scope, async () => ({ facts: [] }));
    expect(store.readEntry(scope, said.id)?.status).toBe('archived');
    expect(store.searchShared(other, 'ZEBRA_LEDGER_55', 20)).toHaveLength(0);
    expect(store.searchShared(other, 'ZEBRA_LEDGER_55', 20, true).map((item) => item.id)).toContain(said.id);
    const record = path.join(root, 'data/records', scope, 'chat-9.json');
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(
      record,
      JSON.stringify({
        id: 'chat-9',
        name: 'Ledger chat',
        provider: 'claude',
        messages: [
          { id: 'm1', type: 'text', position: 'right', createdAt: 1760000000000, content: { content: 'hello' } },
          { id: 'm2', type: 'text', position: 'right', createdAt: 1760000001000, content: { content: said.text } },
          { id: 'm3', type: 'tool_call', position: 'left', createdAt: 1760000002000, content: { name: 'search' } },
          { id: 't1', type: 'thinking', position: 'left', createdAt: 1760000002500, content: 'private reasoning' },
          { id: 'm4', type: 'text', position: 'left', createdAt: 1760000003000, content: { content: 'In D:\\out' } },
          { id: 'm5', type: 'text', position: 'left', hidden: true, createdAt: 1760000004000, content: 'internal' },
        ],
      })
    );
    const window = store.conversationWindow(other, 'chat-9', { messageId: 'm2', before: 1, after: 2 }) as {
      scope: string;
      total: number;
      messages: { id: string; role: string; text: string; at: string; toolsBefore?: string[] }[];
    };
    expect(window.scope).toBe(scope);
    expect(window.total).toBe(3);
    // Only what was said: a tool call is a name on the reply that followed it, and thinking is left out.
    expect(window.messages.map((message) => message.id)).toEqual(['m1', 'm2', 'm4']);
    expect(window.messages[2]).toMatchObject({ role: 'assistant', text: 'In D:\\out', toolsBefore: ['search'] });
    expect(JSON.stringify(window)).not.toContain('private reasoning');
    expect(window.messages[0].at).toBe(new Date(1760000000000).toISOString());
    expect(() => store.conversationWindow(other, 'chat-9', { messageId: 'nope' })).toThrow('not in the conversation');
    await store.setPrivate(scope, true);
    expect(() => store.conversationWindow(other, 'chat-9')).toThrow('not found');
    expect(() => store.conversationWindow(other, 'chat-9', { scope })).toThrow('private');
  });
});
