/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { PHONE_MESSAGE_MAX } from '@/common/types/phoneRemote';
import {
  readAnswers,
  readImages,
  type FolderConversation,
  type PhoneApps,
  type PhoneConversations,
} from './conversations';
import { inboxAccountId, type PhoneMessages } from './messages';
import { readChoice } from './choice/turnChoice';
import { PhoneError } from './rows';

const WATCH_MS = 20_000;
const BODY_MAX = 128 * 1024;
/** A message with its pictures; the connector refuses more before it sends them. */
const MESSAGE_BODY_MAX = 48 * 1024 * 1024;
/** A recording: as much as the chat window's microphone takes. */
const AUDIO_MAX = 25 * 1024 * 1024;
const STATUS: Partial<Record<PhoneError['code'], number>> = {
  unauthorized: 401,
  forbidden: 403,
  notFound: 404,
  busy: 409,
  gone: 410,
  invalid: 400,
};

/** The words of a recording; `mimeType` says how it was recorded. */
export type Transcribe = (audio: Buffer, mimeType: string) => Promise<string>;

export type LocalBridgeOptions = {
  conversations: PhoneConversations;
  /** The rows of the Messages page. */
  messages?: PhoneMessages;
  /** The registered apps. */
  apps?: PhoneApps;
  /** Turns a recording into text with Workbarn's own speech engine. */
  transcribe?: Transcribe;
  /** `{ "enabled": true }`, written by the user's setup; the bridge is off without it. */
  switchFile: string;
  /** Address and secret of the running bridge, and that it takes pictures, for the program that connects to it. */
  sessionFile: string;
};

/**
 * Lets another program on this computer (the Paseo connector in `connectors/paseo`) do what a paired phone can do, and
 * start a conversation. Loopback only, on a free port, with a new secret at every start.
 */
export class LocalBridge {
  private server: http.Server | null = null;
  private origin = '';
  private secret: Buffer = Buffer.alloc(0);
  private timer: NodeJS.Timeout | null = null;
  private queue: Promise<void> = Promise.resolve();
  /** What the session file holds while this bridge is open. */
  private session = '';

  constructor(private readonly options: LocalBridgeOptions) {}

  async start(): Promise<void> {
    if (!this.timer) {
      this.timer = setInterval(() => void this.sync(this.wanted()), WATCH_MS);
      this.timer.unref?.();
    }
    await this.sync(this.wanted());
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.sync(false);
  }

  private wanted(): boolean {
    try {
      return (JSON.parse(fs.readFileSync(this.options.switchFile, 'utf8')) as { enabled?: unknown }).enabled === true;
    } catch {
      return false;
    }
  }

  private sync(on: boolean): Promise<void> {
    this.queue = this.queue
      .then(() => (on === Boolean(this.server) ? this.keepSession() : on ? this.open() : this.close()))
      .catch((error: unknown) => console.warn('[LocalBridge] Could not switch:', error));
    return this.queue;
  }

