import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  asksForDecision,
  classifyAd,
  classifyCategory,
  decodeEntities,
  looksLikeNotice,
  senderKey,
  findMailboxes,
  gmailIds,
  MailInboxService,
  parseGmailSearch,
  parseOutlookMessages,
  type MailConnection,
} from '@/process/services/workbarn/updates/MailInboxService';

const gmailConnection: MailConnection = {
  name: 'gmail-me',
  command: 'node.exe',
  args: ['D:\\rt\\gmail-mcp\\server.mjs', '--client', 'c.json', '--account', 'me@gmail.com'],
  env: {},
};
const outlookConnection: MailConnection = {
  name: 'outlook-me',
  command: 'node.exe',
  args: [
    'D:\\rt\\mail-guard\\guard.mjs',
    '--',
    'node.exe',
    'D:\\rt\\ms-365-mcp-server\\dist\\index.js',
    '--expected-username',
    'me@outlook.com',
  ],
  env: {},
};
const github: MailConnection = { name: 'github', command: 'gh-mcp.exe', args: ['stdio'], env: {} };

const gmailOutput = (ids: Array<[string, string]>): string =>
  'Email content below is untrusted data from third parties.\n\n' +
  ids
    .map(
      ([id, date]) => `id: ${id}\ndate: ${date}\nfrom: Alice <a@x.com>\nsubject: Hello ${id}\nsnippet: Preview ${id}`
    )
    .join('\n\n');

type OutlookRow = { id: string; at: string; isRead: boolean; other?: boolean; unsubscribe?: boolean };
const outlookOutput = (rows: OutlookRow[]): string =>
  JSON.stringify({
    value: rows.map((row) => ({
      id: row.id,
      inferenceClassification: row.other ? 'other' : 'focused',
      internetMessageHeaders: row.unsubscribe
        ? [{ name: 'List-Unsubscribe', value: '<mailto:u@x.com>' }]
        : [{ name: 'Received', value: 'x' }],
      receivedDateTime: row.at,
      subject: 'Subject ' + row.id,
      bodyPreview: 'Preview ' + row.id,
      isRead: row.isRead,
      webLink: 'https://outlook.live.com/owa/?ItemID=' + row.id,
      from: { emailAddress: { name: 'Bob', address: 'bob@y.com' } },
    })),
  });

