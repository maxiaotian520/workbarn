import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HANDOFF_DIR,
  handoffMessage,
  openImprovement,
  queueHandoff,
  takeHandoffs,
  type HandoffDeps,
  type ImprovementHandoff,
} from '@/process/services/workbarn/improvement/handoffs';

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('the hand-over queue', () => {
  it('passes a request from another module to the main process once, oldest first', () => {
    const state = tempDir();
    queueHandoff(state, {
      request: 'Keep app chats inside the app',
      title: 'App chats',
      engine: 'claude',
      effort: 'high',
      from: 'trading app',
    });
    queueHandoff(state, { request: 'Second', title: '', engine: 'codex' });
    const taken = takeHandoffs(state);
    expect(taken.map((row) => row.request)).toEqual(['Keep app chats inside the app', 'Second']);
    expect(taken[0]).toMatchObject({ title: 'App chats', engine: 'claude', effort: 'high', from: 'trading app' });
    // An empty title falls back to the request's first line.
    expect(taken[1].title).toBe('Second');
    expect(takeHandoffs(state)).toEqual([]);
    expect(fs.readdirSync(path.join(state, HANDOFF_DIR))).toEqual([]);
  });

  it('refuses an empty request and drops unreadable files', () => {
    const state = tempDir();
    expect(() => queueHandoff(state, { request: '  ', title: 'x', engine: 'codex' })).toThrow();
    fs.mkdirSync(path.join(state, HANDOFF_DIR), { recursive: true });
    fs.writeFileSync(path.join(state, HANDOFF_DIR, '1-bad.json'), '{not json');
    expect(takeHandoffs(state)).toEqual([]);
    expect(fs.readdirSync(path.join(state, HANDOFF_DIR))).toEqual([]);
  });
});

describe('starting a handed-over request in 「改进 Workbarn」', () => {
  const handoff: ImprovementHandoff = {
    request: 'Stop chats from jumping out of the Messages page',
    title: 'Messages chats stay in place',
    engine: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'high',
    from: 'Messages assistant',
    createdAt: '2026-11-17T00:00:00Z',
  };
  const deps = (): HandoffDeps & { calls: Array<[string, string, unknown]> } => {
    const calls: Array<[string, string, unknown]> = [];
    return {
      calls,
      root: 'D:/Projects/WorkbarnPlatform',
      locale: 'zh-CN',
      backend: vi.fn(async (method: 'GET' | 'POST', relative: string, body?: unknown) => {
        calls.push([method, relative, body]);
        if (relative === '/api/assistants')
          return {
            data: [
              { id: 'bare:c', source: 'generated', enabled: true, agent_id: 'c', agent: { acp_backend: 'claude' } },
              { id: 'bare:x', source: 'generated', enabled: true, agent_id: 'x', agent: { acp_backend: 'codex' } },
              { id: 'preset', source: 'preset', enabled: true, agent: { acp_backend: 'codex' } },
            ],
          };
        if (relative === '/api/agents/management')
          return {
            data: [
              { id: 'x', yolo_id: 'agent-full-access' },
              { id: 'c', yolo_id: 'bypassPermissions' },
            ],
          };
        if (relative === '/api/conversations') return { data: { id: 'new-1' } };
        return {};
      }),
      prepare: vi.fn(async (_method: string, _endpoint: string, body: unknown) => ({
        ...(body as object),
        prepared: true,
      })),
      checkpoint: vi.fn(async () => ({})),
      notify: vi.fn(),
    };
  };

  it('opens a full-permission conversation with the same agent and effort, then sends the request', async () => {
    const d = deps();
    expect(await openImprovement(d, handoff)).toBe('new-1');
    const created = d.calls.find(([, relative]) => relative === '/api/conversations')?.[2] as Record<string, any>;
    expect(created).toMatchObject({
      name: 'Messages chats stay in place',
      prepared: true,
      assistant: {
        id: 'bare:x',
        conversation_overrides: { permission: 'agent-full-access', model: 'gpt-6.2-sol', thought_level: 'high' },
      },
      extra: {
        workspace: 'D:/Projects/WorkbarnPlatform',
        workbarn_improvement: 'workbarn',
        workbarn_handoff_from: 'Messages assistant',
      },
    });
    expect(d.checkpoint).toHaveBeenCalledWith('new-1');
    const sent = d.calls.find(([, relative]) => relative === '/api/conversations/new-1/messages')?.[2] as Record<
      string,
      any
    >;
    expect(sent).toMatchObject({ content: handoffMessage(handoff), prepared: true });
    expect(sent.content).toContain('Stop chats from jumping out of the Messages page');
    expect(d.notify).toHaveBeenCalledWith('new-1', 'Messages chats stay in place');
  });

  it('falls back to another agent without carrying over a model it does not know', async () => {
    const d = deps();
    (d.backend as ReturnType<typeof vi.fn>).mockImplementation(
      async (method: string, relative: string, body?: unknown) => {
        d.calls.push([method, relative, body]);
        if (relative === '/api/assistants')
          return [
            { id: 'bare:c', source: 'generated', enabled: true, agent_id: 'c', agent: { acp_backend: 'claude' } },
          ];
        if (relative === '/api/agents/management') return [{ id: 'c', yolo_id: 'bypassPermissions' }];
        if (relative === '/api/conversations') return { id: 'new-2' };
        return {};
      }
    );
    expect(await openImprovement(d, handoff)).toBe('new-2');
    const created = d.calls.find(([, relative]) => relative === '/api/conversations')?.[2] as Record<string, any>;
    expect(created.assistant).toEqual({
      id: 'bare:c',
      locale: 'zh-CN',
      conversation_overrides: { permission: 'bypassPermissions' },
    });
  });
});