  private async open(): Promise<void> {
    const secret = randomBytes(32).toString('base64url');
    const server = http.createServer((request, response) => {
      void this.handle(request, response).then(
        (value) => reply(response, 200, value),
        (error: unknown) => {
          if (!(error instanceof PhoneError)) console.error('[LocalBridge] request failed:', error);
          const code = error instanceof PhoneError ? error.code : 'unavailable';
          reply(response, STATUS[code] ?? 502, { error: code });
        }
      );
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    this.origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    this.secret = digest(secret);
    this.session = JSON.stringify({ url: this.origin, secret, images: true });
    this.server = server;
    this.writeSession();
  }

  private writeSession(): void {
    const { sessionFile } = this.options;
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile + '.tmp', this.session, { mode: 0o600 });
    fs.renameSync(sessionFile + '.tmp', sessionFile);
  }

  private readSession(): string {
    try {
      return fs.readFileSync(this.options.sessionFile, 'utf8');
    } catch {
      return '';
    }
  }

  /** Nobody finds an open bridge whose file is gone, so it is written again. */
  private keepSession(): void {
    if (this.server && !this.readSession()) this.writeSession();
  }

  private async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    // At a restart the next Workbarn may have written its own address already: that one stays.
    if (this.readSession() === this.session) fs.rmSync(this.options.sessionFile, { force: true });
    this.session = '';
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  /** Accounts are named here as in `/inbox/accounts`. */
  private async list(): Promise<FolderConversation[]> {
    const rows = await this.options.conversations.listForGroups();
    return rows.map((row) => ({ ...row, account: row.account && inboxAccountId(row.account) }));
  }

  /**
   * Voice input of the phone. Paseo hands a recording to a speech service as OpenAI's is asked: a form with a `file`,
   * answered with `{ text }`. A GET tells whether there is one here.
   */
  private async dictated(request: IncomingMessage): Promise<{ text: string } | { ready: boolean }> {
    const { transcribe } = this.options;
    if (!transcribe) throw new PhoneError('notFound');
    if (request.method === 'GET') return { ready: true };
    if (request.method !== 'POST') throw new PhoneError('notFound');
    const body = await readBytes(request, AUDIO_MAX);
    const headers = { 'content-type': request.headers['content-type'] ?? '' };
    const form = await new Response(new Uint8Array(body), { headers }).formData().catch((): null => null);
    const file = form?.get('file');
    if (!(file instanceof Blob) || !file.size) throw new PhoneError('invalid');
    const mimeType = file.type.startsWith('audio/') ? file.type : 'audio/wav';
    return { text: await transcribe(Buffer.from(await file.arrayBuffer()), mimeType) };
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<unknown> {
    // A web page can reach loopback too; browsers name themselves with Origin, and a renamed host is not this address.
    if (request.headers.origin || `http://${request.headers.host ?? ''}` !== this.origin)
      throw new PhoneError('forbidden');
    const given = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '';
    if (!timingSafeEqual(digest(given), this.secret)) throw new PhoneError('unauthorized');
    response.setHeader('cache-control', 'no-store');
    const { conversations, messages } = this.options;
    const url = new URL(request.url ?? '/', this.origin);
    if (request.method === 'GET' && url.pathname === '/agents') return conversations.agents();
    if (request.method === 'GET' && url.pathname === '/apps')
      return (this.options.apps?.list() ?? []).map(({ id, name }) => ({ id, name }));
    if (url.pathname === '/audio/transcriptions') return this.dictated(request);
    const item = /^\/inbox(?:\/(accounts|(?:mail|account)-[0-9a-f]{24}))?$/.exec(url.pathname);
    if (item && messages && request.method === 'GET') {
      const [, about = ''] = item;
      if (!about) return messages.list();
      if (about === 'accounts') return messages.accounts();
      return about.startsWith('account-') ? messages.overview(about) : messages.read(about);
    }
    const match = /^\/conversations(?:\/([\w-]{1,64})(?:\/(messages|stop|approve|answer|setup))?)?$/.exec(url.pathname);
    if (!match) throw new PhoneError('notFound');
    const [, id, action] = match;
    if (request.method === 'GET' && id && action === 'setup') return conversations.setup(id);
    if (request.method === 'GET' && !action)
      return id ? conversations.read(id, url.searchParams.get('before') ?? '') : this.list();
    if (request.method !== 'POST' || (id && !action)) throw new PhoneError('notFound');
    const isMessage = !id || action === 'messages';
    const body = await readBody(request, isMessage ? MESSAGE_BODY_MAX : BODY_MAX);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (isMessage && (!text || text.length > PHONE_MESSAGE_MAX)) throw new PhoneError('invalid');
    const images = isMessage ? readImages(body.images) : [];
    if (!id && typeof body.message === 'string') {
      if (!messages) throw new PhoneError('notFound');
      return { id: await messages.talk(body.message, text, readChoice(body), images) };
    }
    if (!id) {
      if (typeof body.workspace !== 'string') throw new PhoneError('invalid');
      const choice = readChoice(body);
      if (typeof body.account === 'string' && body.account) {
        if (!messages) throw new PhoneError('notFound');
        return { id: await messages.start(body.account, text, choice, images) };
      }
      const group = body.group === 'inbox' ? 'inbox' : '';
      const app = typeof body.app === 'string' ? body.app : '';
      return { id: await conversations.create({ workspace: body.workspace, group, app, text, images, choice }) };
    }
    const approval = typeof body.approval === 'string' ? body.approval : '';
    if (action === 'messages') await conversations.send(id, text, readChoice(body), images);
    else if (action === 'setup') throw new PhoneError('notFound');
    else if (action === 'stop') await conversations.stop(id);
    else if (!approval) throw new PhoneError('invalid');
    else if (action === 'approve') {
      if (typeof body.value !== 'string') throw new PhoneError('invalid');
      await conversations.approve(id, approval, body.value);
    } else {
      await conversations.answer(id, approval, readAnswers(body.answers));
    }
    return {};
  }
}

const digest = (secret: string): Buffer => createHash('sha256').update(secret).digest();

function reply(response: ServerResponse, status: number, value: unknown): void {
  if (response.headersSent) return void response.destroy();
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    ...(status >= 400 ? { connection: 'close' } : {}),
  });
  response.end(JSON.stringify(value));
}

async function readBytes(request: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > max) throw new PhoneError('invalid');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readBody(request: IncomingMessage, max: number): Promise<Record<string, unknown>> {
  const body = await readBytes(request, max);
  try {
    const value: unknown = JSON.parse(body.toString('utf8') || '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Answered below.
  }
  throw new PhoneError('invalid');
}
