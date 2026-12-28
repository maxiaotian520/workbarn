import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PhoneAccess } from '@process/services/workbarn/phone/access';
import type { PhoneConversations } from '@process/services/workbarn/phone/conversations';
import { PhoneError } from '@process/services/workbarn/phone/rows';
import { deviceName, PhoneServer } from '@process/services/workbarn/phone/server';

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string };

let folder: string;
let access: PhoneAccess;
let server: PhoneServer;
let origin: string;
let peerAllowed: boolean;
const onPaired = vi.fn();
const conversations = {
  list: vi.fn(async () => [{ id: 'c1' }]),
  read: vi.fn(async () => ({ id: 'c1' })),
  send: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
  approve: vi.fn(async () => {}),
  answer: vi.fn(async () => {}),
};

/** Plain requests, so that a test can send what a browser would not (`path` goes out as written). */
function call(method: string, target: string, headers: Record<string, string> = {}, body?: string): Promise<Reply> {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname, port, method, path: target, headers, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      );
    });
    request.on('error', reject);
    request.end(body);
  });
}
const json = (extra: Record<string, string> = {}) => ({ origin, 'content-type': 'application/json', ...extra });
const post = (target: string, body: unknown, extra: Record<string, string> = {}) =>
  call('POST', target, json(extra), JSON.stringify(body));
const pair = async (): Promise<string> => {
  const reply = await post('/api/pair', { code: access.startPairing().code }, { 'user-agent': 'iPhone Safari' });
  expect(reply.status).toBe(200);
  return String(reply.headers['set-cookie']).split(';')[0];
};
const calls = (): number => Object.values(conversations).reduce((sum, mock) => sum + mock.mock.calls.length, 0);

beforeEach(async () => {
  vi.clearAllMocks();
  peerAllowed = true;
  folder = mkdtempSync(path.join(tmpdir(), 'phone-server-'));
  const staticDir = path.join(folder, 'renderer');
  mkdirSync(path.join(staticDir, 'assets'), { recursive: true });
  writeFileSync(path.join(staticDir, 'phone.html'), '<title>phone</title>');
  writeFileSync(path.join(staticDir, 'index.html'), 'the desktop interface');
  writeFileSync(path.join(staticDir, 'assets', 'phone-1.js'), 'let a');
  writeFileSync(path.join(folder, 'secret.js'), 'secret');
  access = new PhoneAccess(path.join(folder, 'devices.json'));
  server = new PhoneServer({
    access,
    conversations: conversations as unknown as PhoneConversations,
    staticDir,
    allowPeer: () => peerAllowed,
    language: () => 'en-US',
    onPaired,
  });
  origin = await server.listen('127.0.0.1', 0);
});
afterEach(async () => {
  await server.close();
  rmSync(folder, { recursive: true, force: true });
});

describe('without a paired phone', () => {
  it('serves the page but refuses every request for data or action', async () => {
    expect((await call('GET', '/')).body).toContain('phone');
    for (const target of ['/api/session', '/api/conversations', '/api/conversations/c1', '/api/anything'])
      expect((await call('GET', target)).status, target).toBe(401);
    for (const target of ['/api/unpair', '/api/conversations/c1/messages', '/api/conversations/c1/stop'])
      expect((await post(target, { text: 'x' })).status, target).toBe(401);
    expect((await call('GET', '/api/conversations', { cookie: 'workbarn_phone=guess' })).status).toBe(401);
    expect(calls()).toBe(0);
  });

  it('does not pair with a wrong, used or missing code', async () => {
    const { code } = access.startPairing();
    expect((await post('/api/pair', { code: 'guess' })).status).toBe(403);
    expect((await post('/api/pair', {})).status).toBe(403);
    expect((await post('/api/pair', { code })).status).toBe(200);
    const again = await post('/api/pair', { code });
    expect(again.status).toBe(403);
    expect(JSON.parse(again.body)).toEqual({ error: 'pairingExpired' });
    expect(again.headers['set-cookie']).toBeUndefined();
    expect(onPaired).toHaveBeenCalledTimes(1);
  });
});

