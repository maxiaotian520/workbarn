import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KnowledgeService } from '@/process/services/workbarn/memory/KnowledgeService';
import { AppsService } from '@/process/services/workbarn/workspace/AppsService';
import { appChat } from '@/process/services/workbarn/workspace/policy';

const roots: string[] = [];
const services: KnowledgeService[] = [];
afterEach(() => {
  for (const knowledge of services.splice(0)) knowledge.store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** A platform root with one app folder; apps share the knowledge service's memory store, as in the app. */
function fixture(): { knowledge: KnowledgeService; apps: AppsService; root: string; workspace: string } {
  const base = path.join(process.cwd(), 'reports');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'app-chat-'));
  roots.push(root);
  const workspace = path.join(root, 'trading');
  fs.mkdirSync(workspace);
  const knowledge = new KnowledgeService(root, path.join(root, 'desktop'));
  services.push(knowledge);
  return { knowledge, apps: new AppsService(knowledge.store), root, workspace };
}
const install = (apps: AppsService, workspace: string, extra: Record<string, unknown> = {}) =>
  apps.install({ name: 'Lab', workspace, url: 'http://127.0.0.1:8787/lab', ...extra }, (value) => value);
const registry = (apps: AppsService) => path.join(apps.directory, 'registry.json');

describe('app chat settings validation', () => {
  it('keeps known settings, trims and de-duplicates lists, drops unknown keys', () => {
    expect(
      appChat({
        mcp: [' stock-notes ', 'stock-notes'],
        contextFiles: ['KNOWLEDGE.md', 'docs/notes.md'],
        instructions: '  Never place orders.  ',
        permission: 'auto',
        extra: true,
      })
    ).toEqual({
      mcp: ['stock-notes'],
      contextFiles: ['KNOWLEDGE.md', 'docs/notes.md'],
      instructions: 'Never place orders.',
      permission: 'auto',
    });
  });
  it.each([
    [{ contextFiles: ['C:\\secrets.txt'] }, 'relative'],
    [{ contextFiles: ['/etc/passwd'] }, 'relative'],
    [{ contextFiles: ['../other/KNOWLEDGE.md'] }, 'relative'],
    [{ permission: 'yolo' }, 'permission'],
    [{ mcp: 'stock-notes' }, 'list'],
    [{ instructions: 'x'.repeat(20001) }, 'instructions'],
    ['auto', 'Invalid chat settings'],
  ])('rejects %j', (value, message) => {
    expect(() => appChat(value)).toThrow(message);
  });
});

describe('app registry chat block', () => {
  it('saves chat settings and keeps them when the app is edited without them', async () => {
    const { apps, workspace } = fixture();
    const app = await install(apps, workspace, { chat: { mcp: ['stock-notes'], permission: 'auto' } });
    await install(apps, workspace, { name: 'Renamed' });
    expect(apps.get(app.id).chat).toEqual({ mcp: ['stock-notes'], permission: 'auto' });
  });
  it('removes chat settings on request', async () => {
    const { apps, workspace } = fixture();
    const app = await install(apps, workspace, { chat: { permission: 'auto' } });
    await install(apps, workspace, { chat: null });
    expect(apps.get(app.id).chat).toBeUndefined();
  });
  it('refuses invalid chat settings without writing the registry', async () => {
    const { apps, workspace } = fixture();
    await expect(install(apps, workspace, { chat: { contextFiles: ['..\\x'] } })).rejects.toThrow('relative');
    expect(apps.list()).toEqual([]);
  });
  it('still lists older entries without chat, and entries whose hand-edited chat is invalid', async () => {
    const { apps, workspace } = fixture();
    const app = await install(apps, workspace);
    const saved = JSON.parse(fs.readFileSync(registry(apps), 'utf8')) as { apps: Array<Record<string, unknown>> };
    saved.apps.push({ ...saved.apps[0], id: 'app_broken', chat: { permission: 'always' } });
    fs.writeFileSync(registry(apps), JSON.stringify(saved));
    expect(apps.list().map((row) => [row.id, row.chat])).toEqual([
      [app.id, undefined],
      ['app_broken', undefined],
    ]);
  });
});

