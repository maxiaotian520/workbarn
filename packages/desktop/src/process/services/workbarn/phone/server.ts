/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { PHONE_MESSAGE_MAX, type PhoneDevice, type PhoneErrorCode } from '@/common/types/phoneRemote';
import { DEVICE_IDLE_MS, type PhoneAccess } from './access';
import { PhoneError, type PhoneConversations } from './conversations';

const COOKIE = 'workbarn_phone';
const BODY_MAX = 128 * 1024;
const compress = promisify(gzip);

const STATUS: Record<PhoneErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  pairingExpired: 403,
  tooManyDevices: 403,
  notFound: 404,
  busy: 409,
  gone: 410,
  invalid: 400,
  unavailable: 502,
};

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

const HEADERS = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; " +
    "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
};

export type PhoneServerOptions = {
  access: PhoneAccess;
  conversations: PhoneConversations;
  /** The built interface (`out/renderer`): only the phone page and the shared bundles are served from it. */
  staticDir: string;
  /** Whether a connection from this address is let in at all. */
  allowPeer: (address: string) => boolean;
  language: () => string;
  onPaired: (device: PhoneDevice) => void;
};

/**
 * The web server of the phone page. It is not a proxy: the local backend asks for no sign-in, so nothing of it is
 * passed through. Every request but pairing needs a paired phone, and every route is written out in `route()`.
 */
export class PhoneServer {
  private server: http.Server | null = null;
  private origin = '';
  private readonly files = new Map<string, { data: Buffer; packed: Buffer }>();

  constructor(private readonly options: PhoneServerOptions) {}

  async listen(host: string, port: number): Promise<string> {
    const server = http.createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        if (!(error instanceof PhoneError)) console.error('[PhoneRemote] request failed:', error);
        const code = error instanceof PhoneError ? error.code : 'unavailable';
        if (response.headersSent) response.destroy();
        else this.json(response, STATUS[code], { error: code });
      });
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (error) => console.error('[PhoneRemote] server error:', error));
    const address = server.address();
    this.origin = `http://${host}:${typeof address === 'object' && address ? address.port : port}`;
    this.server = server;
    return this.origin;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.options.allowPeer(request.socket.remoteAddress ?? '')) throw new PhoneError('forbidden');
    // Only by its own address: a web site that points a name of its own at this computer gets nothing.
    if (`http://${request.headers.host ?? ''}` !== this.origin) throw new PhoneError('forbidden');
    const url = new URL(request.url ?? '/', this.origin);
    if (!url.pathname.startsWith('/api/')) return this.file(request, response, url.pathname);
    if (request.method === 'POST') {
      // Another site open on the phone cannot act for the user: the browser names the site it comes from.
      if (request.headers.origin !== this.origin) throw new PhoneError('forbidden');
      if (!/^application\/json\b/i.test(request.headers['content-type'] ?? '')) throw new PhoneError('invalid');
    } else if (request.method !== 'GET') throw new PhoneError('notFound');
    if (request.method === 'POST' && url.pathname === '/api/pair') return this.pair(request, response);
    const device = this.options.access.authenticate(readCookie(request.headers.cookie));
    if (!device) throw new PhoneError('unauthorized');
    this.json(response, 200, await this.route(request, response, url, device));
  }

  private async route(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    device: PhoneDevice
  ): Promise<unknown> {
    const { conversations, access, language } = this.options;
    const key = `${request.method} ${url.pathname}`;
    if (key === 'GET /api/session') {
      // Every opening of the page renews the phone's own copy, so only a phone that is not used has to pair again.
      response.setHeader('set-cookie', cookie(readCookie(request.headers.cookie), DEVICE_IDLE_MS / 1000));
      return { device: device.name, language: language() };
    }
    if (key === 'POST /api/unpair') {
      access.revoke(device.id);
      response.setHeader('set-cookie', cookie('', 0));
      return {};
    }
    if (key === 'GET /api/conversations') return conversations.list();
    const match = /^\/api\/conversations\/([\w-]{1,64})(?:\/(messages|stop|approve|answer))?$/.exec(url.pathname);
    if (!match) throw new PhoneError('notFound');
    const [, id, action] = match;
    if (request.method === 'GET') {
      if (action) throw new PhoneError('notFound');
      return conversations.read(id, url.searchParams.get('before') ?? '');
    }
    const body = await readBody(request);
    switch (action) {
      case 'messages': {
        const content = typeof body.text === 'string' ? body.text.trim() : '';
        if (!content || content.length > PHONE_MESSAGE_MAX) throw new PhoneError('invalid');
        await conversations.send(id, content);
        return {};
      }
      case 'stop':
        await conversations.stop(id);
        return {};
      case 'approve':
        if (typeof body.approval !== 'string' || typeof body.value !== 'string') throw new PhoneError('invalid');
        await conversations.approve(id, body.approval, body.value);
        return {};
      case 'answer':
        if (typeof body.approval !== 'string' || !(body.answers === null || isAnswers(body.answers)))
          throw new PhoneError('invalid');
        await conversations.answer(id, body.approval, body.answers);
        return {};
      default:
        throw new PhoneError('notFound');
    }
  }

  private async pair(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readBody(request);
    const code = typeof body.code === 'string' ? body.code : '';
    const paired = this.options.access.pair(code, deviceName(request.headers['user-agent'] ?? ''));
    if (typeof paired === 'string') throw new PhoneError(paired);
    response.setHeader('set-cookie', cookie(paired.secret, DEVICE_IDLE_MS / 1000));
    this.json(response, 200, {});
    this.options.onPaired(paired.device);
  }

  /** The page itself holds nothing private, so it is served before pairing. */
  private async file(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<void> {
    if (request.method !== 'GET' && request.method !== 'HEAD') throw new PhoneError('notFound');
    const page = pathname === '/';
    const name = page ? 'phone.html' : /^\/((?:assets|pwa)\/[\w][\w.-]*)$/.exec(pathname)?.[1];
    const type = name && TYPES[path.extname(name)];
    if (!name || !type) throw new PhoneError('notFound');
    let entry = this.files.get(name);
    if (!entry) {
      const data = await fs.readFile(path.join(this.options.staticDir, name)).catch((): never => {
        throw new PhoneError('notFound');
      });
      entry = { data, packed: await compress(data) };
      this.files.set(name, entry);
    }
    const packed = /\bgzip\b/.test(String(request.headers['accept-encoding'] ?? ''));
    response.writeHead(200, {
      ...HEADERS,
      'content-type': type,
      vary: 'accept-encoding',
      // Bundle names change with their content; the page itself must follow an update at once.
      'cache-control': name.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      ...(packed ? { 'content-encoding': 'gzip' } : {}),
    });
    response.end(request.method === 'HEAD' ? undefined : packed ? entry.packed : entry.data);
  }

  private json(response: ServerResponse, status: number, value: unknown): void {
    response.writeHead(status, {
      ...HEADERS,
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      // A refused request may still be sending its body.
      ...(status >= 400 ? { connection: 'close' } : {}),
    });
    response.end(JSON.stringify(value));
  }
}