describe('with a paired phone', () => {
  it('keeps the secret away from scripts and other sites, and announces the phone', async () => {
    const reply = await post('/api/pair', { code: access.startPairing().code }, { 'user-agent': 'iPhone Safari' });
    expect(String(reply.headers['set-cookie'])).toMatch(/HttpOnly; SameSite=Strict/);
    expect(reply.body).toBe('{}');
    expect(onPaired).toHaveBeenCalledWith(expect.objectContaining({ name: 'iPhone · Safari' }));
  });

  it('stays signed in for another 30 days each time the page is opened', async () => {
    const cookie = await pair();
    const reply = await call('GET', '/api/session', { cookie });
    expect(reply.status).toBe(200);
    expect(String(reply.headers['set-cookie'])).toBe(
      `${cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${30 * 24 * 60 * 60}`
    );
  });

  it('does the four things, and nothing else', async () => {
    const cookie = await pair();
    expect((await call('GET', '/api/conversations', { cookie })).body).toBe('[{"id":"c1"}]');
    expect((await call('GET', '/api/conversations/c1?before=c1%7Cx', { cookie })).status).toBe(200);
    expect(conversations.read).toHaveBeenCalledWith('c1', 'c1|x');
    expect((await post('/api/conversations/c1/messages', { text: ' hi ' }, { cookie })).status).toBe(200);
    expect(conversations.send).toHaveBeenCalledWith('c1', 'hi');
    await post('/api/conversations/c1/stop', {}, { cookie });
    expect(conversations.stop).toHaveBeenCalledWith('c1');
    await post('/api/conversations/c1/approve', { approval: 'a', value: 'v' }, { cookie });
    expect(conversations.approve).toHaveBeenCalledWith('c1', 'a', 'v');
    await post('/api/conversations/c1/answer', { approval: 'a', answers: [['x']] }, { cookie });
    expect(conversations.answer).toHaveBeenCalledWith('c1', 'a', [['x']]);
    const before = calls();
    for (const target of [
      '/api/settings',
      '/api/conversations/c1/confirmations',
      '/api/fs/read',
      '/api/conversations/..%2f',
    ])
      expect((await call('GET', target, { cookie })).status, target).toBe(404);
    for (const target of ['/api/conversations', '/api/conversations/c1', '/api/conversations/c1/delete'])
      expect((await post(target, {}, { cookie })).status, target).toBe(404);
    for (const method of ['DELETE', 'PUT', 'PATCH', 'OPTIONS'])
      expect((await call(method, '/api/conversations/c1', json({ cookie }))).status, method).toBe(404);
    expect(calls()).toBe(before);
  });

  it('refuses other sites, other names and other networks even with the cookie', async () => {
    const cookie = await pair();
    const target = '/api/conversations/c1/stop';
    expect((await call('POST', target, json({ cookie, origin: 'http://evil.example' }), '{}')).status).toBe(403);
    expect((await call('POST', target, { cookie, 'content-type': 'application/json' }, '{}')).status).toBe(403);
    expect((await call('POST', target, { cookie, origin, 'content-type': 'text/plain' }, '{}')).status).toBe(400);
    expect((await call('GET', '/api/conversations', { cookie, host: 'evil.example' })).status).toBe(403);
    peerAllowed = false;
    expect((await call('GET', '/api/conversations', { cookie })).status).toBe(403);
    expect((await call('GET', '/')).status).toBe(403);
    expect(calls()).toBe(0);
  });

  it('refuses malformed and oversized input', async () => {
    const cookie = await pair();
    const messages = '/api/conversations/c1/messages';
    for (const body of [{}, { text: '  ' }, { text: 5 }, { text: 'x'.repeat(20_001) }, []])
      expect((await post(messages, body, { cookie })).status).toBe(400);
    expect((await call('POST', messages, json({ cookie }), '{')).status).toBe(400);
    expect((await post(messages, { text: 'x', more: 'y'.repeat(200_000) }, { cookie })).status).toBe(400);
    expect((await post('/api/conversations/c1/answer', { approval: 'a', answers: 'x' }, { cookie })).status).toBe(400);
    expect(calls()).toBe(0);
  });

  it('ends the access of a removed or unpaired phone at once', async () => {
    const first = await pair();
    access.revoke(access.list()[0].id);
    expect((await call('GET', '/api/conversations', { cookie: first })).status).toBe(401);
    const second = await pair();
    expect((await post('/api/unpair', {}, { cookie: second })).status).toBe(200);
    expect((await call('GET', '/api/conversations', { cookie: second })).status).toBe(401);
    expect(access.list()).toEqual([]);
  });

  it('passes on the reason of a failure without details', async () => {
    const cookie = await pair();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    conversations.list.mockRejectedValueOnce(new Error('C:/private/path'));
    const reply = await call('GET', '/api/conversations', { cookie });
    expect([reply.status, reply.body]).toEqual([502, '{"error":"unavailable"}']);
    conversations.list.mockRejectedValueOnce(new PhoneError('notFound'));
    expect((await call('GET', '/api/conversations', { cookie })).status).toBe(404);
  });
});

describe('files', () => {
  it('serves only the page and its bundles', async () => {
    const script = await call('GET', '/assets/phone-1.js');
    expect(script.body).toBe('let a');
    expect(script.headers['cache-control']).toContain('immutable');
    expect((await call('GET', '/')).headers['content-security-policy']).toContain("script-src 'self';");
    for (const target of [
      '/index.html',
      '/phone.html',
      '/../secret.js',
      '/assets/../../secret.js',
      '/assets/..%2f..%2fsecret.js',
      '/assets/..\\..\\secret.js',
      '/assets/',
      '/assets/missing.js',
      '//evil.example/x',
    ])
      expect((await call('GET', target)).status, target).toBeGreaterThanOrEqual(400);
  });

  it('names the phone from its browser', () => {
    expect(deviceName('Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari/537.36')).toBe('Android · Chrome');
    expect(deviceName('curl')).toBe('?');
  });
});
