import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import {
  actionSentences,
  criticalTokens,
  MailMemory,
  measure,
  redactSecrets,
  threadKey,
  type Compress,
  type MailCompression,
} from '@/process/services/workbarn/memory/mailMemory';
import type { InboxMessageDetail, InboxProvider } from '@/common/platformTypes';

const BODY = [
  'Hi team,',
  'Following up on purchase order PO-55821 (invoice INV-2026-0912, total $12,480.00).',
  'Our Dallas warehouse had a resin shortage, so the 400 aligner trays will ship on Friday, Oct 30 instead of Oct 26.',
  'As a make-good we will waive the $350 expedited freight fee and ship overnight to your Irvine office.',
  'Could you please confirm by Thursday 5pm PT whether partial delivery of 200 trays on Wednesday works for you?',
  'You can reach me at +1 (214) 555-0147.',
  'Tracking will be posted at https://supplier.example/track/55821 once shipped.',
  'Best, Maria Lopez',
].join('\n');

const full = (): MailCompression => ({
  summary:
    'Maria Lopez from the supplier says purchase order PO-55821 (invoice INV-2026-0912, $12,480.00) for 400 aligner trays is delayed by a resin shortage at the Dallas warehouse. The trays now ship on Friday, Oct 30 instead of Oct 26, overnight to the Irvine office, and the $350 expedited freight fee is waived.',
  what_happened: 'Resin shortage in Dallas delayed shipment from Oct 26 to Oct 30.',
  category: 'shipping',
  location: 'Dallas warehouse; Irvine office',
  people: [
    { name: 'Maria Lopez', email: 'orders@supplier.example', role: 'Account Manager' },
    { name: 'Demo', email: 'demo@company.example', role: 'buyer' },
  ],
  dates: [
    { value: 'Oct 30', meaning: 'new ship date' },
    { value: 'Oct 26', meaning: 'original ship date' },
  ],
  amounts: [
    { value: '$12,480.00', meaning: 'invoice total' },
    { value: '$350', meaning: 'waived freight fee' },
  ],
  identifiers: [
    { value: 'PO-55821', meaning: 'purchase order' },
    { value: 'INV-2026-0912', meaning: 'invoice' },
    { value: '+1 (214) 555-0147', meaning: 'Maria Lopez phone' },
  ],
  action_items: [
    {
      who: 'team',
      what: 'Please confirm whether partial delivery of 200 trays on Wednesday works',
      due: 'Thursday 5pm PT',
    },
  ],
  decisions: ['Freight fee waived'],
  questions: ['Does partial delivery work?'],
  solution: 'Ship overnight to Irvine and waive the fee.',
  related_context: '',
  attachments_links: ['https://supplier.example/track/55821'],
  key_quotes: [],
});

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function fixture(
  compress: Compress,
  options: { body?: string; random?: number; ad?: boolean } = {}
): { mail: MailMemory; store: MemoryStore; root: string; calls: string[] } {
  const reports = path.join(process.cwd(), 'reports');
  fs.mkdirSync(reports, { recursive: true });
  const root = fs.mkdtempSync(path.join(reports, 'mail-memory-'));
  const store = new MemoryStore(root);
  stores.push(store);
  const calls: string[] = [];
  const detail = (key: string): InboxMessageDetail & { provider: InboxProvider; account: string } => ({
    key,
    from: 'Maria Lopez <orders@supplier.example>',
    to: ['demo@company.example'],
    cc: [],
    subject: 'Re: PO 55821 - delayed shipment',
    receivedAt: '2026-10-27T23:20:00.000Z',
    body: options.body ?? BODY,
    truncated: false,
    provider: 'gmail',
    account: 'demo@company.example',
  });
  const mail = new MailMemory(store, {
    read: async (key) => (options.ad ? null : detail(key)),
    compress: async (instructions, input, schema) => {
      calls.push(instructions);
      return compress(instructions, input, schema);
    },
    seal: async (data) => Buffer.concat([Buffer.from('sealed:'), data]),
    now: () => new Date('2026-10-28T00:00:00Z'),
    random: () => options.random ?? 0.99,
  });
  return { mail, store, root, calls };
}

describe('mail memory metrics', () => {
  it('finds amounts, dates, identifiers, phones and links', () => {
    const tokens = criticalTokens(BODY);
    for (const expected of ['PO-55821', 'INV-2026-0912', '$12,480.00', '$350', 'Oct 30', 'Oct 26', '5pm'])
      expect(tokens).toContain(expected);
    expect(tokens.some((token) => token.includes('555-0147'))).toBe(true);
    expect(tokens).toContain('https://supplier.example/track/55821');
  });

  it('finds requests and deadlines', () => {
    expect(actionSentences(BODY)).toEqual([expect.stringContaining('Could you please confirm by Thursday 5pm PT')]);
  });

  it('reports exactly what a record dropped', () => {
    const checks = measure(BODY, 'PO-55821 delayed; total $12,480.00');
    expect(checks.criticalRecall).toBeLessThan(1);
    expect(checks.criticalMissing).toContain('INV-2026-0912');
    expect(checks.actionRecall).toBe(0);
  });

  it('removes verification codes and sign-in links before storage', () => {
    const text = redactSecrets(
      'Your verification code is 482913. 验证码：557311 Reset here: https://x.example/reset?token=abc Keep https://x.example/track/1'
    );
    expect(text).not.toMatch(/482913|557311|token=abc/);
    expect(text).toContain('https://x.example/track/1');
  });

  it('groups replies into one thread', () => {
    expect(threadKey('a@x', 'Re: Fwd: PO 55821')).toBe(threadKey('a@x', 'PO 55821'));
  });
});

