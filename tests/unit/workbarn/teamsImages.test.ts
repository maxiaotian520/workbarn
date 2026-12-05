/**
 * Regression: Teams chat images did not load in the Messages reader (their Graph address needs the account's sign-in)
 * and shared files were dropped. Images are now downloaded with the sign-in and inlined; files show as links.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  imageDataUri,
  inlineTeamsImages,
  MAX_CHAT_IMAGE_BYTES,
  sharedFiles,
  teamsImageTargets,
  teamsText,
  teamsTranscript,
} from '@/process/services/workbarn/updates/chats/teamsChats';
import { MailInboxService, type MailConnection } from '@/process/services/workbarn/updates/MailInboxService';

const ME = 'me@company.example';
const CHAT = '19:grp@thread.v2';
const target = (message: string, hosted: string) =>
  `/chats/${CHAT}/messages/${message}/hostedContents/${hosted}/$value`;
const img = (message: string, hosted: string) =>
  `<p><img src="https://graph.microsoft.com/v1.0${target(message, hosted)}" width="300" alt="image"></p>`;
const PNG = JSON.stringify({
  contentType: 'image/png',
  encoding: 'base64',
  contentLength: 4,
  contentBytes: 'iVBORw==',
});

const chatJson = JSON.stringify({
  topic: 'Example Team',
  members: [{ userId: 'u-me', displayName: 'Alex Chen', email: ME }],
});
const messagesJson = JSON.stringify({
  value: [
    {
      id: 'm1',
      messageType: 'message',
      createdDateTime: '2026-11-16T20:33:00Z',
      deletedDateTime: null,
      from: { user: { id: 'u-j', displayName: 'Jordan Kim' } },
      body: { contentType: 'html', content: `Look ${img('m1', 'h1')}` },
      attachments: [],
    },
    {
      id: 'm2',
      messageType: 'message',
      createdDateTime: '2026-11-16T20:40:00Z',
      deletedDateTime: null,
      from: { user: { id: 'u-j', displayName: 'Jordan Kim' } },
      body: { contentType: 'html', content: 'the FAQ <attachment id="a1"></attachment>' },
      attachments: [
        {
          id: 'a1',
          contentType: 'reference',
          name: 'KiddoCeram Kit FAQ.docx',
          contentUrl: 'https://tenant.sharepoint.com/FAQ.docx',
        },
        { id: 'r', contentType: 'messageReference', name: null, contentUrl: null },
      ],
    },
  ],
});

describe('Teams chat images and files', () => {
  it('finds each Graph image of a chat once', () => {
    const html = `${img('m1', 'h1')}${img('m1', 'h1')}${img('m2', 'h2')}<img src="https://example.com/x.png">`;
    expect(teamsImageTargets(html)).toEqual([target('m1', 'h1'), target('m2', 'h2')]);
  });

  it('inlines downloaded images and marks the ones that could not be fetched', async () => {
    const html = `${img('m1', 'h1')}${img('m2', 'h2')}<img src="https://example.com/x.png">`;
    const download = vi.fn(async (t: string) => (t.includes('h1') ? 'data:image/png;base64,AAAA' : null));
    const out = await inlineTeamsImages(html, download);
    expect(out).toContain('src="data:image/png;base64,AAAA"');
    expect(out).toContain('width="300"');
    expect(out).toContain('<span class="img-missing">');
    expect(out).toContain('src="https://example.com/x.png"'); // not a Teams image: left alone
    expect(out).not.toContain('graph.microsoft.com');
    expect(download).toHaveBeenCalledTimes(2);
  });

  it('shows only images of a known type and size', () => {
    expect(imageDataUri(PNG)).toBe('data:image/png;base64,iVBORw==');
    expect(imageDataUri(PNG.replace('image/png', 'text/html'))).toBeNull();
    expect(imageDataUri(PNG.replace('"contentLength":4', `"contentLength":${MAX_CHAT_IMAGE_BYTES + 1}`))).toBeNull();
    expect(imageDataUri(JSON.stringify({ error: 'Forbidden' }))).toBeNull();
    expect(imageDataUri('not json')).toBeNull();
  });

  it('lists shared files and marks images in the text the AI reads', () => {
    expect(sharedFiles(JSON.parse(messagesJson).value[1])).toEqual([
      { name: 'KiddoCeram Kit FAQ.docx', url: 'https://tenant.sharepoint.com/FAQ.docx' },
    ]);
    expect(teamsText(`Look ${img('m1', 'h1')}`)).toBe('Look [Image]');
    const detail = teamsTranscript(`work#teams:${CHAT}`, chatJson, messagesJson, ME);
    expect(detail.body).toContain('Jordan Kim (2026-11-16 20:33 UTC): Look [Image]');
    expect(detail.body).toContain('the FAQ [File: KiddoCeram Kit FAQ.docx]');
    expect(detail.html).toContain('<a href="https://tenant.sharepoint.com/FAQ.docx">📎 KiddoCeram Kit FAQ.docx</a>');
    expect(detail.html).not.toContain('<attachment');
  });
});

describe('opening a Teams chat in the Messages service', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-teams-images-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('downloads the chat images through the connection and shows them inline', async () => {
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
    const callTool = vi.fn(async (_c: MailConnection, tool: string) => {
      if (tool === 'get-chat') return chatJson;
      if (tool === 'list-chat-messages') return messagesJson;
      if (tool === 'download-bytes') return PNG;
      throw new Error('unexpected ' + tool);
    });
    const service = new MailInboxService(dir, { connections: async () => [work], callTool, notify: vi.fn() });
    const detail = await service.readMessage(`outlook-work#teams:${CHAT}`, { html: true });
    expect(callTool.mock.calls.find(([, tool]) => tool === 'download-bytes')?.[2]).toEqual({
      target: target('m1', 'h1'),
    });
    expect(detail.html).toContain('src="data:image/png;base64,iVBORw=="');
    // Without the reader (the AI's text), no images are downloaded.
    callTool.mockClear();
    await service.readMessage(`outlook-work#teams:${CHAT}`);
    expect(callTool.mock.calls.some(([, tool]) => tool === 'download-bytes')).toBe(false);
  });
});