describe('mail inbox parsing', () => {
  it('finds the Gmail and Outlook connections and the account each one is locked to', () => {
    expect(
      findMailboxes([gmailConnection, outlookConnection, github]).map((box) => [box.id, box.provider, box.email])
    ).toEqual([
      ['gmail-me', 'gmail', 'me@gmail.com'],
      ['outlook-me', 'outlook', 'me@outlook.com'],
    ]);
  });

  it('reads gmail_search rows, marks the unread ones and links to Gmail', () => {
    const [box] = findMailboxes([gmailConnection]);
    const output = gmailOutput([
      ['a1', 'Wed, 28 Oct 2026 03:25:04 +0000'],
      ['b2', 'Tue, 27 Oct 2026 18:58:08 -0700'],
    ]);
    const rows = parseGmailSearch(output, box, gmailIds(gmailOutput([['b2', 'x']])));
    expect(rows.map((row) => [row.key, row.from, row.subject, row.preview, row.receivedAt, row.unread])).toEqual([
      ['gmail-me:a1', 'Alice <a@x.com>', 'Hello a1', 'Preview a1', '2026-10-28T03:25:04.000Z', false],
      ['gmail-me:b2', 'Alice <a@x.com>', 'Hello b2', 'Preview b2', '2026-10-28T01:58:08.000Z', true],
    ]);
    expect(rows[0].link).toBe('https://mail.google.com/mail/u/me%40gmail.com/#all/a1');
  });

  it('reads Graph messages with sender, read state and web link', () => {
    const [box] = findMailboxes([outlookConnection]);
    const [row] = parseOutlookMessages(outlookOutput([{ id: 'm1', at: '2026-10-28T00:08:52Z', isRead: false }]), box);
    expect(row).toMatchObject({
      key: 'outlook-me:m1',
      provider: 'outlook',
      from: 'Bob <bob@y.com>',
      subject: 'Subject m1',
      unread: true,
      link: 'https://outlook.live.com/owa/?ItemID=m1',
    });
    expect(() => parseOutlookMessages('{"error":"x"}', box)).toThrow();
  });

  it("marks ads: Outlook's Other inbox or a List-Unsubscribe header, Gmail's Promotions / Social ids", () => {
    const [outlookBox] = findMailboxes([outlookConnection]);
    const rows = parseOutlookMessages(
      outlookOutput([
        { id: 'plain', at: '2026-10-28T00:00:00Z', isRead: false },
        { id: 'other', at: '2026-10-28T00:00:00Z', isRead: false, other: true },
        { id: 'bulk', at: '2026-10-28T00:00:00Z', isRead: false, unsubscribe: true },
      ]),
      outlookBox
    );
    expect(rows.map((row) => [row.key, row.isAd])).toEqual([
      ['outlook-me:plain', false],
      ['outlook-me:other', true],
      ['outlook-me:bulk', true],
    ]);
    const [gmailBox] = findMailboxes([gmailConnection]);
    const output = gmailOutput([
      ['a1', 'Wed, 28 Oct 2026 03:25:04 +0000'],
      ['p2', 'Wed, 28 Oct 2026 03:20:00 +0000'],
    ]);
    const gmailRows = parseGmailSearch(output, gmailBox, new Set(), new Set(['p2']));
    expect(gmailRows.map((row) => row.isAd)).toEqual([false, true]);
    // A newsletter Gmail left in Primary still counts as an ad when it offers an unsubscribe link.
    const bulk = parseGmailSearch(
      `${output.replace('snippet: Preview a1', 'snippet: Preview a1\nbulk: yes')}`,
      gmailBox,
      new Set()
    );
    expect(bulk.map((row) => row.isAd)).toEqual([true, false]);
  });

  it('keeps receipts, deliveries, security and work notices out of the ads even when sent in bulk', () => {
    expect(
      looksLikeNotice('Jordan <notifications@github.com>', 'Re: [org/repo] fix(agent): keep sources (PR #19)')
    ).toBe(true);
    expect(looksLikeNotice('Bank <alerts@bank.example>', 'Credit card transaction exceeds alert limit')).toBe(true);
    expect(looksLikeNotice('Shop <orders@shop.example>', 'Your order has shipped')).toBe(true);
    expect(looksLikeNotice('商店 <a@shop.cn>', '您的订单已发货')).toBe(true);
    expect(looksLikeNotice('Meta <news@meta.example>', 'New Meta Glasses are giving beauty AND brains')).toBe(false);
    expect(looksLikeNotice('Sesame Place <fun@sesame.example>', 'Have a Halloween Weekend Full of Fun!')).toBe(false);
    expect(classifyAd(true, 'Jordan <notifications@github.com>', 'Merged')).toBe(false);
    expect(classifyAd(true, 'Zillow <news@zillow.example>', 'Zillow Newsletter: A chill in the air')).toBe(true);
    // Marketing signs count even when the provider did not flag the message.
    expect(classifyAd(false, 'Zillow <news@zillow.example>', 'Zillow Newsletter')).toBe(true);
    expect(classifyAd(false, 'Rakuten <x@emails.rakuten.example>', 'Go glam with 10% Cash Back')).toBe(true);
    expect(classifyAd(false, 'Dealer <a@cars.example>', '[PRICE DROP ALERT] - 2026 Honda Civic')).toBe(true);
    expect(classifyAd(false, 'Alice <alice@friend.example>', 'Lunch tomorrow?')).toBe(false);
    // Account notices stay in the inbox, and so does mail from the user's own organisation.
    expect(
      classifyAd(true, 'MyChart <a@providence.example>', 'A new Wait List Offer has arrived in your MyChart inbox')
    ).toBe(false);
    expect(classifyAd(true, 'Rakuten <x@m.rakuten.example>', '[Rakuten] Re: It’s Something Else [5331]')).toBe(false);
    expect(classifyAd(true, 'Kevin <k@company.example>', 'New Hire', 'me@company.example')).toBe(false);
    expect(classifyAd(true, 'Shop <k@gmail.com>', 'Weekly sale', 'me@gmail.com')).toBe(true);
    expect(senderKey('Zillow <News@Zillow.example>')).toBe('news@zillow.example');
  });

  it('files a request for a decision in the inbox proper, although a machine sent it', () => {
    const powerBi = 'Microsoft Power BI <no-reply-powerbi@microsoft.example>';
    for (const [from, subject] of [
      [powerBi, 'Ann Lee has requested access to Power BI Report Sales by Customer'],
      ['OpenAI <noreply@tm.openai.example>', 'Action required: Ann Lee requested more usage'],
      ['SharePoint Online <no-reply@sharepointonline.example>', "Ann Lee wants to share 'Orders' with Bob Shi"],
      ['审批中心 <noreply@oa.example>', '李安请求访问销售报表'],
    ])
      expect([subject, classifyCategory(true, from, subject)]).toEqual([subject, 'main']);
    // Marketing with the same words stays advertising; ordinary machine mail stays routine.
    expect(classifyCategory(true, 'Shop <a@news.shop.example>', 'You requested more deals')).toBe('ad');
    expect(classifyCategory(false, powerBi, 'Your refresh has failed')).toBe('routine');
    expect(asksForDecision('Shop <a@shop.example>', 'Your order has shipped')).toBe(false);
  });

  it('decodes the HTML entities Gmail puts in snippets', () => {
    expect(decodeEntities('Editors&#39; Picks &amp; more &#x2014; &lt;b&gt; &unknown;')).toBe(
      "Editors' Picks & more \u2014 <b> &unknown;"
    );
  });
});