describe('mail memory ingestion', () => {
  it('files a detailed record with its thread and contacts, keeps the original sealed, and skips repeats', async () => {
    const { mail, store, root, calls } = fixture(async () => full());
    const record = await mail.ingest('gmail-demo:m1');
    expect(record?.metrics).toMatchObject({ criticalRecall: 1, actionRecall: 1, attempts: 1, passed: true });
    expect(record?.metrics.ratio).toBeGreaterThan(0);
    const entries = store.entries('mail', '', 0, 50);
    const stored = entries.find((row) => row.kind === 'mail');
    expect(stored?.text).toContain('Location: Dallas warehouse; Irvine office');
    expect(stored?.text).toContain('Solution: Ship overnight');
    expect(stored?.text).toContain('Category: shipping');
    expect(entries.find((row) => row.kind === 'mail-thread')?.text).toContain('Open items:');
    // The mailbox owner is not a contact; the sender is.
    const contacts = entries.filter((row) => row.kind === 'contact');
    expect(contacts.map((row) => row.title)).toEqual(['Contact: Maria Lopez <orders@supplier.example>']);
    const original = fs.readFileSync(path.join(store.base, 'mail', 'originals', stored!.id + '.bin'));
    expect(original.subarray(0, 7).toString()).toBe('sealed:');
    expect(zlib.gunzipSync(original.subarray(7)).toString()).toContain('PO-55821');
    // Same body again: nothing to do, no model call.
    expect(await mail.ingest('gmail-demo:m1')).toBeNull();
    expect(calls).toHaveLength(1);
    // Every project can find it: its block points at the mail by title, the text is one search away.
    const project = await store.register(fs.mkdtempSync(path.join(root, 'p-')));
    const block = store.context(project.id, 'when does PO-55821 ship');
    expect(block).toContain('Elsewhere (other projects, mail)');
    expect(block).toContain('[Mail]');
    expect(block).not.toContain('Oct 30');
    expect(store.searchShared(project.id, 'when does PO-55821 ship').some((row) => row.text.includes('Oct 30'))).toBe(
      true
    );
  });

  it('retries once with the dropped items, then keeps what is still missing word for word', async () => {
    const lossy = {
      ...full(),
      identifiers: [],
      summary: 'The supplier order is delayed to Oct 30 because of a shortage.',
    };
    const { mail, calls } = fixture(async () => lossy);
    const record = await mail.ingest('gmail-demo:m2');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('INV-2026-0912');
    expect(record?.metrics.attempts).toBe(2);
    expect(record?.keptVerbatim).toContain('INV-2026-0912');
    expect(record?.metrics.criticalRecall).toBe(1);
  });

  it('runs the sampled question check', async () => {
    const { mail, calls } = fixture(
      async (instructions) => {
        if (instructions.startsWith('Write 3')) return { items: [{ question: 'New ship date?', answer: 'Oct 30' }] };
        if (instructions.startsWith('Answer each')) return { answers: [{ answer: 'Oct 30', matches: true }] };
        return full();
      },
      { random: 0 }
    );
    const record = await mail.ingest('gmail-demo:m3');
    expect(calls).toHaveLength(3);
    expect(record?.metrics.qa).toEqual({ asked: 1, correct: 1 });
  });

  it('compares the summary and what happened, not the header lines, with the email body', async () => {
    const { mail } = fixture(async () => full());
    const seen: string[][] = [];
    (mail as unknown as { deps: { embed: (texts: string[]) => Promise<number[][]> } }).deps.embed = async (texts) => {
      seen.push(texts);
      return [
        [1, 0],
        [0.6, 0.8],
        [0.8, 0.6],
      ];
    };
    const record = await mail.ingest('gmail-demo:m4');
    expect(record?.metrics.similarity).toBe(0.8);
    expect(seen[0][0]).toBe(BODY);
    expect(seen[0][1].startsWith('Maria Lopez from the supplier')).toBe(true);
    expect(seen[0][2]).toContain('Resin shortage');
  });

  it('never stores ads', async () => {
    const { mail, store, calls } = fixture(async () => full(), { ad: true });
    expect(await mail.ingest('gmail-demo:ad')).toBeNull();
    expect(calls).toHaveLength(0);
    expect(store.entries('mail', '', 0, 10)).toHaveLength(0);
  });

  it('finds emails agents read through Claude and Codex tool calls', () => {
    const { mail, root } = fixture(async () => full());
    const file = path.join(root, 'workbarn.db');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE messages (id TEXT, type TEXT, content TEXT, created_at INTEGER)');
    const insert = db.prepare('INSERT INTO messages VALUES (?,?,?,?)');
    const now = new Date('2026-10-28T00:00:00Z').getTime();
    insert.run(
      '1',
      'tool_call',
      JSON.stringify({ name: 'mcp__gmail-demo__gmail_read', args: { message_id: 'g1' } }),
      now - 5
    );
    insert.run(
      '2',
      'tool_call',
      JSON.stringify({
        name: 'mcpToolCall',
        args: { server: 'outlook-work', tool: 'read-mail-text', arguments: { messageIds: ['o1', 'o2'] } },
      }),
      now - 4
    );
    insert.run(
      '3',
      'tool_call',
      JSON.stringify({ name: 'mcp__other__gmail_read', args: { message_id: 'x' } }),
      now - 3
    );
    db.close();
    expect(mail.scanAgentReads(file, ['gmail-demo', 'outlook-work']).toSorted()).toEqual([
      'gmail-demo:g1',
      'outlook-work:o1',
      'outlook-work:o2',
    ]);
    // The cursor moved on: nothing new the second time.
    expect(mail.scanAgentReads(file, ['gmail-demo', 'outlook-work'])).toEqual([]);
  });
});
