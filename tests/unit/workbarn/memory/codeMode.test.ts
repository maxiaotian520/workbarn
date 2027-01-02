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

describe('project memory in group chats', () => {
  function team(knowledge: KnowledgeService, extras: Record<string, Record<string, unknown>>): void {
    vi.spyOn(knowledge.store, 'composeContext').mockImplementation(
      (scope, query, conversation) =>
        ({
          text: `MEMORY ${scope} | ${query} | ${conversation}`,
          used: [] as unknown[],
          results: [] as unknown[],
        }) as never
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const id = url.split('/').pop() ?? '';
        if (url.includes('/api/teams/'))
          return new Response(
            JSON.stringify({
              data: {
                assistants: [
                  { role: 'leader', slot_id: 'lead', conversation_id: 'lead-chat' },
                  { role: 'teammate', slot_id: 'mate', conversation_id: 'mate-chat' },
                ],
              },
            })
          );
        return extras[id]
          ? new Response(JSON.stringify({ data: { extra: extras[id] } }))
          : new Response('{}', { status: 404 });
      })
    );
  }

  it('gives the addressed member the memory of its project, searched for what the user wrote', async () => {
    const { knowledge, workspace } = setup();
    team(knowledge, {
      'lead-chat': { workspace, backend: 'claude' },
      'mate-chat': { workspace, backend: 'codex' },
    });
    const scope = (await knowledge.store.register(workspace)).id;
    const ask = '用message模块起草邮件';
    const hidden = `${ask}\n\n<!--workbarn-project-memory:v1-->\nAnswer the user yourself.\n<!--/workbarn-project-memory:v1-->`;
    const send = async (endpoint: string, body: Record<string, unknown>): Promise<Record<string, string>> =>
      (await knowledge.prepare('POST', endpoint, body)) as Record<string, string>;
    const mate = await send('/api/teams/t/agents/mate/messages', { content: hidden });
    expect(mate.content).toContain(`MEMORY ${scope} | ${ask} | mate-chat`);
    expect(mate.content.startsWith(hidden)).toBe(true);
    expect((await send('/api/teams/t/messages', { content: ask })).content).toContain('| lead-chat');
    expect((await send('/api/teams/t/agents/mate/interrupt', { message: ask })).message).toContain('| mate-chat');
    expect((await send('/api/teams/t/agents/mate/messages', { content: '/compact' })).content).toBe('/compact');
  });

  it('still sends when the member cannot be read', async () => {
    const { knowledge, workspace } = setup();
    team(knowledge, { 'lead-chat': { workspace, backend: 'claude' } });
    const body = { content: '用message模块起草邮件' };
    expect(await knowledge.prepare('POST', '/api/teams/t/agents/mate/messages', body)).toEqual(body);
  });

  it('offers a member the memory server of its project, without the dispatcher identity', async () => {
    const { knowledge, workspace } = setup();
    const scope = (await knowledge.store.register(workspace)).id;
    const server = knowledge.memberMemoryServer({ workspace, teamId: 't' }, 'codex');
    expect(server?.name).toBe('workbarn_project_memory');
    expect(server?.args[server.args.indexOf('--scope') + 1]).toBe(scope);
    expect(server?.args).not.toContain('--caller');
    expect(knowledge.memberMemoryServer({ workspace: path.join(workspace, 'unknown') }, 'codex')).toBeUndefined();
  });
});

