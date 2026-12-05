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
