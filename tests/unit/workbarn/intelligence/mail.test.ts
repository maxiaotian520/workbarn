import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { atWallTime, lastReport, nextReport } from '@process/services/workbarn/intelligence/clock';
import { flashMail } from '@process/services/workbarn/intelligence/mail/render';
import { supportsUnattended } from '@process/services/workbarn/intelligence/mail/sender';
import { Harness, item, judged, pageWith, row } from './harness';
import { writeReport, type DailyEvent } from '@process/services/workbarn/intelligence/analysis/daily';
import { version } from './intelligenceFixtures';

const FACT = 'The company released the model today.';
let h: Harness;
beforeEach(() => {
  h = new Harness();
  h.allow();
  h.store.setMeta('collecting_since', '2026-12-30T05:00:00.000Z');
  h.answers.search = () => ({ pages: [] });
  h.answers.analysis = () => judged(FACT);
});
afterEach(() => h.dispose());

let serial = 0;
/** Another major event arrives and is worked off. */
async function event(): Promise<void> {
  const url = `https://openai.com/n${++serial}`;
  h.pages.set(url, pageWith(FACT));
  h.incoming = [item(url, `Headline number ${serial} of the day`)];
  h.answers.triage = () => ({ items: [row(1)] });
  h.later(20);
  await h.engine.tick();
}
const mails = (): { key: string; state: string; error: string }[] =>
  h.store.all('SELECT key, state, error FROM mails ORDER BY created_at');

describe('the permission', () => {
  it('without a rule, or after it ended, nothing is even drafted', async () => {
    h.allow({ sender: undefined });
    await event();
    expect(mails()).toMatchObject([{ state: 'held', error: 'no permission' }]);
    h.allow({ expires: '2026-12-01T00:00:00Z' });
    await event();
    expect(mails()[1]).toMatchObject({ state: 'held', error: 'permission ended' });
    expect(h.connections).toBe(0);
  });

  it('counts the sends of everybody on the account and keeps one place for the evening report', async () => {
    for (let sent = 0; sent < 13; sent++) h.log('another approved report');
    await event();
    expect(h.sent).toHaveLength(1);
    await event();
    expect(h.sent).toHaveLength(1);
    expect(mails()[1]).toMatchObject({ state: 'held', error: 'daily limit' });
    // On the page it is there all the same.
    expect(h.reader((reader) => reader.feed({})).total).toBe(2);
    const { permission } = h.reader((reader) => reader.status(h.config, h.platformData, h.now));
    expect(permission).toMatchObject({ sentToday: 14, flashLeft: 0, dailyLimit: 15, active: true });
  });

  it('never uses a connector that would open a dialog', async () => {
    h.version = '1.0.0';
    await event();
    expect(h.drafts.size).toBe(0);
    expect(mails()[0].state).toBe('failed');
    expect(['1.1.0', '2.0.0'].map(supportsUnattended)).toEqual([true, true]);
    expect(['', '1.0.9', 'x'].map(supportsUnattended)).toEqual([false, false, false]);
  });

  it('takes a refusal of the gate as final', async () => {
    h.mailbox = ['Not sent: the rule has expired.'];
    await event();
    expect(mails()[0]).toMatchObject({ state: 'held', error: 'Not sent: the rule has expired.' });
    h.later(120);
    await h.engine.tick();
    expect(h.sent).toHaveLength(0);
  });
});

describe('never twice', () => {
  it('looks the mail up when the answer was lost', async () => {
    h.mailbox = ['lost'];
    await event();
    expect(mails()[0].state).toBe('sending');
    h.later(10);
    await h.engine.tick();
    expect(mails()[0].state).toBe('sent');
    expect(h.sent).toHaveLength(1);
  });

  it('tries the same draft again after an error, and does not make another', async () => {
    h.mailbox = ['Gmail API 500: backend error', 'ok'];
    await event();
    expect(h.sent).toHaveLength(0);
    h.later(10);
    await h.engine.tick();
    expect(h.sent).toHaveLength(1);
    expect(h.drafts.size).toBe(1);
  });

  it('gives up on a flash report after six hours: it is no news any more', async () => {
    h.mailbox = Array(50).fill('Gmail sign-in expired');
    await event();
    for (let hour = 0; hour < 8; hour++) {
      h.later(60);
      if (h.now.getTime() > Date.parse('2026-12-31T03:30:00Z')) break;
      await h.engine.tick();
    }
    expect(mails()[0].state).toBe('held');
    expect(mails()[0].error).toContain('expired');
  });

  it('old events are not mailed when a mail account is set up later', async () => {
    h.config.mailAccount = '';
    await event();
    h.later(60 * 7);
    h.config.mailAccount = 'me@example.com';
    h.store.setMeta('next_run', '2027-01-01T00:00:00Z');
    await h.engine.sendMail();
    expect(mails()).toEqual([]);
  });
});

