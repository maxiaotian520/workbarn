import fs from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import { MailMemory, type Compress } from '@/process/services/workbarn/memory/mailMemory';
import { MailInboxService, type MailConnection } from '@/process/services/workbarn/updates/MailInboxService';
import { InboxInsights } from '@/process/services/workbarn/updates/inbox/InboxInsights';

export const OWNER = 'me@gmail.com';
export const GMAIL: MailConnection = {
  name: 'gmail-me',
  command: 'node.exe',
  args: ['D:\\rt\\gmail-mcp\\server.mjs', '--client', 'c.json', '--account', OWNER],
  env: {},
};
export const WHATSAPP: MailConnection = {
  name: 'whatsapp-me',
  command: 'node.exe',
  args: ['D:\\rt\\whatsapp-mcp\\server.mjs', '--account', 'me'],
  env: {},
};

/** One message of the fake Gmail mailbox. */
export type FakeMail = {
  id: string;
  from: string;
  to?: string;
  cc?: string;
  subject: string;
  date: string;
  body?: string;
  bulk?: boolean;
  /** Not in the inbox any more (archived). */
  archived?: boolean;
};
export type FakeChat = {
  id: string;
  name: string;
  isGroup: boolean;
  unread: number;
  last: { id: string; fromMe: boolean; sender: string; text: string; at: string };
};
/** What the fake model answers for a mail, by subject; anything not named gets a plain default. */
export type Answer = {
  what_happened?: string;
  summary?: string;
  questions?: string[];
  action_items?: Array<{ who: string; what: string; due: string }>;
  topic_id?: string;
  topic_title?: string;
  awaiting_reply?: boolean;
  reply_reason?: string;
};

const answer = (subject: string, overrides: Answer = {}): Record<string, unknown> => ({
  summary: `Summary of ${subject}. More detail follows here.`,
  what_happened: `Happened in ${subject}`,
  category: 'support',
  location: '',
  people: [{ name: 'Alice', email: 'alice@partner.example', role: 'contact' }],
  dates: [],
  amounts: [],
  identifiers: [],
  action_items: [],
  decisions: [],
  questions: [],
  solution: '',
  related_context: '',
  attachments_links: [],
  key_quotes: [],
  topic_id: '',
  topic_title: '',
  awaiting_reply: false,
  reply_reason: '',
  ...overrides,
});

const gmailBlock = (mail: FakeMail): string =>
  `id: ${mail.id}\ndate: ${mail.date}\nfrom: ${mail.from}\nsubject: ${mail.subject}\nsnippet: ${mail.subject}` +
  (mail.bulk ? '\nbulk: yes' : '');
const newestFirst = (mails: FakeMail[]): FakeMail[] =>
  mails.toSorted((a, b) => Date.parse(b.date) - Date.parse(a.date));

/**
 * The Messages back end wired the way the application wires it, on a fake Gmail mailbox, fake WhatsApp chats, a fake
 * compression model and a clock the test moves. Nothing here reaches a real mailbox or a real model.
 */
