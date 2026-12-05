/**
 * Regression: every time a Teams or WhatsApp chat was opened in Messages, its whole transcript (and every Teams image)
 * was fetched again. While Workbarn runs, an opened chat is now kept and read again only when the list shows a newer
 * message or the user's own reply was sent; a restart (a new service) reads it fresh.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxState } from '@/common/platformTypes';
import { MailInboxService, type MailConnection } from '@/process/services/workbarn/updates/MailInboxService';
import { checkedRecently, FRESH_CHECK_MS } from '@/renderer/pages/inbox/useInbox';

const ME = 'me@company.example';
const CHAT = '19:grp@thread.v2';
const KEY = `outlook-work#teams:${CHAT}`;
const work: MailConnection = {
  name: 'outlook-work',
  command: 'node.exe',
  args: [
    'guard.mjs',
    '--',
    'node.exe',
    'D:\\rt\\ms-365-mcp-server\\dist\\index.js',
    '--org-mode',
    '--preset',
    'mail,teams',
    '--expected-username',
    ME,
  ],
  env: {},
};
const chatJson = JSON.stringify({ topic: 'Team', members: [{ userId: 'u-me', displayName: 'Alex Chen', email: ME }] });
const graphImage = `<img src="https://graph.microsoft.com/v1.0/chats/${CHAT}/messages/m1/hostedContents/h1/$value">`;
const message = (id: string, text: string) => ({
  id,
  messageType: 'message',
  createdDateTime: '2026-11-16T20:33:00Z',
  deletedDateTime: null,
  from: { user: { id: 'u-j', displayName: 'Jordan Kim' } },
  body: { contentType: 'html', content: text },
  attachments: [],
});
const PNG = JSON.stringify({ contentType: 'image/png', contentLength: 4, contentBytes: 'iVBORw==' });

describe('chats opened in Messages stay loaded while Workbarn runs', () => {
  let dir: string;
  let messages: ReturnType<typeof message>[];
  let callTool: ReturnType<typeof vi.fn>;
  const listRow = (version: string) =>
    fs.writeFileSync(
      path.join(dir, 'inbox.json'),
      JSON.stringify({
        messages: [
          { key: KEY, version, accountId: 'outlook-work', provider: 'teams', receivedAt: '2026-11-16T20:33:00Z' },
        ],
      })
    );
  const service = () => new MailInboxService(dir, { connections: async () => [work], callTool, notify: vi.fn() });
  const calls = (tool: string) => callTool.mock.calls.filter(([, name]) => name === tool).length;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-chat-cache-'));
    messages = [message('m1', `Look ${graphImage}`)];
    callTool = vi.fn(async (_c: MailConnection, tool: string) => {
      if (tool === 'get-chat') return chatJson;
      if (tool === 'list-chat-messages') return JSON.stringify({ value: messages });
      if (tool === 'download-bytes') return PNG;
      if (tool === 'send-chat-message') return '{"id":"m3"}';
      throw new Error('unexpected ' + tool);
    });
    listRow('m1');
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('shows a chat opened again without reading it again', async () => {
    const inbox = service();
    const first = await inbox.readMessage(KEY, { html: true });
    const again = await inbox.readMessage(KEY, { html: true });
    expect(again).toEqual(first);
    expect(calls('list-chat-messages')).toBe(1);
    expect(calls('download-bytes')).toBe(1);
    // The AI's text comes from the same transcript.
    expect((await inbox.readMessage(KEY)).html).toBeUndefined();
    expect(calls('list-chat-messages')).toBe(1);
  });

  it('reads the chat again once the list shows a newer message, keeping images already downloaded', async () => {
    const inbox = service();
    await inbox.readMessage(KEY, { html: true });
    messages = [...messages, message('m2', 'new one')];
    listRow('m2');
    const detail = await inbox.readMessage(KEY, { html: true });
    expect(detail.body).toContain('new one');
    expect(calls('list-chat-messages')).toBe(2);
    expect(calls('download-bytes')).toBe(1);
  });

  it('reads the chat again after the user sends a reply', async () => {
    const inbox = service();
    await inbox.readMessage(KEY, { html: true });
    const { draftId } = await inbox.saveReplyDraft(KEY, 'thanks');
    expect((await inbox.sendDraft(KEY, draftId, { byUser: true })).sent).toBe(true);
    await inbox.readMessage(KEY, { html: true });
    expect(calls('list-chat-messages')).toBe(2);
  });

  it('reads everything fresh after a restart', async () => {
    await service().readMessage(KEY, { html: true });
    await service().readMessage(KEY, { html: true });
    expect(calls('list-chat-messages')).toBe(2);
    expect(calls('download-bytes')).toBe(2);
  });

  it('does not download images for the AI text of a chat not opened yet', async () => {
    await service().readMessage(KEY);
    expect(calls('download-bytes')).toBe(0);
  });
});

describe('opening the Messages page', () => {
  const state = (checkedAt: (string | null)[]): InboxState =>
    ({
      accounts: checkedAt.map((at, index) => ({
        id: `a${index}`,
        provider: 'teams',
        email: '',
        checkedAt: at,
        error: null,
      })),
    }) as InboxState;
  const now = Date.parse('2026-11-17T10:00:00Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();

  it('skips its own check when every account was checked moments ago', () => {
    expect(checkedRecently(state([ago(10_000), ago(60_000)]), now)).toBe(true);
    expect(checkedRecently(state([ago(10_000), ago(FRESH_CHECK_MS + 1)]), now)).toBe(false);
    expect(checkedRecently(state([ago(10_000), null]), now)).toBe(false);
    expect(checkedRecently(state([]), now)).toBe(false);
  });
});