describe('the evening report', () => {
  it('keeps a quiet research signal among the candidates on a busy news day', async () => {
    const events: DailyEvent[] = Array.from({ length: 45 }, (_, n) => ({
      id: String(n),
      category: 'world',
      version: version(1, { title: 'General headline ' + n }),
      known: false,
      sources: [],
    }));
    events.push({
      id: 'research',
      category: 'science',
      version: version(1, { title: 'A quiet quantum measurement', importance: 3, status: 'single' }),
      known: false,
      sources: [],
    });
    let input = '';
    const { body } = await writeReport(
      async (_role, _instructions, text) => {
        input = text;
        return { input: 1, output: 1, value: { headline: 'Summary', items: [{ event: 'E1' }] } };
      },
      events,
      ''
    );
    expect(input).toContain('A quiet quantum measurement');
    expect(input.match(/\| importance /g)).toHaveLength(40);
    expect(body.items).toHaveLength(1);
  });

  const EIGHT = '2026-12-31T04:00:00.000Z'; // 20:00 in Los Angeles
  it('knows eight in the evening through both clock changes', () => {
    const zone = 'America/Los_Angeles';
    expect(atWallTime('2026-12-30', '20:00', zone).toISOString()).toBe(EIGHT);
    expect(atWallTime('2026-07-01', '20:00', zone).toISOString()).toBe('2026-07-02T03:00:00.000Z');
    expect(nextReport(new Date('2026-03-08T04:30:00Z'), '20:00', zone).toISOString()).toBe('2026-03-09T03:00:00.000Z');
    expect(nextReport(new Date('2026-11-01T03:30:00Z'), '20:00', zone).toISOString()).toBe('2026-11-02T04:00:00.000Z');
    expect(lastReport(new Date('2026-12-31T03:59:59Z'), '20:00', zone).day).toBe('2026-12-29');
    expect(lastReport(new Date(EIGHT), '20:00', zone).day).toBe('2026-12-30');
  });

  const ready = async (at: string): Promise<void> => {
    h.store.setMeta('collecting_since', '2026-12-30T10:00:00.000Z');
    h.now = new Date(at);
    h.store.setMeta('next_run', '2027-01-05T00:00:00Z');
    await h.engine.tick();
  };
  const written = (patch: object = {}): void => {
    h.answers.report = () => ({
      headline: '今天的重点',
      items: [],
      links: '',
      changes: '',
      relevance: '',
      tomorrow: [],
      ...patch,
    });
  };

  it('goes out once at eight, also on a day without news', async () => {
    written({ headline: '今天没有大事' });
    await ready('2026-12-31T03:59:30Z');
    expect(h.sent).toHaveLength(0);
    await ready(EIGHT);
    expect(h.sent[0].subject).toMatch(/^\[Intelligence\] 每日总结 2026-12-30 #IN/);
    h.later(1);
    await h.engine.tick();
    expect(h.sent).toHaveLength(1);
    const report = h.reader((reader) => reader.report('2026-12-30'))!;
    expect(report).toMatchObject({
      headline: '今天没有大事',
      writtenBy: 'model',
      delayedMinutes: 0,
      mail: { state: 'sent' },
    });
  });

  it('names only events that exist and takes their sources from the store', async () => {
    await event();
    written({
      items: [
        { event: 'E1', title: '重点', what: '发生了什么（E1）', why: '原因（E1，单一来源）' },
        { event: 'E7', title: '编的', what: 'x', why: 'y' },
      ],
    });
    await ready(EIGHT);
    const report = h.reader((reader) => reader.report('2026-12-30'))!;
    expect(report.items.map((entry) => entry.title)).toEqual(['重点']);
    expect(report.items[0]).toMatchObject({ what: '发生了什么', why: '原因（单一来源）' });
    expect(report.sources.map((source) => source.url)).toEqual([`https://openai.com/n${serial}`]);
  });

  it('uses the kept place when the flash reports used up theirs', async () => {
    written();
    for (let sent = 0; sent < 14; sent++) h.log('[Intelligence] 快讯', new Date('2026-12-30T20:00:00Z'));
    await ready(EIGHT);
    expect(h.sent).toHaveLength(1);
  });

  it('is sent late and says so, but not a day later', async () => {
    written();
    await ready('2026-12-31T09:00:00Z');
    expect(h.sent[0].html).toContain('迟到约 5 小时');
    expect(h.reader((reader) => reader.report('2026-12-30'))!.delayedMinutes).toBe(300);
    const other = new Harness();
    other.allow();
    other.store.setMeta('collecting_since', '2026-12-30T10:00:00.000Z');
    other.store.setMeta('next_run', '2027-01-05T00:00:00Z');
    other.now = new Date('2026-12-31T21:00:00Z');
    await other.engine.tick();
    expect(other.sent).toHaveLength(0);
    other.dispose();
  });

  it('is put together by the program when no model answers', async () => {
    await event();
    await ready(EIGHT);
    h.later(1);
    await h.engine.tick();
    expect(h.sent.filter((mail) => mail.subject.includes('每日总结'))).toHaveLength(0);
    h.later(1);
    await h.engine.tick();
    const report = h.reader((reader) => reader.report('2026-12-30'))!;
    expect(report.writtenBy).toBe('program');
    expect(report.items).toHaveLength(1);
    expect(h.sent.at(-1)!.html).toContain('模型当时不可用');
  });
});

describe('mail bodies', () => {
  it('escape everything from outside and link only web addresses', () => {
    const { html, subject, text } = flashMail(
      [
        {
          category: 'ai',
          symbols: [],
          firstVisibleAt: '2026-12-30T18:00:00Z',
          firstMail: true,
          version: {
            version: 1,
            kind: 'new',
            visibleAt: '2026-12-30T18:00:00Z',
            analysedAt: null,
            title: '<img src=x onerror=y>\nBcc: a@b.c',
            summary: 's',
            whatChanged: '',
            facts: [{ text: '<script>1</script>', sources: [1] }],
            analysis: '',
            projection: '',
            impact: '- 车企受益。 - 买家 <b>选择</b> 变少。',
            counterEvidence: '',
            relevance: '',
            watch: [],
            importance: 4,
            status: 'verified',
            confidence: 'high',
            outlook: null,
            delayedMinutes: 0,
          },
          sources: [
            {
              id: 1,
              url: 'javascript:alert(1)',
              publisher: 'P"',
              title: 'T',
              quote: '<b>q</b>',
              lang: 'en',
              official: false,
              publishedAt: null,
              firstSeenAt: '',
              version: 1,
            },
          ],
        },
      ],
      'INref',
      'America/Los_Angeles'
    );
    expect(html).not.toMatch(/<script|<img|<b>|href="javascript/);
    expect(subject).not.toContain('\n');
    expect(html).toMatch(/影响<\/p><p[^>]*>车企受益。 买家 &lt;b&gt;/);
    expect(text).toContain('影响\n车企受益。 买家');
  });

  it('are briefs: what happened, view, impact and the originals, also for a model that writes at length', async () => {
    const long = '这一句话大约有二十个字用来凑足长度而已。'.repeat(40);
    h.answers.analysis = () => judged(FACT, { summary: long, analysis: long, impact: long, relevance: long });
    await event();
    const { html } = h.sent[0];
    for (const part of ['看法', '影响', '与你有关', '原文']) expect(html).toContain(`>${part}</p>`);
    for (const part of ['事实', '推演', '反证', '接下来看什么']) expect(html).not.toContain(part);
    expect(html).toContain(`href="https://openai.com/n${serial}"`);
    expect(html).not.toContain(FACT);
    expect(html.replace(/<[^>]+>/g, '').length).toBeLessThan(650);
  });
});
