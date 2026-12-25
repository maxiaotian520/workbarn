import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isLoginReply,
  isQuotaReply,
  parseTaskMarker,
  stripWorkbarnContext,
  stripTaskMarker,
} from '@/common/platformTypes';
import {
  CLOSE_MESSAGE,
  continueMessage,
  decideTurnEnd,
  isFollowed,
  isOwnEcho,
  MAX_AUTO_CONTINUES,
  readTurn,
  RESUME_MAX_AGE_MS,
  RESUME_MESSAGE,
  selectOpenTasks,
  TaskLoopService,
  userRequest,
  type TaskEntry,
  type TaskLedger,
} from '@process/startup/taskLoop';

const entry = (patch: Partial<TaskEntry> = {}): TaskEntry => ({
  conversationId: 'c1',
  state: 'running',
  startedAt: 0,
  updatedAt: 0,
  turnOpen: true,
  autoContinues: 0,
  progress: 0,
  ...patch,
});

describe('task status line', () => {
  it('reads the last status line of a reply and hides it from the reader', () => {
    expect(parseTaskMarker('ok\n<!--task:done-->')).toEqual({ state: 'done' });
    expect(parseTaskMarker('a <!--task:continue--> b <!-- task: waiting_user -->')).toEqual({ state: 'waiting_user' });
    expect(parseTaskMarker('<!--task:waiting:15-->')).toEqual({ state: 'waiting_later', minutes: 15 });
    expect(parseTaskMarker('<!--task:waiting:9999-->')).toEqual({ state: 'waiting_later', minutes: 180 });
    expect(parseTaskMarker('<!--task:waiting_restart-->')).toEqual({ state: 'waiting_restart' });
    expect(parseTaskMarker('no line here')).toBeNull();
    expect(stripTaskMarker('Finished.\n\n<!--task:done-->')).toBe('Finished.');
    expect(stripTaskMarker('plain text')).toBe('plain text');
  });
});