/**
 * HttpOnly: scripts cannot read it. SameSite=Strict: other sites cannot use it. Not `Secure`: the page is plain HTTP
 * inside Tailscale, which encrypts everything between the phone and this computer.
 */
const cookie = (secret: string, maxAge: number): string =>
  `${COOKIE}=${secret}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;

const readCookie = (header = ''): string =>
  header
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(COOKIE + '='))
    ?.slice(COOKIE.length + 1) ?? '';

const isAnswers = (value: unknown): value is string[][] =>
  Array.isArray(value) &&
  value.every((labels) => Array.isArray(labels) && labels.every((label) => typeof label === 'string'));

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > BODY_MAX) throw new PhoneError('invalid');
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Answered below.
  }
  throw new PhoneError('invalid');
}

/** In this order: an agent string also names the systems and browsers it is compatible with. */
const SYSTEMS = [
  ['iPhone', 'iPhone'],
  ['iPad', 'iPad'],
  ['Android', 'Android'],
  ['Windows', 'Windows'],
  ['Macintosh', 'Mac'],
  ['Linux', 'Linux'],
];
const BROWSERS = [
  ['Edg', 'Edge'],
  ['CriOS', 'Chrome'],
  ['FxiOS', 'Firefox'],
  ['Firefox', 'Firefox'],
  ['Chrome', 'Chrome'],
  ['Safari', 'Safari'],
];

/** A name the user recognizes in the list of paired phones. */
export function deviceName(agent: string): string {
  const named = [SYSTEMS, BROWSERS].map((list) => list.find(([mark]) => agent.includes(mark))?.[1]);
  return named.filter(Boolean).join(' · ') || '?';
}
