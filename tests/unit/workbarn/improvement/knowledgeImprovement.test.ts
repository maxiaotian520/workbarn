import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KnowledgeService } from '@/process/services/workbarn/memory/KnowledgeService';

type Prepared = {
  assistant: { conversation_overrides: { permission?: string } };
  extra: { selected_session_mcp_servers: Array<{ id: string; transport: { args: string[] } }> };
};

const roots: string[] = [];
const services: KnowledgeService[] = [];
function service(): { knowledge: KnowledgeService; root: string } {
  const base = path.join(process.cwd(), 'reports');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'knowledge-improvement-'));
  roots.push(root);
  const knowledge = new KnowledgeService(root, path.join(root, 'desktop'));
  services.push(knowledge);
  return { knowledge, root };
}
afterEach(() => {
  for (const knowledge of services.splice(0)) knowledge.store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const body = (root: string, extra: Record<string, unknown>) => ({
  name: 'Fix the inbox',
  assistant: { id: 'claude', conversation_overrides: { permission: 'bypassPermissions', model: 'opus' } },
  extra: { workspace: root, ...extra },
});

describe('improvement-workbench conversations in the platform root', () => {
  it('keeps the full-permission mode instead of forcing read-only or plan', async () => {
    const { knowledge, root } = service();
    const prepared = (await knowledge.prepare(
      'POST',
      '/api/conversations',
      body(root, { workbarn_improvement: 'workbarn', workbarn_engine: 'claude' })
    )) as Prepared;
    expect(prepared.assistant.conversation_overrides.permission).toBe('bypassPermissions');
  });

  it('attaches the platform memory server, as self-improve chats get it', async () => {
    const { knowledge, root } = service();
    const prepared = (await knowledge.prepare(
      'POST',
      '/api/conversations',
      body(root, { workbarn_improvement: 'apps', workbarn_engine: 'codex' })
    )) as Prepared;
    const memory = prepared.extra.selected_session_mcp_servers.find((row) => row.id === 'workbarn-project-memory');
    expect(memory?.transport.args).toContain('platform');
  });

  it('still forces the older self-improve chats to read-only (backend lookup required)', async () => {
    const { knowledge, root } = service();
    await expect(
      knowledge.prepare('POST', '/api/conversations', body(root, { workbarn_mode: 'self-improve' }))
    ).rejects.toThrow(/backend is not ready/);
  });
});

describe('Auto agent: caller identity and worker memory', () => {
  const argAfter = (args: string[], flag: string): string | undefined => args[args.indexOf(flag) + 1];

  it('gives a new conversation’s memory server a caller key and links it to the created id', async () => {
    const { knowledge, root } = service();
    const prepared = (await knowledge.prepare(
      'POST',
      '/api/conversations',
      body(root, { workbarn_improvement: 'apps', workbarn_engine: 'claude' })
    )) as Prepared;
    const args = prepared.extra.selected_session_mcp_servers.find((row) => row.id === 'workbarn-project-memory')!
      .transport.args;
    const key = argAfter(args, '--caller');
    expect(key).toMatch(/^new:[0-9a-f-]{36}$/);
    const linked: Array<[string, string]> = [];
    knowledge.memoryCallerLinked = (from, id) => linked.push([from, id]);
    knowledge.linkBrowserCaller(prepared, { data: { id: 'conv-9' } });
    expect(linked).toEqual([[key, 'conv-9']]);
    // An existing conversation's server names the conversation itself.
    expect(knowledge.memoryServer('platform', 'codex', undefined, undefined, 'conv-9').transport.args).toEqual(
      expect.arrayContaining(['--caller', 'conv-9'])
    );
  });

  it('files an Auto worker under its dispatcher’s scope instead of registering its worktree', async () => {
    const { knowledge, root } = service();
    const worktree = path.join(root, '.workbarn', 'worktrees', 't1');
    fs.mkdirSync(worktree, { recursive: true });
    expect((await knowledge.store.register(root)).id).toBe('platform');
    const before = knowledge.store.projects().length;
    const prepared = (await knowledge.prepare('POST', '/api/conversations', {
      name: 'Auto · part',
      assistant: { id: 'codex', conversation_overrides: { permission: 'yolo' } },
      extra: {
        workspace: worktree,
        workbarn_engine: 'codex',
        workbarn_auto_worker: 'root-1',
        workbarn_auto_scope: 'platform',
      },
    })) as Prepared;
    const args = prepared.extra.selected_session_mcp_servers.find((row) => row.id === 'workbarn-project-memory')!
      .transport.args;
    expect(argAfter(args, '--scope')).toBe('platform');
    expect(knowledge.store.projects().length).toBe(before);
    expect(knowledge.conversationScope({ workspace: worktree, workbarn_auto_scope: 'platform' })).toBe('platform');
  });
});
