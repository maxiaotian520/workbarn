import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskLoopService, type TaskEntry, type TaskTurnInfo } from '@process/startup/taskLoop';

/** What the desk assistant needs from the task follow-up: the whole ledger, and a call on every change. */
describe('TaskLoopService for views that list every task', () => {
  let close: (() => Promise<void>) | null = null;
  let service: TaskLoopService | null = null;
  let directory: string | null = null;

  afterEach(async () => {
    service?.stop();
    service = null;
    await close?.();
    close = null;
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
    directory = null;
  });

  /** A fake backend with one conversation and its messages. */
  async function backend(messages: object[]): Promise<number> {
    const server = http.createServer((request, response) => {
      const url = request.url ?? '';
      if (request.method === 'POST') {
        request.resume();
        request.on('end', () => response.end(JSON.stringify({ success: true, data: {} })));
        return;
      }
      if (/\/messages/.test(url)) {
        response.end(JSON.stringify({ success: true, data: { items: messages } }));
        return;
      }
      response.end(
        JSON.stringify({
          success: true,
          data: { name: 'Build the shop', source: 'workbarn', extra: {}, runtime: { is_processing: false } },
        })
      );
    });
    const sockets = new WebSocketServer({ server, path: '/ws' });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    close = () =>
      new Promise<void>((resolve) => {
        sockets.close();
        server.close(() => resolve());
      });
    return (server.address() as AddressInfo).port;
  }

  const ledgerFile = (content?: Record<string, TaskEntry>): string => {
    // Inside the repository's ignored cache folder, and removed after each test.
    const base = path.join(process.cwd(), 'node_modules', '.cache');
    fs.mkdirSync(base, { recursive: true });
    directory = fs.mkdtempSync(path.join(base, 'desk-task-loop-'));
    const file = path.join(directory, 'tasks.json');
    if (content) fs.writeFileSync(file, JSON.stringify(content));
    return file;
  };

  const waiting: TaskEntry = {
    conversationId: 'asked',
    state: 'waiting_user',
    startedAt: Date.now() - 5000,
    updatedAt: Date.now() - 1000,
    turnOpen: false,
    autoContinues: 0,
    progress: 0,
  };

  it('lists the tasks kept from the previous run, and new ones as they start', async () => {
    const port = await backend([]);
    service = new TaskLoopService(ledgerFile({ asked: waiting }), port, () => {}, 10_000);
    await service.start();
    await service.handleEvent({ name: 'message.userCreated', data: { conversation_id: 'fresh' } });
    const states = Object.fromEntries(service.list().map((entry) => [entry.conversationId, entry.state]));
    expect(states).toEqual({ asked: 'waiting_user', fresh: 'running' });
  });

  it('hands out copies, so a view cannot change the ledger by accident', async () => {
    const port = await backend([]);
    service = new TaskLoopService(ledgerFile({ asked: waiting }), port, () => {}, 10_000);
    await service.start();
    service.list()[0].state = 'done';
    expect(service.status('asked')?.state).toBe('waiting_user');
  });

  it('is empty before anything happened', async () => {
    const port = await backend([]);
    service = new TaskLoopService(ledgerFile(), port, () => {}, 10_000);
    await service.start();
    expect(service.list()).toEqual([]);
  });

  it('tells listeners when a task starts and what the reply said when it ends', async () => {
    const port = await backend([
      { type: 'text', position: 'right', content: { content: 'build it' } },
      { type: 'text', position: 'left', content: { content: 'Which colour?\n<!--task:waiting_user-->' } },
    ]);
    service = new TaskLoopService(ledgerFile(), port, () => {}, 10_000);
    await service.start();
    const turns: Array<TaskTurnInfo | undefined> = [];
    service.onChange((turn) => turns.push(turn));

    await service.handleEvent({ name: 'message.userCreated', data: { conversation_id: 'c1' } });
    expect(turns).toEqual([undefined]);

    await service.handleEvent({ name: 'turn.completed', data: { conversation_id: 'c1' } });
    // The status line is for Workbarn, not for the reader.
    expect(turns.at(-1)).toEqual({ conversationId: 'c1', name: 'Build the shop', reply: 'Which colour?' });
    expect(service.status('c1')?.state).toBe('waiting_user');
  });

  it('stops telling a listener that unsubscribed, and survives one that throws', async () => {
    const port = await backend([]);
    service = new TaskLoopService(ledgerFile(), port, () => {}, 10_000);
    await service.start();
    let calls = 0;
    const off = service.onChange(() => {
      calls += 1;
    });
    service.onChange(() => {
      throw new Error('broken view');
    });
    await service.handleEvent({ name: 'message.userCreated', data: { conversation_id: 'c1' } });
    off();
    await service.handleEvent({ name: 'message.userCreated', data: { conversation_id: 'c2' } });
    expect([calls, service.list().length]).toEqual([1, 2]);
  });
});
