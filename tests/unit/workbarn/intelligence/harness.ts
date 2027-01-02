import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelRole } from '@process/services/workbarn/intelligence/config';
import { DEFAULT_CONFIG, type IntelConfig } from '@process/services/workbarn/intelligence/config';
import { IntelEngine } from '@process/services/workbarn/intelligence/engine';
import type { MailTools } from '@process/services/workbarn/intelligence/mail/sender';
import type { CollectResult } from '@process/services/workbarn/intelligence/sources/collect';
import type { RawItem } from '@process/services/workbarn/intelligence/sources/parse';
import { IntelStore } from '@process/services/workbarn/intelligence/store/IntelStore';
import { IntelReader } from '@process/services/workbarn/intelligence/store/reader';

export const ACCOUNT = 'me@example.com';

export const tempDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-intel-'));

/** Text long enough to count as a page, with one sentence in it that can be quoted. */
export const pageWith = (sentence: string): string => sentence + ' ' + `Background on ${sentence} `.repeat(12);

type Answer = (input: string) => unknown;

/** An engine on a real database with a clock, model, web and mailbox under the test's control. */
export class Harness {
  readonly dir = tempDir();
  readonly platformData = path.join(this.dir, 'platform');
  readonly store = new IntelStore(this.dir);
  now = new Date('2026-12-30T18:00:00Z');
  config: IntelConfig = {
    ...DEFAULT_CONFIG,
    mailAccount: ACCOUNT,
    profile: 'Works in dentistry.',
    // Tests that are about the deeper analysis turn it on.
    limits: { ...DEFAULT_CONFIG.limits, outlook: 0 },
  };
  calls: { role: ModelRole; input: string; instructions: string }[] = [];
  answers: Partial<Record<ModelRole, Answer>> = {};
  pages = new Map<string, string>();
  incoming: RawItem[] = [];
  collected: Partial<CollectResult> = {};
  sent: { subject: string; html: string; draft: string }[] = [];
  drafts = new Map<string, { subject: string; html: string }>();
  /** What the mailbox does with the next sends: 'ok', 'lost' (sent, but the answer never comes) or an error text. */
  mailbox: string[] = [];
  version = '1.1.0';
  connections = 0;
  readonly engine: IntelEngine;
  constructor() {
    fs.mkdirSync(this.platformData);
    this.engine = new IntelEngine({
      store: this.store,
      reader: () => IntelReader.open(this.dir)!,
      config: () => this.config,
      collect: async () => {
        const items = this.incoming.splice(0);
        let fresh = 0;
        for (const item of items)
          if (
            this.store.addArticle('openai', item, {
              now: this.now.toISOString(),
              via: 'poll',
              state: 'new',
              delayedMinutes: this.delayed,
            }) === 'new'
          )
            fresh++;
        return { fetched: 1, fresh, failed: 0, offline: false, ...this.collected };
      },
      model: async (role, instructions, input) => {
        this.calls.push({ role, input, instructions });
        const answer = this.answers[role];
        if (!answer) throw new Error('No answer for ' + role);
        return { value: answer(input), input: 100, output: 10 };
      },
      open: async (url) => {
        const text = this.pages.get(url);
        return text ? { url, title: 'Page', text } : null;
      },
      openFiling: async () => '',
      openMail: async () => this.connect(),
      platformData: this.platformData,
      now: () => this.now,
      log: () => undefined,
    });
  }
  delayed = 0;
  private connect(): MailTools {
    this.connections++;
    return {
      version: this.version,
      close: async () => undefined,
      call: async (tool, args) => {
        if (tool === 'gmail_create_draft') {
          const id = 'r' + (this.drafts.size + 1);
          this.drafts.set(id, { subject: String(args.subject), html: String(args.html) });
          return { text: `Draft created (draft_id: ${id}, HTML).`, isError: false };
        }
        if (tool === 'gmail_search') {
          const ref = /"([^"]+)"/.exec(String(args.query))![1];
          const hit = this.sent.find((mail) => mail.subject.includes(ref));
          return { text: hit ? 'subject: ' + hit.subject : 'No messages matched.', isError: false };
        }
        const draft = String(args.draft_id);
        const outcome = this.mailbox.shift() ?? 'ok';
        if (outcome !== 'ok' && outcome !== 'lost') return { text: outcome, isError: true };
        if (this.sent.some((mail) => mail.draft === draft)) return { text: 'Gmail API 404: not found', isError: true };
        const mail = this.drafts.get(draft)!;
        this.sent.push({ ...mail, draft });
        this.log(mail.subject);
        if (outcome === 'lost') throw new Error('Request timed out');
        return { text: 'Sent without a confirmation dialog', isError: false };
      },
    };
  }
  /** Adds one line to the gate's log, as every send without confirmation does. */
  log(subject: string, at = this.now): void {
    fs.appendFileSync(
      path.join(this.platformData, 'gmail-auto-send.log'),
      JSON.stringify({ at: at.toISOString(), account: ACCOUNT, subject }) + '\n'
    );
  }
  allow(patch: Record<string, unknown> = {}): void {
    fs.writeFileSync(
      path.join(this.platformData, 'gmail-auto-send-rules.json'),
      JSON.stringify([
        {
          account: ACCOUNT,
          subjectPrefix: '[Intelligence]',
          sender: 'intelligence',
          reservedPrefix: '[Intelligence] 每日总结',
          expires: '2027-03-30T00:00:00Z',
          dailyLimit: 15,
          ...patch,
        },
      ])
    );
  }
  later(minutes: number): void {
    this.now = new Date(this.now.getTime() + minutes * 60_000);
  }
  reader<T>(work: (reader: IntelReader) => T): T {
    const reader = IntelReader.open(this.dir)!;
    try {
      return work(reader);
    } finally {
      reader.close();
    }
  }
  dispose(): void {
    this.store.close();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

export const item = (url: string, title: string, excerpt = title): RawItem => ({
  url,
  title,
  excerpt,
  publishedAt: '2026-12-30T17:50:00.000Z',
});

/** One sorted row as the small model returns it. */
export const row = (n: number, patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  n,
  category: 'ai',
  importance: 4,
  title: '事件' + n,
  summary: '摘要' + n,
  take: '看法' + n,
  impact: '影响' + n,
  event: 'new-' + n,
  adds_fact: true,
  direct: false,
  ...patch,
});

/** An analysis answer that quotes `quote` from S1. */
export const judged = (quote: string, patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  title: '标题',
  summary: '摘要',
  facts: [{ text: '事实一', support: [{ source: 'S1', quote }] }],
  analysis: '分析',
  impact: '影响',
  relevance: '与你有关',
  importance: 4,
  confidence: 'high',
  direct: false,
  new_facts: true,
  corrects: false,
  what_changed: '有新数字',
  change_sources: ['S1'],
  symbols: ['NVDA'],
  industries: ['人工智能'],
  ...patch,
});