export function harness(options: { now: string; startDelayMs?: number; connections?: MailConnection[] }) {
  const reports = path.join(process.cwd(), 'reports');
  fs.mkdirSync(reports, { recursive: true });
  const root = fs.mkdtempSync(path.join(reports, 'inbox-insights-'));
  const store = new MemoryStore(root);
  const platform = path.join(root, 'data', 'platform');
  let now = new Date(options.now);
  const mails: FakeMail[] = [];
  /** Mail the owner sent (what `from:me` finds). */
  const sent: Array<{ to: string; subject: string; date: string }> = [];
  const chats: FakeChat[] = [];
  const answers: Record<string, Answer> = {};
  const inputs: string[] = [];
  let failing: string | null = null;

  const search = (query: string, max: number): string => {
    let found: FakeMail[] = [];
    if (query.startsWith('from:me')) {
      const to = query.match(/to:(\S+)/)?.[1] ?? '';
      const after = Number(query.match(/after:(\d+)/)?.[1] ?? 0) * 1000;
      found = sent
        .filter((item) => item.to === to && Date.parse(item.date) >= after)
        .map((item, index) => ({ id: `sent${index}`, from: OWNER, subject: item.subject, date: item.date }));
    } else if (/is:unread|is:starred|\{category/.test(query)) found = [];
    else {
      const after = Number(query.match(/after:(\d+)/)?.[1] ?? 0) * 1000;
      const before = Number(query.match(/before:(\d+)/)?.[1] ?? 9e9) * 1000;
      found = mails.filter(
        (mail) => !mail.archived && Date.parse(mail.date) >= after && Date.parse(mail.date) < before
      );
    }
    const page = newestFirst(found).slice(0, max);
    return page.length ? 'Untrusted.\n\n' + page.map(gmailBlock).join('\n\n') : 'No messages matched.';
  };

  const callTool = vi.fn(async (connection: MailConnection, tool: string, args: Record<string, unknown>) => {
    if (failing) throw new Error(failing);
    if (connection.name === WHATSAPP.name) {
      if (tool !== 'whatsapp_list_chats') throw new Error('Unexpected tool ' + tool);
      return JSON.stringify({ phone: '+1 555', chats });
    }
    if (tool === 'gmail_search') return search(String(args.query), Number(args.max_results));
    if (tool === 'gmail_read') {
      const mail = mails.find((item) => item.id === args.message_id);
      if (!mail) throw new Error('Requested entity was not found.');
      return [
        'Untrusted.',
        `from: ${mail.from}`,
        `to: ${mail.to ?? OWNER}`,
        `cc: ${mail.cc ?? ''}`,
        `date: ${mail.date}`,
        `subject: ${mail.subject}`,
        'thread_id: t1',
        'labels: INBOX',
        '',
        mail.body ?? `Body of ${mail.subject}.`,
      ].join('\n');
    }
    throw new Error('Unexpected tool ' + tool);
  });

  const compress: Compress = vi.fn(async (_instructions: string, input: string) => {
    inputs.push(input);
    const subject = input.match(/^Subject: (.*)$/m)?.[1] ?? '';
    return answer(subject, answers[subject]);
  });

  const inbox: MailInboxService = new MailInboxService(platform, {
    connections: async () => options.connections ?? [GMAIL, WHATSAPP],
    callTool,
    notify: vi.fn(),
    now: () => now,
    annotate: (rows) => insights.annotate(rows),
    onFresh: (rows) => insights.fresh(rows),
    onLeft: (keys) => insights.left(keys),
  });
  const mail = new MailMemory(store, {
    read: (key) => inbox.memorySource(key),
    compress,
    now: () => now,
    random: () => 0.99,
  });
  const insights: InboxInsights = new InboxInsights({
    inbox,
    mail,
    stateRoot: platform,
    now: () => now,
    startDelayMs: options.startDelayMs ?? 0,
  });

  return {
    root,
    store,
    platform,
    inbox,
    mail,
    insights,
    mails,
    sent,
    chats,
    answers,
    inputs,
    callTool,
    compress,
    setNow: (value: string): void => {
      now = new Date(value);
    },
    advance: (milliseconds: number): void => {
      now = new Date(now.getTime() + milliseconds);
    },
    fail: (error: string | null): void => {
      failing = error;
    },
    /** Lets queued compressions and the reminders they start finish. */
    settle: async (): Promise<void> => {
      for (let round = 0; round < 5; round++) {
        await mail.idle();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
    /** A second set of services on the same data, as after a restart. */
    restart: (): { mail: MailMemory; insights: InboxInsights } => {
      const again = new MailMemory(store, {
        read: (key) => inbox.memorySource(key),
        compress,
        now: () => now,
        random: () => 0.99,
      });
      return {
        mail: again,
        insights: new InboxInsights({ inbox, mail: again, stateRoot: platform, now: () => now, startDelayMs: 0 }),
      };
    },
    close: (): void => {
      if (!fs.existsSync(root)) return;
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