describe('app chat context', () => {
  it('puts the instructions and the context file text into the hidden context', async () => {
    const { apps, workspace } = fixture();
    fs.writeFileSync(path.join(workspace, 'KNOWLEDGE.md'), '\uFEFF# Lab knowledge\nRULE_42');
    const app = await install(apps, workspace, {
      chat: { contextFiles: ['KNOWLEDGE.md'], instructions: 'Never place orders.', mcp: ['stock-notes'] },
    });
    const context = apps.chatContext(app.id);
    expect(context).toMatchObject({ mcp: ['stock-notes'], permission: 'ask', missing: [] });
    expect(context.context).toContain('Never place orders.');
    expect(context.context).toContain('<file path="KNOWLEDGE.md">\n# Lab knowledge\nRULE_42\n</file>');
  });
  it('reports missing context files instead of failing', async () => {
    const { apps, workspace } = fixture();
    const app = await install(apps, workspace, { chat: { contextFiles: ['missing.md'] } });
    expect(apps.chatContext(app.id).missing).toEqual(['missing.md']);
  });
  it('gives an app without chat settings only its project folder', async () => {
    const { apps, workspace } = fixture();
    const app = await install(apps, workspace);
    const context = apps.chatContext(app.id);
    expect([context.mcp, context.permission, context.context.includes(workspace)]).toEqual([[], 'ask', true]);
  });
  it('fails closed for an unknown app', () => {
    expect(() => fixture().apps.chatContext('app_missing')).toThrow('Unknown');
  });
});

describe('conversations handed over to an app’s project chat', () => {
  const inbox = (apps: AppsService, id: string) => path.join(apps.directory, 'chat-handovers', id);
  const put = (apps: AppsService, id: string, name: string, body: unknown): void => {
    fs.mkdirSync(inbox(apps, id), { recursive: true });
    fs.writeFileSync(path.join(inbox(apps, id), name), typeof body === 'string' ? body : JSON.stringify(body));
  };
  it('lists the waiting ones, oldest name first, with the agent they name', async () => {
    const { apps, workspace } = fixture();
    const app = await install(apps, workspace);
    put(apps, app.id, 'b-second.json', { request: ' Second ', engine: 'codex', model: 'gpt', effort: 'high' });
    put(apps, app.id, 'a-first.json', { request: 'First', engine: 'someone-else' });
    expect(apps.chatHandovers(app.id)).toEqual([
      { key: 'a-first', request: 'First' },
      { key: 'b-second', request: 'Second', engine: 'codex', model: 'gpt', effort: 'high' },
    ]);
  });
  it('leaves out files it cannot use without deleting them, and is empty when nothing waits', async () => {
    const { apps, workspace } = fixture();
    const app = await install(apps, workspace);
    expect(apps.chatHandovers(app.id)).toEqual([]);
    put(apps, app.id, 'broken.json', '{not json');
    put(apps, app.id, 'empty.json', { request: '   ' });
    put(apps, app.id, 'notes.txt', 'not a handover');
    expect(apps.chatHandovers(app.id)).toEqual([]);
    expect(fs.readdirSync(inbox(apps, app.id)).toSorted()).toEqual(['broken.json', 'empty.json', 'notes.txt']);
  });
  it('is not offered again once its conversation was started', async () => {
    const { apps, workspace } = fixture();
    const app = await install(apps, workspace);
    put(apps, app.id, 'resume-chat.json', { request: 'Carry on' });
    apps.chatHandoverDone(app.id, 'resume-chat');
    expect(apps.chatHandovers(app.id)).toEqual([]);
    // Done twice (the dock asked again) is harmless.
    apps.chatHandoverDone(app.id, 'resume-chat');
  });
  it('fails closed for an unknown app and for a key that is not a plain name', async () => {
    const { apps, workspace } = fixture();
    const app = await install(apps, workspace);
    expect(() => apps.chatHandovers('app_missing')).toThrow('Unknown');
    expect(() => apps.chatHandoverDone(app.id, '..\\..\\registry')).toThrow('Unknown handover');
  });
});

describe('app conversation project memory', () => {
  type Prepared = { extra: { selected_session_mcp_servers: Array<{ id: string; transport: { args: string[] } }> } };
  it("binds a dock conversation to the app's project, not the platform's", async () => {
    const { knowledge, apps, workspace } = fixture();
    const app = await install(apps, workspace);
    const prepared = (await knowledge.prepare('POST', '/api/conversations', {
      name: 'Why did swing lose?',
      assistant: { id: 'claude', conversation_overrides: { model: 'opus' } },
      extra: { workspace: app.workspace, workbarn_app: app.id, workbarn_engine: 'claude' },
    })) as Prepared;
    const memory = prepared.extra.selected_session_mcp_servers.find((row) => row.id === 'workbarn-project-memory');
    const args = memory?.transport.args ?? [];
    expect([args[args.indexOf('--scope') + 1], app.projectId === 'platform']).toEqual([app.projectId, false]);
  });
});
