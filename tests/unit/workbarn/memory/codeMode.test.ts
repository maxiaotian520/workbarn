import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KnowledgeService } from '@/process/services/workbarn/memory/KnowledgeService';
import { librarySkillDir } from '@/process/services/workbarn/memory/coding/skill';
import { createProject } from '@/process/services/workbarn/memory/projects';

type Prepared = { extra: Record<string, unknown> };
const roots: string[] = [];
const services: KnowledgeService[] = [];
const backendPort = globalThis as typeof globalThis & { __backendPort?: number };

function setup(): {
  knowledge: KnowledgeService;
  workspace: string;
  other: string;
  calls: Array<[string, RequestInit?]>;
} {
  const base = path.join(process.cwd(), 'reports');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'code-mode-'));
  roots.push(root);
  const workspace = path.join(root, 'repo');
  const other = path.join(root, 'notes');
  fs.mkdirSync(workspace);
  fs.mkdirSync(other);
  const knowledge = new KnowledgeService(root, path.join(root, 'desktop'));
  services.push(knowledge);
  const calls: Array<[string, RequestInit?]> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      if (url.endsWith('/api/skills/import')) return new Response('{}', { status: 200 });
      const id = url.split('/').pop();
      return new Response(JSON.stringify({ data: { extra: { workspace: id === 'plain' ? other : workspace } } }), {
        status: 200,
      });
    })
  );
  return { knowledge, workspace, other, calls };
}

const create = async (knowledge: KnowledgeService, extra: Record<string, unknown>): Promise<Prepared> =>
  (await knowledge.prepare('POST', '/api/conversations', { name: 'x', extra })) as Prepared;

beforeEach(() => {
  backendPort.__backendPort = 1;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete backendPort.__backendPort;
  for (const knowledge of services.splice(0)) knowledge.store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('Code mode on the create and send paths', () => {
  it('marks the folder as a Code project and attaches memory tools and the coding skill for any engine', async () => {
    const { knowledge, workspace, calls } = setup();
    const prepared = await create(knowledge, {
      workspace,
      workbarn_code: true,
      workbarn_engine: 'codex',
      preset_enabled_skills: ['video-reader'],
    });
    expect((await knowledge.store.register(workspace)).code).toBe(true);
    const servers = prepared.extra.selected_session_mcp_servers as Array<{ id: string }>;
    expect(servers.map((server) => server.id)).toContain('workbarn-project-memory');
    expect(prepared.extra.preset_enabled_skills).toEqual(['video-reader', 'coding']);
    const imported = calls.find(([url]) => url.endsWith('/api/skills/import'));
    expect(imported).toBeTruthy();
    const skillPath = JSON.parse(String(imported?.[1]?.body)).skill_path as string;
    expect(fs.readFileSync(path.join(skillPath, 'SKILL.md'), 'utf8')).toContain('name: coding');

    // Later conversations in the same folder are Code conversations too, even without the flag.
    const later = await create(knowledge, { workspace, workbarn_engine: 'codex' });
    expect(later.extra.preset_enabled_skills).toEqual(['coding']);
  });

  it('does not re-import once the skill is in the library, and survives a failed import', async () => {
    const { knowledge, workspace, calls } = setup();
    const library = librarySkillDir(knowledge.database);
    fs.mkdirSync(library, { recursive: true });
    fs.writeFileSync(path.join(library, 'SKILL.md'), '---\nname: coding\n---\n');
    await create(knowledge, { workspace, workbarn_code: true, workbarn_engine: 'codex' });
    expect(calls.some(([url]) => url.endsWith('/api/skills/import'))).toBe(false);

    fs.rmSync(library, { recursive: true });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 500 }))
    );
    const prepared = await create(knowledge, { workspace, workbarn_engine: 'codex' });
    expect(prepared.extra.preset_enabled_skills).toBeUndefined();
    expect(prepared.extra.selected_session_mcp_servers).toBeTruthy();
  });

  it('leaves ordinary folders alone', async () => {
    const { knowledge, other } = setup();
    const prepared = await create(knowledge, { workspace: other, workbarn_engine: 'codex' });
    expect(prepared.extra.preset_enabled_skills).toBeUndefined();
    expect((await knowledge.store.register(other)).code).toBeUndefined();
  });

  it('sends the Code rules with every message in a Code project only', async () => {
    const { knowledge, workspace } = setup();
    await knowledge.store.register(workspace, { code: true });
    const send = async (conversation: string, content: string): Promise<string> =>
      (
        (await knowledge.prepare('POST', `/api/conversations/${conversation}/messages`, { content })) as {
          content: string;
        }
      ).content;
    const first = await send('code-chat', '修一下按钮');
    const second = await send('code-chat', '再看看');
    for (const content of [first, second]) {
      expect(content).toContain('Workbarn Code mode rules');
      expect(content).toContain('说人话');
    }
    expect(await send('plain', '普通对话')).not.toContain('Workbarn Code mode rules');
    expect(await send('code-chat', '/compact')).toBe('/compact');
  });
});

describe('Code rules are a per-project switch', () => {
  it('creates projects with or without Code rules and never asks to convert', async () => {
    const { knowledge, workspace, other } = setup();
    const store = knowledge.store;
    const allow = (root: string): string => root;
    const base = path.dirname(workspace);
    const code = await createProject(store, base, { mode: 'existing', root: workspace, code: true }, allow);
    expect(code.code).toBe(true);
    const plain = await createProject(store, base, { mode: 'existing', root: other }, allow);
    expect(plain.code).toBeUndefined();

    // Opening a folder again without ticking Code rules keeps the setting it already has.
    const reopened = await createProject(store, base, { mode: 'existing', root: workspace }, allow);
    expect(reopened.code).toBe(true);
    // Ticking it for an existing project turns the rules on, with no confirmation step.
    const switched = await createProject(store, base, { mode: 'existing', root: other, code: true }, allow);
    expect(switched.code).toBe(true);
    // The project menu's switch turns them off again.
    expect((await store.register(other, { sidebar: true, code: false })).code).toBeUndefined();
    expect(store.find(other)?.code).toBeUndefined();
    expect(store.find(workspace)?.code).toBe(true);
    expect(store.find(path.join(workspace, 'missing'))).toBeUndefined();
  });

  it('a brand-new folder can start with Code rules on', async () => {
    const { knowledge, workspace } = setup();
    const project = await createProject(
      knowledge.store,
      path.dirname(workspace),
      { mode: 'new', name: 'engine', code: true },
      (root) => root
    );
    expect(project.code).toBe(true);
    expect(project.sidebar).toBe(true);
  });
});