describe('「强力搜索」 on the send path', () => {
  const conversations: Record<string, Record<string, unknown>> = {};
  const prepareSend = (knowledge: KnowledgeService, conversation: string, content: string): Promise<string> =>
    knowledge
      .prepare('POST', `/api/conversations/${conversation}/messages`, { content })
      .then((value) => (value as { content: string }).content);

  function stub(workspace: string): void {
    Object.assign(conversations, {
      strong: { workspace, workbarn_strong_search: true },
      part: { workspace, workbarn_thread: 'strong' },
      worker: { workspace, workbarn_auto_worker: 'strong' },
      plain: { workspace },
      loose: { workbarn_strong_search: true },
      orphan: { workspace, workbarn_thread: 'gone' },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const id = decodeURIComponent(url.split('/').pop() ?? '');
        const extra = conversations[id];
        return extra
          ? new Response(JSON.stringify({ data: { extra } }), { status: 200 })
          : new Response('{}', { status: 404 });
      })
    );
  }

  it('sends the rules in a conversation that has it on, including its later parts', async () => {
    const { knowledge, workspace } = setup();
    stub(workspace);
    const sent = await Promise.all(['strong', 'part', 'worker'].map((id) => prepareSend(knowledge, id, '帮我查一下')));
    for (const content of sent) {
      expect(content.startsWith('帮我查一下')).toBe(true);
      expect(content).toContain('Workbarn strong search rules');
      expect(content).toContain('用当地语言去当地的地方');
    }
    // A conversation without a folder still gets the rules (and nothing else).
    const loose = await prepareSend(knowledge, 'loose', '查资料');
    expect(loose).toContain('Workbarn strong search rules');
    // Off, an unreadable root, and slash commands: no rules.
    expect(await prepareSend(knowledge, 'plain', '普通对话')).not.toContain('strong search rules');
    expect(await prepareSend(knowledge, 'orphan', '普通对话')).not.toContain('strong search rules');
    expect(await prepareSend(knowledge, 'loose', '/compact')).toBe('/compact');
    expect(await prepareSend(knowledge, 'strong', '/compact')).toBe('/compact');
  });

  it('gives the full rules once and then a reminder, with the full text again every tenth message', async () => {
    const { knowledge, workspace } = setup();
    stub(workspace);
    const sent: string[] = [];
    for (let index = 0; index < 11; index++) sent.push(await prepareSend(knowledge, 'strong', '还有呢'));
    const full = sent.map((content) => content.includes('用当地语言去当地的地方'));
    expect(full).toEqual([true, ...Array.from({ length: 9 }, () => false), true]);
    expect(sent[1]).toContain('「强力搜索」 is still on');
    expect(sent[1]).toContain('strong-search.md');
    // Each conversation counts for itself.
    expect(await prepareSend(knowledge, 'part', '还有呢')).toContain('用当地语言去当地的地方');
  });

  it('sends the rules with group chat messages when the team has it on (stored with its Leader)', async () => {
    const { knowledge, workspace } = setup();
    stub(workspace);
    const known = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const [, on] = url.match(/\/api\/teams\/team-(on|off)$/) ?? [];
        if (!on) return known(url);
        const assistants = [
          { role: 'teammate', slot_id: 's1', conversation_id: 'plain' },
          { role: 'leader', conversation_id: on === 'on' ? 'strong' : 'plain' },
        ];
        return new Response(JSON.stringify({ data: { assistants } }), { status: 200 });
      })
    );
    const send = (endpoint: string, body: Record<string, unknown>): Promise<unknown> =>
      knowledge.prepare('POST', endpoint, body);
    const rules = expect.stringMatching(/^查一下\n\n<!--[\s\S]*Workbarn strong search rules/);
    expect(await send('/api/teams/team-on/messages', { content: '查一下' })).toEqual({ content: rules });
    expect(await send('/api/teams/team-on/agents/s1/messages', { content: '查一下' })).toEqual({ content: rules });
    expect(await send('/api/teams/team-on/agents/s1/interrupt', { message: '查一下' })).toEqual({ message: rules });
    // Off: no rules. Slash commands, an unreadable team and other team requests go out unchanged.
    const off = (await send('/api/teams/team-off/messages', { content: '查一下' })) as { content: string };
    expect(off.content).not.toContain('strong search rules');
    expect(await send('/api/teams/team-on/messages', { content: '/compact' })).toEqual({ content: '/compact' });
    expect(await send('/api/teams/gone/messages', { content: '查一下' })).toEqual({ content: '查一下' });
    expect(await send('/api/teams/team-on/session', {})).toEqual({});
  });

  it('seeds an editable rules file and sends the edited text', async () => {
    const { knowledge, workspace } = setup();
    stub(workspace);
    await prepareSend(knowledge, 'strong', '查');
    const file = path.join(knowledge.store.base, 'strong-search.md');
    expect(fs.readFileSync(file, 'utf8')).toContain('# 强力搜索规则');
    fs.writeFileSync(file, '# 我改过的规则\n只查日文资料');
    expect(await prepareSend(knowledge, 'strong', '再查')).toContain('只查日文资料');
  });
});

describe('「临时聊天」 on the send path', () => {
  const conversations: Record<string, Record<string, unknown>> = {};
  const assistants = [
    { role: 'leader', conversation_id: 'lead' },
    { role: 'teammate', slot_id: 's1', conversation_id: 'member' },
  ];
  async function setupTemp(): Promise<(endpoint: string, content: string) => Promise<string>> {
    const { knowledge, workspace } = setup();
    await knowledge.store.register(workspace, { code: true });
    Object.assign(conversations, {
      temp: { workspace, workbarn_temp_part: true, workbarn_strong_search: true },
      loose: { workbarn_temp_part: true },
      plain: { workspace },
      lead: { workspace, workbarn_temp_part: true },
      member: { workspace },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const id = url.split('/').pop() ?? '';
        const data = url.includes('/api/teams/') ? { assistants } : { extra: conversations[id] };
        return new Response(JSON.stringify({ data }), { status: 200 });
      })
    );
    return async (endpoint, content) =>
      ((await knowledge.prepare('POST', endpoint, { content })) as { content: string }).content;
  }

  it('sends the note instead of memory and Code rules; 「强力搜索」 still works', async () => {
    const send = await setupTemp();
    const first = await send('/api/conversations/temp/messages', '自由发挥');
    expect(first.startsWith('自由发挥')).toBe(true);
    expect(first).toContain('(temporary chat) on');
    expect(first).toContain('<!--task:done-->');
    expect(first).toContain('Workbarn strong search rules');
    expect(first).not.toContain('Workbarn Code mode rules');
    expect(first).not.toContain('思考内核');
    // Later messages carry one line, and the full note again now and then.
    const later: string[] = [];
    for (let turn = 0; turn < 10; turn++) later.push(await send('/api/conversations/temp/messages', '再来'));
    expect(later.map((text) => text.includes('Do not store anything'))).toEqual([...Array(9).fill(false), true]);
    expect(later[0]).toContain('is still on');
    // Without a folder too; slash commands go out bare; other conversations are as before.
    expect(await send('/api/conversations/loose/messages', '你好')).toContain('(temporary chat) on');
    expect(await send('/api/conversations/temp/messages', '/compact')).toBe('/compact');
    const plain = await send('/api/conversations/plain/messages', '普通对话');
    expect(plain).toContain('Workbarn Code mode rules');
    expect(plain).not.toContain('temporary chat');
  });

  it('a group chat follows its Leader, and every member is told once that it is over', async () => {
    const send = await setupTemp();
    const member = '/api/teams/team-1/agents/s1/messages';
    const on = await send(member, '想一想');
    expect(on).toContain('set aside too');
    expect(on).not.toContain('Workbarn Code mode rules');
    delete conversations.lead.workbarn_temp_part;
    const over = await send(member, '继续说');
    expect(over).toContain('(temporary chat) off');
    expect(over).toContain('Workbarn Code mode rules');
    expect(await send(member, '继续说')).not.toContain('temporary chat');
  });
});