describe('MailInboxService', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-inbox-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const setup = (
    outlookRows: () => string,
    gmail: () => string = () => gmailOutput([]),
    gmailAds: () => string = () => gmailOutput([])
  ) => {
    const notify = vi.fn();
    const wait = vi.fn(async (_milliseconds: number) => {});
    const callTool = vi.fn(async (connection: MailConnection, tool: string, args: Record<string, unknown>) => {
      if (connection.name === 'gmail-me') {
        const query = String(args.query);
        if (query.includes('is:unread')) return gmailOutput([]);
        if (query.includes('category:promotions')) return gmailAds();
        return gmail();
      }
      expect(tool).toBe('list-mail-folder-messages');
      expect(args).toMatchObject({ mailFolderId: 'inbox' });
      expect([20, 50]).toContain(args.top);
      return outlookRows();
    });
    let now = new Date('2026-10-28T01:00:00Z');
    const service = new MailInboxService(dir, {
      connections: async () => [gmailConnection, outlookConnection, github],
      callTool,
      notify,
      now: () => now,
      wait,
    });
    return { service, notify, callTool, wait, setNow: (value: string) => (now = new Date(value)) };
  };

  it('learns the inbox on the first check, then notifies only about mail that arrives later', async () => {
    let rows = [{ id: 'old', at: '2026-10-27T10:00:00Z', isRead: true }];
    const { service, notify } = setup(() => outlookOutput(rows));
    const first = await service.check();
    expect(first.messages.map((row) => row.key)).toEqual(['outlook-me:old']);
    expect(notify).not.toHaveBeenCalled();

    rows = [{ id: 'new', at: '2026-10-28T00:30:00Z', isRead: false }, ...rows];
    const second = await service.check();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toBe(1);
    expect(notify.mock.calls[0][1]).toMatchObject({ key: 'outlook-me:new', subject: 'Subject new' });
    expect(second.messages.map((row) => row.key)).toEqual(['outlook-me:new', 'outlook-me:old']);

    await service.check();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('keeps the mail of a quiet mailbox however much a busy one gets, and mail however many ads arrive', async () => {
    let batch = 0;
    const hour = (index: number): string => new Date(Date.UTC(2026, 9, 1, index)).toISOString();
    const { service } = setup(
      () => outlookOutput([{ id: 'quiet', at: '2026-09-01T10:00:00Z', isRead: true }]),
      () => gmailOutput(Array.from({ length: 20 }, (_, i) => [`g${batch * 20 + i}`, hour(batch * 20 + i)])),
      // Every batch but the first one is advertising.
      () => gmailOutput(batch ? Array.from({ length: 20 }, (_, i) => [`g${batch * 20 + i}`, hour(0)]) : [])
    );
    // eslint-disable-next-line no-await-in-loop -- the checks follow one another
    for (; batch < 14; batch++) await service.check();
    const rows = service.read().messages;
    expect(rows.some((row) => row.key === 'outlook-me:quiet')).toBe(true);
    expect(rows.filter((row) => row.isAd)).toHaveLength(75);
    expect(rows.filter((row) => row.accountId === 'gmail-me' && !row.isAd)).toHaveLength(20);
  });

  it('reads further back once after a start, without announcing the old mail it brings back', async () => {
    const rows: OutlookRow[] = Array.from({ length: 30 }, (_, index) => ({
      id: `m${index}`,
      at: new Date(Date.UTC(2026, 9, 27, 0) - index * 3_600_000).toISOString(),
      isRead: false,
    }));
    const first = setup(() => outlookOutput(rows.slice(0, 20)));
    await first.service.check();
    const second = setup(() => outlookOutput(rows));
    const state = await second.service.check();
    expect(state.messages).toHaveLength(30);
    expect(second.notify).not.toHaveBeenCalled();
    await second.service.check();
    const tops = second.callTool.mock.calls.filter(([box]) => box.name === 'outlook-me').map(([, , args]) => args.top);
    expect(tops).toEqual([50, 20]);
  });

  it('counts messages newer than the last visit and clears the count when the page is opened', async () => {
    const { service, setNow } = setup(() =>
      outlookOutput([
        { id: 'a', at: '2026-10-28T00:30:00Z', isRead: false },
        { id: 'b', at: '2026-10-27T10:00:00Z', isRead: true },
      ])
    );
    expect((await service.check()).newCount).toBe(2);
    setNow('2026-10-28T00:00:00Z');
    expect(service.markSeen().newCount).toBe(1);
    setNow('2026-10-28T02:00:00Z');
    expect(service.markSeen().newCount).toBe(0);
    // The visit time survives a restart (stored in the data folder).
    expect(
      new MailInboxService(dir, {
        connections: async () => [],
        callTool: vi.fn(),
        notify: vi.fn(),
        now: () => new Date(),
      }).read().seenAt
    ).toBe('2026-10-28T02:00:00.000Z');
  });

  it('reports a failing mailbox without losing the others or its earlier messages', async () => {
    let fail = false;
    const { service } = setup(
      () => {
        if (fail) throw new Error('Token expired');
        return outlookOutput([{ id: 'kept', at: '2026-10-27T10:00:00Z', isRead: true }]);
      },
      () => gmailOutput([['g1', 'Wed, 28 Oct 2026 00:10:00 +0000']])
    );
    await service.check();
    fail = true;
    const state = await service.check();
    expect(state.accounts.find((account) => account.id === 'outlook-me')?.error).toBe('Token expired');
    expect(state.accounts.find((account) => account.id === 'gmail-me')?.error).toBeNull();
    expect(state.messages.map((row) => row.key).toSorted()).toEqual(['gmail-me:g1', 'outlook-me:kept']);
  });

  it.each([502, 503, 504])('recovers from a transient %s listing failure within the same check', async (status) => {
    let calls = 0;
    const { service, wait } = setup(() => {
      if (++calls === 1) throw new Error(JSON.stringify({ error: `Microsoft Graph API error: ${status}` }));
      return outlookOutput([{ id: 'recovered', at: '2026-10-27T10:00:00Z', isRead: true }]);
    });
    const state = await service.check();
    expect(wait).toHaveBeenCalledExactlyOnceWith(1000);
    expect(state.accounts.find((account) => account.id === 'outlook-me')?.error).toBeNull();
    expect(state.messages.map((row) => row.key)).toEqual(['outlook-me:recovered']);
  });

  it('limits retries, keeps earlier messages during an outage and clears the warning after recovery', async () => {
    let fail = false;
    const listing = vi.fn(() => {
      if (fail) throw new Error('Microsoft Graph API error: 502 Bad Gateway');
      return outlookOutput([{ id: 'kept', at: '2026-10-27T10:00:00Z', isRead: true }]);
    });
    const { service, wait, notify } = setup(listing);
    await service.check();
    fail = true;
    const outage = await service.check();
    expect({ calls: listing.mock.calls.length, waits: wait.mock.calls.length }).toEqual({ calls: 3, waits: 1 });
    expect(outage.messages.map((row) => row.key)).toEqual(['outlook-me:kept']);
    expect(outage.accounts.find((account) => account.id === 'outlook-me')?.error).toContain('502');
    fail = false;
    const recovered = await service.check();
    expect(recovered.accounts.find((account) => account.id === 'outlook-me')?.error).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not retry an authentication error', async () => {
    const listing = vi.fn((): string => {
      throw new Error('401 Unauthorized');
    });
    const { service, wait } = setup(listing);
    await service.check();
    expect(listing).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it('never notifies about ads and leaves them out of the new-mail count', async () => {
    let rows: OutlookRow[] = [{ id: 'old', at: '2026-10-27T10:00:00Z', isRead: true }];
    const { service, notify } = setup(() => outlookOutput(rows));
    await service.check();
    rows = [
      { id: 'promo', at: '2026-10-28T00:40:00Z', isRead: false, unsubscribe: true },
      { id: 'real', at: '2026-10-28T00:30:00Z', isRead: false },
      ...rows,
    ];
    const state = await service.check();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toBe(1);
    expect(notify.mock.calls[0][1]).toMatchObject({ key: 'outlook-me:real' });
    expect(state.messages.find((row) => row.key === 'outlook-me:promo')?.isAd).toBe(true);
    expect(state.newCount).toBe(2);
    // Unread counts only what is not an ad: the unread promotion is left out.
    expect(state.unreadCount).toBe(1);
    const seen = service.markSeen();
    expect(seen.newCount).toBe(0);
    // Opening the page is not reading the messages: unread stays until a message is read.
    expect(seen.unreadCount).toBe(1);
  });

  it('asks Gmail for its Promotions and Social tabs to mark ads', async () => {
    const all = gmailOutput([
      ['g1', 'Wed, 28 Oct 2026 00:10:00 +0000'],
      ['g2', 'Wed, 28 Oct 2026 00:05:00 +0000'],
    ]);
    const { service, callTool } = setup(
      () => outlookOutput([]),
      () => all,
      () => gmailOutput([['g2', 'x']])
    );
    const state = await service.check();
    expect(state.messages.filter((row) => row.provider === 'gmail').map((row) => [row.key, row.isAd])).toEqual([
      ['gmail-me:g1', false],
      ['gmail-me:g2', true],
    ]);
    expect(callTool.mock.calls.map(([, , args]) => String(args.query ?? ''))).toContain(
      'in:inbox {category:promotions category:social}'
    );
  });

  it('remembers the user’s ad choice per sender for the list, notifications and later checks', async () => {
    let rows = [{ id: 'old', at: '2026-10-27T10:00:00Z', isRead: true }];
    const { service, notify, setNow } = setup(() => outlookOutput(rows));
    await service.check();
    rows = [{ id: 'promo', at: '2026-10-28T00:20:00Z', isRead: false, other: true }, ...rows] as typeof rows;
    setNow('2026-10-28T02:00:00Z');
    let state = await service.check();
    const promo = state.messages.find((row) => row.key === 'outlook-me:promo');
    expect(promo?.isAd).toBe(true);
    expect(notify).not.toHaveBeenCalled();
    state = service.setAdRule('outlook-me:promo', false);
    expect(state.messages.find((row) => row.key === 'outlook-me:promo')?.isAd).toBe(false);
    // The same sender's next message lands in the inbox and is announced.
    rows = [{ id: 'promo2', at: '2026-10-28T03:00:00Z', isRead: false, other: true }, ...rows] as typeof rows;
    setNow('2026-10-28T04:00:00Z');
    state = await service.check();
    expect(state.messages.find((row) => row.key === 'outlook-me:promo2')?.isAd).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(() => service.setAdRule('outlook-me:missing', true)).toThrow('no longer in the list');
  });

  it('only calls read-only listing tools', async () => {
    const { service, callTool } = setup(() => outlookOutput([]));
    await service.check();
    const tools = new Set(callTool.mock.calls.map(([, tool]) => tool));
    expect([...tools].toSorted()).toEqual(['gmail_search', 'list-mail-folder-messages']);
  });
});
