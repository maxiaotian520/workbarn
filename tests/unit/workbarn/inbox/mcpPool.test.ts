import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createMcpPool,
  isConnectionFailure,
  type PoolClient,
  type PoolConnection,
  type PoolToolResult,
} from '@/process/services/workbarn/updates/inbox/mcpPool';

const outlook: PoolConnection = { command: 'node.exe', args: ['guard.mjs', 'ms365'], env: { CACHE: 'x' } };
const outlookHtml: PoolConnection = { ...outlook, env: { CACHE: 'x', MS365_MCP_BODY_FORMAT: 'html' } };
const gmail: PoolConnection = { command: 'node.exe', args: ['gmail.mjs'], env: {} };

type Fake = PoolClient & { closed: boolean; calls: string[] };

describe('MCP connection pool (Messages page)', () => {
  let made: Fake[];
  let answer: (tool: string) => Promise<PoolToolResult>;
  let connect: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.useFakeTimers();
    made = [];
    answer = async (tool) => ({ text: 'ok:' + tool, isError: false });
    connect = vi.fn(async () => {
      const client: Fake = {
        closed: false,
        calls: [],
        callTool: (name) => {
          client.calls.push(name);
          return answer(name);
        },
        close: async () => {
          client.closed = true;
        },
      };
      made.push(client);
      return client;
    });
  });
  afterEach(() => vi.useRealTimers());
  const pool = () => createMcpPool({ connect, callTimeoutMs: 1000, idleMs: 60_000 });

  it('starts a connection once and reuses it for later calls', async () => {
    const instance = pool();
    expect(await instance.call(outlook, 'list-mail-messages', {})).toBe('ok:list-mail-messages');
    expect(await instance.call(outlook, 'read-mail-text', {})).toBe('ok:read-mail-text');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(made[0].calls).toEqual(['list-mail-messages', 'read-mail-text']);
  });

  it('keeps one connection per command, arguments and environment', async () => {
    const instance = pool();
    await Promise.all([
      instance.call(outlook, 'a', {}),
      instance.call(outlookHtml, 'b', {}),
      instance.call(gmail, 'c', {}),
    ]);
    expect(connect).toHaveBeenCalledTimes(3);
    expect(instance.size()).toBe(3);
  });

  it('closes a connection idle for the idle time, and starts it again when needed', async () => {
    const instance = pool();
    await instance.call(outlook, 'a', {});
    await vi.advanceTimersByTimeAsync(59_000);
    await instance.call(outlook, 'b', {});
    // The idle time counts from the last call.
    await vi.advanceTimersByTimeAsync(59_000);
    expect(made[0].closed).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(made[0].closed).toBe(true);
    expect(instance.size()).toBe(0);
    await instance.call(outlook, 'c', {});
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('keeps the connection when the tool itself reports an error', async () => {
    const instance = pool();
    answer = async () => ({ text: 'Mail not found', isError: true });
    await expect(instance.call(outlook, 'read-mail-text', {})).rejects.toThrow('Mail not found');
    answer = async (tool) => ({ text: 'ok:' + tool, isError: false });
    await instance.call(outlook, 'read-mail-text', {});
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('starts a running connection that broke again, once', async () => {
    const instance = pool();
    await instance.call(outlook, 'a', {});
    let broken = true;
    answer = async (tool) => {
      if (broken) {
        broken = false;
        throw new Error('Connection closed');
      }
      return { text: 'ok:' + tool, isError: false };
    };
    expect(await instance.call(outlook, 'b', {})).toBe('ok:b');
    expect(connect).toHaveBeenCalledTimes(2);
    expect(made[0].closed).toBe(true);
  });

  it('does not retry a connection that cannot be started', async () => {
    const instance = pool();
    connect.mockRejectedValueOnce(new Error('spawn node.exe ENOENT'));
    await expect(instance.call(gmail, 'a', {})).rejects.toThrow('ENOENT');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(instance.size()).toBe(0);
  });

  it('starts again after the connector exited by itself', async () => {
    const instance = pool();
    await instance.call(gmail, 'a', {});
    made[0].onclose?.();
    await instance.call(gmail, 'b', {});
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('drops every connection of a connector after signing in again, and closes all on quit', async () => {
    const instance = pool();
    await Promise.all([
      instance.call(outlook, 'a', {}),
      instance.call(outlookHtml, 'b', {}),
      instance.call(gmail, 'c', {}),
    ]);
    await instance.drop(outlook);
    expect(made.filter((client) => client.closed)).toHaveLength(2);
    expect(instance.size()).toBe(1);
    await instance.closeAll();
    expect(made.every((client) => client.closed)).toBe(true);
    expect(instance.size()).toBe(0);
  });

  it('tells connection failures from tool errors', () => {
    expect(isConnectionFailure(new Error('MCP error -32001: Request timed out'))).toBe(true);
    expect(isConnectionFailure(new Error('write EPIPE'))).toBe(true);
    expect(isConnectionFailure(new Error('Mail not found'))).toBe(false);
  });
});