describe('task follow-up rules', () => {
  it('shows only one sentence of its own messages; the rules stay hidden', () => {
    expect(stripWorkbarnContext(continueMessage(3))).toBe(
      '[Workbarn 任务跟进 3/10] 上一轮结束了，任务还没有标明完成，请接着做。'
    );
    expect(stripWorkbarnContext(RESUME_MESSAGE)).toBe(
      '[Workbarn 自动续跑] Workbarn 重新启动了，这个任务还没有结束，请接着做。'
    );
    expect(stripWorkbarnContext(CLOSE_MESSAGE)).not.toContain('<!--task');
    expect(continueMessage(3)).toContain('<!--task:done-->');
  });

  it('closes a finished task and reports it', () => {
    const decision = decideTurnEnd(entry(), { marker: { state: 'done' }, progress: 3, now: 10 });
    expect([decision.entry.state, decision.notify, decision.send]).toEqual(['done', 'done', undefined]);
  });

  it('waits for the user, for a restart, or for a few minutes', () => {
    expect(decideTurnEnd(entry(), { marker: { state: 'waiting_user' }, progress: 0, now: 1 })).toMatchObject({
      entry: { state: 'waiting_user' },
      notify: 'waiting_user',
    });
    expect(decideTurnEnd(entry(), { marker: { state: 'waiting_restart' }, progress: 0, now: 1 }).send).toBeUndefined();
    const later = decideTurnEnd(entry(), { marker: { state: 'waiting_later', minutes: 5 }, progress: 0, now: 1000 });
    expect([later.entry.state, later.entry.resumeAt, Boolean(later.send)]).toEqual([
      'waiting_later',
      1000 + 300_000,
      true,
    ]);
  });

  it('continues an unfinished task, resets the count on progress, and closes after the limit', () => {
    let current = entry();
    for (let count = 1; count <= MAX_AUTO_CONTINUES; count += 1) {
      const decision = decideTurnEnd(current, { marker: null, progress: 0, now: count });
      expect(decision.send).toContain(`${count}/${MAX_AUTO_CONTINUES}`);
      current = decision.entry;
    }
    expect(decideTurnEnd({ ...current }, { marker: null, progress: 1, now: 99 }).entry.autoContinues).toBe(1);
    const closing = decideTurnEnd(current, { marker: null, progress: 0, now: 100 });
    expect([closing.send, closing.entry.closing]).toEqual([CLOSE_MESSAGE, true]);
    const closed = decideTurnEnd(closing.entry, { marker: null, progress: 0, now: 101 });
    expect([closed.entry.state, closed.notify, closed.send]).toEqual(['closed', 'closed', undefined]);
  });

  it('waits for the user instead of continuing when the account ran out of usage', () => {
    const decision = decideTurnEnd(entry({ autoContinues: 2 }), { marker: null, progress: 0, now: 5, quota: true });
    expect([decision.entry.state, decision.notify, decision.send]).toEqual(['waiting_user', 'waiting_user', undefined]);
    expect(isQuotaReply("You've hit your weekly limit · resets Nov 16, 4am (America/Los_Angeles)")).toBe(true);
    expect(isQuotaReply("You've hit your usage limit")).toBe(true);
    expect(isQuotaReply('Claude AI usage limit reached|1763290800')).toBe(true);
    // A real answer that only talks about limits is not a quota notice.
    expect(isQuotaReply(`BC applies a rate limit of 600 calls per minute. ${'Details follow. '.repeat(30)}`)).toBe(
      false
    );
    expect(isQuotaReply('Build passed.')).toBe(false);
  });

  it('waits for the user instead of continuing when the CLI is signed out (weekly maintenance 2026-12-14)', () => {
    const decision = decideTurnEnd(entry({ autoContinues: 4 }), { marker: null, progress: 0, now: 5, login: true });
    expect([decision.entry.state, decision.notify, decision.send]).toEqual(['waiting_user', 'waiting_user', undefined]);
    expect(isLoginReply('OAuth session expired. Please run /login')).toBe(true);
    expect(isLoginReply('API Error: 401 Unauthorized · Please run /login')).toBe(true);
    expect(isLoginReply('Not logged in · Please run /login')).toBe(true);
    expect(isLoginReply('登录已过期，请重新登录')).toBe(true);
    expect(isLoginReply('Build passed.')).toBe(false);
    expect(isLoginReply(`The site returns 401 Unauthorized for guests. ${'Details follow. '.repeat(30)}`)).toBe(false);
    // A finished answer stays finished even when it mentions a login problem.
    expect(decideTurnEnd(entry(), { marker: { state: 'done' }, progress: 0, now: 5, login: true }).entry.state).toBe(
      'done'
    );
  });

  it('reads the error a turn ended with when there is no reply text', () => {
    const turn = readTurn([
      { type: 'text', position: 'right', content: { content: '继续' } },
      {
        type: 'tips',
        position: 'center',
        content: { type: 'error', content: 'OAuth session expired. Please run /login' },
      },
    ]);
    expect(turn).toMatchObject({ reply: '', notice: 'OAuth session expired. Please run /login' });
    expect(readTurn([{ type: 'tips', content: { type: 'success', content: 'Saved' } }]).notice).toBe('');
  });

  it('never follows up after the user pressed stop, until the user writes again', () => {
    expect(decideTurnEnd(entry({ state: 'stopped' }), { marker: null, progress: 0, now: 1 }).send).toBeUndefined();
    expect(userRequest(entry({ state: 'stopped', autoContinues: 7 }), 'c1', 5)).toMatchObject({
      state: 'running',
      autoContinues: 0,
    });
  });

  it('treats its own message as an echo only shortly after sending it', () => {
    expect(isOwnEcho(entry({ sentAt: 1000 }), 2000)).toBe(true);
    expect(isOwnEcho(entry({ sentAt: 1000 }), 1000 + 10 * 60_000)).toBe(false);
    expect(isOwnEcho(entry(), 5)).toBe(false);
  });

  it('resumes open tasks after a restart, waits for scheduled ones, drops stale ones and keeps finished ones', () => {
    const now = 10 * RESUME_MAX_AGE_MS;
    const ledger: TaskLedger = {
      cut: entry({ conversationId: 'cut', updatedAt: now - 1 }),
      install: entry({ conversationId: 'install', state: 'waiting_restart', updatedAt: now - 1 }),
      soon: entry({ conversationId: 'soon', state: 'waiting_later', resumeAt: now + 60_000, updatedAt: now - 1 }),
      old: entry({ conversationId: 'old', updatedAt: now - RESUME_MAX_AGE_MS - 1 }),
      asked: entry({ conversationId: 'asked', state: 'waiting_user', updatedAt: now - 1 }),
    };
    const { resume, later, keep } = selectOpenTasks(ledger, now);
    expect(resume.map((row) => row.conversationId).toSorted()).toEqual(['cut', 'install']);
    expect(later.map((row) => row.conversationId)).toEqual(['soon']);
    expect(Object.keys(keep).toSorted()).toEqual(['asked', 'cut', 'install', 'soon']);
  });

  it('leaves team members and health checks alone', () => {
    expect(isFollowed({ source: 'team' })).toBe(false);
    expect(isFollowed({ extra: { teamId: 't' } })).toBe(false);
    expect(isFollowed({ extra: { is_health_check: true } })).toBe(false);
    expect(isFollowed({ source: 'workbarn', extra: { workspace: 'D:/p' } })).toBe(true);
  });

  it('leaves Auto workers to their dispatcher (no automatic "continue")', () => {
    expect(isFollowed({ extra: { workspace: 'D:/p', workbarn_auto_worker: 'root-1' } })).toBe(false);
    expect(isFollowed({ extra: { workspace: 'D:/p', workbarn_auto_worker: '' } })).toBe(true);
  });

  it('reads the last reply and the newest checklist progress', () => {
    const messages = [
      { type: 'text', position: 'right', content: { content: 'old ask' } },
      {
        type: 'tool_call',
        content: {
          name: 'mcp__workbarn_project_memory__plan_update',
          args: {
            items: [
              { content: 'a', status: 'completed' },
              { content: 'b', status: 'in_progress' },
            ],
          },
        },
      },
      { type: 'text', position: 'right', content: { content: 'do it' } },
      { type: 'text', position: 'left', content: { content: 'working' } },
      { type: 'tool_call', content: { name: 'Bash', args: {} } },
      { type: 'text', position: 'left', content: { content: 'all done\n<!--task:done-->' } },
    ];
    expect(readTurn(messages)).toEqual({ reply: 'all done\n<!--task:done-->', progress: 1, notice: '' });
    expect(readTurn([{ type: 'text', position: 'right', content: { content: 'hi' } }])).toEqual({
      reply: '',
      progress: 0,
      notice: '',
    });
  });
});

describe('TaskLoopService', () => {
  let close: (() => Promise<void>) | null = null;
  let service: TaskLoopService | null = null;

  afterEach(async () => {
    service?.stop();
    service = null;
    await close?.();
    close = null;
  });

  /** A fake backend: conversations, their messages, and the POSTs Workbarn makes. */
  async function backend(
    conversations: Record<string, object>,
    messages: Record<string, object[]> = {}
  ): Promise<{ port: number; posts: Array<{ url: string; body: { content?: string } }> }> {
    const posts: Array<{ url: string; body: { content?: string } }> = [];
    const server = http.createServer((request, response) => {
      const url = request.url ?? '';
      if (request.method === 'POST') {
        let raw = '';
        request.on('data', (chunk) => (raw += chunk));
        request.on('end', () => {
          posts.push({ url, body: raw ? JSON.parse(raw) : {} });
          response.end(JSON.stringify({ success: true, data: {} }));
        });
        return;
      }
      const list = url.match(/^\/api\/conversations\/([^/?]+)\/messages/);
      if (list) {
        response.end(JSON.stringify({ success: true, data: { items: messages[decodeURIComponent(list[1])] ?? [] } }));
        return;
      }
      const page = url.match(/^\/api\/conversations\?limit=\d+(?:&cursor=(.+))?$/);
      if (page) {
        // Two rows a page, so that a reader that stops at the first page is caught.
        const rows = Object.entries(conversations).map(([id, value]) => ({ id, ...value }));
        const from = page[1] ? rows.findIndex((row) => row.id === decodeURIComponent(page[1])) + 1 : 0;
        const data = { items: rows.slice(from, from + 2), has_more: from + 2 < rows.length };
        response.end(JSON.stringify({ success: true, data }));
        return;
      }
      const id = decodeURIComponent(url.match(/^\/api\/conversations\/([^/?]+)$/)?.[1] ?? '');
      if (!conversations[id]) {
        response.statusCode = 404;
        response.end('{}');
        return;
      }
      response.end(JSON.stringify({ success: true, data: conversations[id] }));
    });
    const sockets = new WebSocketServer({ server, path: '/ws' });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    close = () =>
      new Promise<void>((resolve) => {
        sockets.close();
        server.close(() => resolve());
      });
    return { port: (server.address() as AddressInfo).port, posts };
  }
  const ledgerFile = (content?: object): string => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'task-loop-')), 'tasks.json');
    if (content) fs.writeFileSync(file, JSON.stringify(content));
    return file;
  };
  const sent = (posts: Array<{ url: string; body: { content?: string } }>) =>
    posts.filter((post) => post.url.endsWith('/messages')).map((post) => post.url.split('/')[3]);

  it('after a restart resumes open tasks of idle conversations only', async () => {
    const now = Date.now();
    const { port, posts } = await backend({
      cut: { source: 'workbarn', extra: {}, runtime: { is_processing: false } },
      install: { source: 'workbarn', extra: {}, runtime: { is_processing: false } },
      busy: { source: 'workbarn', extra: {}, runtime: { is_processing: true } },
      member: { source: 'workbarn', extra: { team_id: 't' }, runtime: { is_processing: false } },
    });
    const file = ledgerFile({
      cut: entry({ conversationId: 'cut', updatedAt: now }),
      install: entry({ conversationId: 'install', state: 'waiting_restart', updatedAt: now }),
      busy: entry({ conversationId: 'busy', updatedAt: now }),
      member: entry({ conversationId: 'member', updatedAt: now }),
      gone: entry({ conversationId: 'gone', updatedAt: now }),
      asked: entry({ conversationId: 'asked', state: 'waiting_user', updatedAt: now }),
    });
    service = new TaskLoopService(file, port);
    await service.start();
    expect(sent(posts).toSorted()).toEqual(['cut', 'install']);
    expect(
      posts.filter((post) => post.url.endsWith('/messages')).every((post) => post.body.content === RESUME_MESSAGE)
    ).toBe(true);
    expect(posts.some((post) => post.url.endsWith('/runtime/ensure'))).toBe(true);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as TaskLedger;
    expect(Object.keys(saved).toSorted()).toEqual(['asked', 'busy', 'cut', 'install']);
    expect(saved.cut.sentAt).toBeGreaterThan(0);
  });

  it('continues a reply that ended without a status line, and stops following once it is done', async () => {
    const messages: Record<string, object[]> = {
      c1: [
        { type: 'text', position: 'right', content: { content: 'build it' } },
        { type: 'text', position: 'left', content: { content: 'started the build' } },
      ],
    };
    const { port, posts } = await backend(
      { c1: { source: 'workbarn', extra: {}, runtime: { is_processing: false } } },
      messages
    );
    const notices: string[] = [];
    service = new TaskLoopService(ledgerFile(), port, (kind) => notices.push(kind), 10);
    await service.start();
    await service.handleEvent({ name: 'message.userCreated', data: { conversation_id: 'c1' } });
    await service.handleEvent({ name: 'turn.completed', data: { conversation_id: 'c1' } });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(sent(posts)).toEqual(['c1']);
    expect(posts.find((post) => post.url.endsWith('/messages'))?.body.content).toContain(`1/${MAX_AUTO_CONTINUES}`);
    expect(service.status('c1')?.autoContinues).toBe(1);

    // The follow-up's echo is not a new request; the next reply says it is done.
    await service.handleEvent({ name: 'message.userCreated', data: { conversation_id: 'c1' } });
    expect(service.status('c1')?.autoContinues).toBe(1);
    messages.c1.push({ type: 'text', position: 'left', content: { content: 'Build passed.\n<!--task:done-->' } });
    await service.handleEvent({ name: 'turn.completed', data: { conversation_id: 'c1' } });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect([service.status('c1')?.state, notices]).toEqual(['done', ['done']]);
    expect(sent(posts)).toEqual(['c1']);
  });

  it('sends nothing more after the user pressed stop', async () => {
    const { port, posts } = await backend(
      { c1: { source: 'workbarn', extra: {}, runtime: { is_processing: false } } },
      { c1: [{ type: 'text', position: 'left', content: { content: 'half way' } }] }
    );
    service = new TaskLoopService(ledgerFile(), port, () => {}, 10);
    await service.start();
    await service.handleEvent({ name: 'message.userCreated', data: { conversation_id: 'c1' } });
    service.stopFollowing('c1');
    await service.handleEvent({ name: 'turn.completed', data: { conversation_id: 'c1' } });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect([sent(posts), service.status('c1')?.state]).toEqual([[], 'stopped']);
  });

  it('stops continuing a reply that only says the account ran out of usage', async () => {
    const { port, posts } = await backend(
      { c1: { source: 'workbarn', extra: {}, runtime: { is_processing: false } } },
      { c1: [{ type: 'text', position: 'left', content: { content: "You've hit your weekly limit · resets Nov 16" } }] }
    );
    const notices: string[] = [];
    service = new TaskLoopService(ledgerFile(), port, (kind) => notices.push(kind), 10);
    await service.start();
    await service.handleEvent({ name: 'message.userCreated', data: { conversation_id: 'c1' } });
    await service.handleEvent({ name: 'turn.completed', data: { conversation_id: 'c1' } });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect([sent(posts), service.status('c1')?.state, notices]).toEqual([[], 'waiting_user', ['waiting_user']]);
  });

  it('leaves an earlier part alone once another agent continues the conversation', async () => {
    const conversations: Record<string, { source: string; extra: Record<string, unknown>; runtime: object }> = {
      root: { source: 'workbarn', extra: {}, runtime: { is_processing: false } },
      part2: { source: 'workbarn', extra: { workbarn_thread: 'root' }, runtime: { is_processing: false } },
      part3: { source: 'workbarn', extra: { workbarn_thread: 'root' }, runtime: { is_processing: false } },
    };
    const half = [{ type: 'text', position: 'left', content: { content: 'half way' } }];
    const { port, posts } = await backend(conversations, { root: half, part2: half, part3: half });
    service = new TaskLoopService(ledgerFile(), port, () => {}, 50);
    await service.start();
    for (const id of ['root', 'part2']) {
      await service.handleEvent({ name: 'message.userCreated', data: { conversation_id: id } });
      await service.handleEvent({ name: 'turn.completed', data: { conversation_id: id } });
    }
    // The switch lands while the follow-ups wait: root lists part2 and part3, so only part3 is followed.
    conversations.root.extra.workbarn_thread_parts = ['part2', 'part3'];
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(sent(posts)).toEqual([]);
    expect([service.status('root')?.state, service.status('part2')?.state]).toEqual(['stopped', 'stopped']);
    await service.handleEvent({ name: 'message.userCreated', data: { conversation_id: 'part3' } });
    await service.handleEvent({ name: 'turn.completed', data: { conversation_id: 'part3' } });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(sent(posts)).toEqual(['part3']);
  });

  it('takes a part off "waiting for the user" once the user went on in a newer part', async () => {
    const part = { source: 'workbarn', extra: { workbarn_thread: 'root' }, runtime: { is_processing: false } };
    const conversations = {
      root: { source: 'workbarn', extra: { workbarn_thread_parts: ['a', 'b'] as string[] } },
      a: part,
      b: part,
      c: part,
      alone: { source: 'workbarn', extra: {} },
    };
    const now = Date.now();
    const waiting = (conversationId: string) =>
      entry({ conversationId, state: 'waiting_user', turnOpen: false, startedAt: now, updatedAt: now });
    const { port } = await backend(conversations, {
      c: [{ type: 'text', position: 'left', content: { content: 'ok\n<!--task:done-->' } }],
    });
    service = new TaskLoopService(
      ledgerFile({ a: waiting('a'), b: waiting('b'), alone: waiting('alone') }),
      port,
      () => {},
      50
    );
    const states = () => ['a', 'b', 'c', 'alone'].map((id) => service?.status(id)?.state);
    // Left over from before the start: `b` had already taken over from `a`.
    await service.start();
    await expect.poll(states).toEqual(['stopped', 'waiting_user', undefined, 'waiting_user']);
    // The user goes on in `c`; the thread lists it only after its first message.
    await service.handleEvent({ name: 'message.userCreated', data: { conversation_id: 'c' } });
    conversations.root.extra.workbarn_thread_parts.push('c');
    await service.handleEvent({ name: 'turn.completed', data: { conversation_id: 'c' } });
    expect(states()).toEqual(['stopped', 'stopped', 'done', 'waiting_user']);
  });

  it('does the same for conversations of the Messages page, whose root lists no parts', async () => {
    const chat = (created_at: number, thread?: string) => ({
      source: 'workbarn',
      created_at,
      extra: { workbarn_inbox: 'all', ...(thread ? { workbarn_thread: thread } : {}) },
      runtime: { is_processing: false },
    });
    // Newest first, as the backend lists them.
    const conversations: Record<string, object> = {
      other: chat(9),
      b: chat(3, 'root'),
      a: chat(2, 'root'),
      root: chat(1),
    };
    const now = Date.now();
    const waiting = (conversationId: string) =>
      entry({ conversationId, state: 'waiting_user', turnOpen: false, startedAt: now, updatedAt: now });
    const { port } = await backend(conversations);
    service = new TaskLoopService(
      ledgerFile({ root: waiting('root'), a: waiting('a'), b: waiting('b'), other: waiting('other') }),
      port,
      () => {},
      50
    );
    const states = () => ['root', 'a', 'b', 'other'].map((id) => service?.status(id)?.state);
    await service.start();
    await expect.poll(states).toEqual(['stopped', 'stopped', 'waiting_user', 'waiting_user']);
    // The user goes on in a new part.
    conversations.c = chat(10, 'root');
    await service.handleEvent({ name: 'message.userCreated', data: { conversation_id: 'c' } });
    expect(states()).toEqual(['stopped', 'stopped', 'stopped', 'waiting_user']);
  });
});
