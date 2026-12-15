import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import { idleQuery, textContent, THINKING_CORE } from '@/process/services/workbarn/memory/context';
import { redact } from '@/process/services/workbarn/memory/io';
import {
  MAP_QUICK_MAX,
  mapModules,
  mapQuick,
  mapSection,
  mapUpsert,
} from '@/process/services/workbarn/memory/intelligence/moduleMap';
import { strongElsewhere } from '@/process/services/workbarn/memory/intelligence/retrieval';
import type { ProjectMemoryEntry } from '@/common/platformTypes';
import { cleanWorkbarnMessages, WORKBARN_CONTEXT_START, WORKBARN_CONTEXT_END } from '@/common/platformTypes';

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
function fixture(): { store: MemoryStore; a: string; b: string; root: string } {
  const reports = path.join(process.cwd(), 'reports');
  fs.mkdirSync(reports, { recursive: true });
  const root = fs.mkdtempSync(path.join(reports, 'memory-unit-'));
  const a = path.join(root, 'a'),
    b = path.join(root, 'b');
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  const store = new MemoryStore(root);
  stores.push(store);
  return { store, a, b, root };
}
describe('model-independent project memory', () => {
  it('points at another project’s fact without loading it, and not at all once that project is private', async () => {
    const { store, a, b } = fixture();
    const first = await store.register(a),
      second = await store.register(b);
    const saved = await store.remember(first.id, { title: 'Project code', text: 'SHARED_A_7391', provider: 'claude' });
    const block = store.context(second.id, 'project code');
    // Another project's memory is never attached as text: the block names it, the agent reads it on demand.
    expect(block).not.toContain('SHARED_A_7391');
    expect(block).toContain('Elsewhere (other projects, mail)');
    expect(block).toContain(`Project code (id ${saved.id}; scope ${first.id}; ${saved.kind};`);
    expect(store.searchShared(second.id, 'project code')[0].text).toBe('SHARED_A_7391');
    expect(store.detailsShared(second.id, saved.id, first.id).entry.text).toBe('SHARED_A_7391');
    await store.setPrivate(first.id, true);
    expect(store.context(second.id, 'project code')).not.toContain('Project code (');
    expect(store.context(second.id, 'project code')).not.toContain('SHARED_A_7391');
    // A private project still reads its own memory.
    expect(store.context(first.id, 'project code')).toContain('SHARED_A_7391');
  });
  it('keeps the platform memory for conversations that still work in the folder it was moved from', async () => {
    const { store, a, root } = fixture();
    const platform = await store.register(root);
    // As after a migration: the registry was copied along and still records the old platform folder.
    const file = path.join(store.base, 'registry.json');
    const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
    registry.projects[0].workspace = a;
    fs.writeFileSync(file, JSON.stringify(registry));
    expect((await store.register(a)).id).toBe(platform.id);
    expect(store.find(a)?.id).toBe('platform');
    expect(store.find(root)?.id).toBe('platform');
    expect(store.projects()).toHaveLength(1);
  });
  it('gives a folder to the project that lives there now before one that only used to', async () => {
    const { store, a, b, root } = fixture();
    await store.register(root);
    const current = await store.register(a);
    const file = path.join(store.base, 'registry.json');
    const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
    registry.projects[0].workspace = a;
    fs.writeFileSync(file, JSON.stringify(registry));
    expect(store.find(a)?.id).toBe(current.id);
    expect(store.find(b)).toBeUndefined();
  });
  it('shares a saved fact without a native provider session id', async () => {
    const { store, a } = fixture();
    const project = await store.register(a);
    await store.remember(project.id, { title: 'Decision', text: 'Use the local offline index', provider: 'claude' });
    expect(store.context(project.id, 'Codex: what was decided?')).toContain('Use the local offline index');
  });
  it('keeps full command results in the owning project; a private project does not share them', async () => {
    const { store, a, b } = fixture();
    const first = await store.register(a),
      second = await store.register(b);
    const file = await store.operation(first.id, 'Write-Output project-result', 'PRIVATE_COMMAND_RESULT');
    expect(file.startsWith(store.dataRoot + path.sep)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({
      output: 'PRIVATE_COMMAND_RESULT',
      failed: false,
    });
    expect(store.context(first.id, 'command result')).toContain('PRIVATE_COMMAND_RESULT');
    await store.setPrivate(first.id, true);
    expect(store.context(second.id, 'command result')).not.toContain('PRIVATE_COMMAND_RESULT');
  });
  it('records failed workspace operations and redacts their secret values', async () => {
    const { store, a } = fixture();
    const project = await store.register(a);
    const file = await store.operation(project.id, 'tool', 'password=secret_test failed', true);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(record.failed).toBe(true);
    expect(record.output).toContain('[redacted]');
    expect(record.output).not.toContain('secret_test');
  });
  it('rejects stale manual-note edits instead of replacing newer notes', async () => {
    const { store, a } = fixture();
    const project = await store.register(a);
    const view = store.view(project.id);
    await store.saveNotes(project.id, 'newer', view.notesHash);
    await expect(store.saveNotes(project.id, 'stale', view.notesHash)).rejects.toThrow('MEMORY_CONFLICT');
  });
  it('keeps user edits when an automatic source message is ingested again', async () => {
    const { store, a } = fixture();
    const project = await store.register(a);
    const entry = await store.remember(project.id, { title: 'result', text: 'wrong', key: 'message_stable' });
    await store.edit(project.id, entry.id, entry.revision, { text: 'corrected' }, true);
    await store.remember(project.id, { title: 'result', text: 'wrong again', key: entry.id });
    expect(store.view(project.id).entries[0].text).toBe('corrected');
  });
  it('does not resurrect a deleted memory during a subsequent archive pass', async () => {
    const { store, a } = fixture();
    const project = await store.register(a);
    const entry = await store.remember(project.id, { title: 'obsolete', text: 'old decision', key: 'same' });
    await store.edit(project.id, entry.id, entry.revision, { deleted: true }, true);
    await store.remember(project.id, { title: 'obsolete', text: 'old decision', key: 'same' });
    expect(store.view(project.id).entries).toHaveLength(0);
  });
  it('rejects an agent edit of a user-maintained memory', async () => {
    const { store, a } = fixture();
    const project = await store.register(a);
    let entry = await store.remember(project.id, { title: 'rules', text: 'a' });
    entry = await store.edit(project.id, entry.id, entry.revision, { text: 'human rule' }, true);
    await expect(store.edit(project.id, entry.id, entry.revision, { text: 'agent overwrite' }, false)).rejects.toThrow(
      'User-maintained'
    );
  });
  it('serializes simultaneous writers without losing entries', async () => {
    const { store, a, root } = fixture();
    const other = new MemoryStore(root);
    stores.push(other);
    const project = await store.register(a);
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        (index % 2 ? store : other).remember(project.id, { title: String(index), text: 'value-' + index })
      )
    );
    expect(store.view(project.id).entries).toHaveLength(12);
  });
  it('loads explicit global preferences but not unrelated project notes', async () => {
    const { store, a, b } = fixture();
    const first = await store.register(a),
      second = await store.register(b);
    const view = store.view(first.id);
    await store.savePreferences('Answer in Chinese', view.preferencesHash);
    await store.saveNotes(first.id, 'A_ONLY_934', view.notesHash);
    const context = store.context(second.id, 'work');
    expect(context).toContain('Answer in Chinese');
    expect(context).not.toContain('A_ONLY_934');
  });
  it('preserves structured JSON user text as searchable project memory', () => {
    const input = '{"project_code":"STRUCTURED_A"}';
    expect(textContent({ content: input })).toBe(input);
  });
  it('redacts secret values inside JSON text without losing its project facts', () => {
    const input = '{"password":"do not save this","project_code":"KEEP_THIS"}';
    const output = String(redact(input));
    expect(JSON.parse(output)).toEqual({ password: '[redacted]', project_code: 'KEEP_THIS' });
  });
  it('rejects invalid scope paths', () => {
    const { store } = fixture();
    expect(() => store.directory('../other-project')).toThrow();
  });
  it('removes application context wrappers from persisted message display', () => {
    expect(
      cleanWorkbarnMessages({
        content: {
          content: WORKBARN_CONTEXT_START + '\nprivate context\n' + WORKBARN_CONTEXT_END + '\n\nvisible request',
        },
      })
    ).toEqual({ content: { content: 'visible request' } });
  });
  it('keeps the real request first for native chat titles while hiding trailing application context', () => {
    const request = 'Build my project';
    const transport = request + '\n\n' + WORKBARN_CONTEXT_START + '\nproject memory\n' + WORKBARN_CONTEXT_END;
    expect(transport.split('\n')[0]).toBe(request);
    expect(cleanWorkbarnMessages({ content: transport })).toEqual({ content: request });
  });
  it('hides the context block when the backend appends an attachment after it', () => {
    const transport =
      'Fix the layout\n\n' +
      WORKBARN_CONTEXT_START +
      '\nproject memory\n' +
      WORKBARN_CONTEXT_END +
      '\n\n[Attached file: D:\\shots\\image-1.png]';
    expect(cleanWorkbarnMessages({ content: transport })).toEqual({
      content: 'Fix the layout\n\n[Attached file: D:\\shots\\image-1.png]',
    });
  });
  it('hides the whole block even when recalled memories quote the markers', () => {
    const quoted = 'old note: ' + WORKBARN_CONTEXT_START + ' … ' + WORKBARN_CONTEXT_END;
    const transport = 'Next request\n\n' + WORKBARN_CONTEXT_START + '\n' + quoted + '\n\nmore\n' + WORKBARN_CONTEXT_END;
    expect(cleanWorkbarnMessages(transport)).toBe('Next request');
  });
  it('preserves user text that contains an incomplete context marker', () => {
    const text = 'Explain this marker: ' + WORKBARN_CONTEXT_START;
    expect(cleanWorkbarnMessages(text)).toBe(text);
  });
  it('redacts credential-shaped settings including name/value environment entries', () => {
    expect(
      redact({ env: [{ name: 'ANTHROPIC_AUTH_TOKEN', value: 'do-not-store' }], api_key: 'secret', label: 'keep' })
    ).toEqual({ env: [{ name: 'ANTHROPIC_AUTH_TOKEN', value: '[redacted]' }], api_key: '[redacted]', label: 'keep' });
  });
  it('keeps the archive after deleting an automatically retrieved memory', async () => {
    const { store, a } = fixture();
    const project = await store.register(a);
    const dir = path.join(store.dataRoot, 'records', project.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'chat-one.json'), JSON.stringify({ id: 'chat-one', messages: ['original'] }));
    const entry = await store.remember(project.id, { title: 'memory', text: 'original' });
    await store.edit(project.id, entry.id, entry.revision, { deleted: true }, true);
    expect(store.record(project.id, 'chat-one')).toMatchObject({ messages: ['original'] });
  });
});

describe('Workbarn-only rules', () => {
  it('sends workbarn-rules.md whole in the full block only, after the thinking core', async () => {
    const { store, a, root } = fixture();
    const project = await store.register(a);
    // Longer than the preferences budget, so a clip would show.
    const rules = 'PLATFORM_ONLY_RULE_5512 ' + 'y'.repeat(2000) + ' PLATFORM_RULE_END_5513';
    fs.mkdirSync(path.join(root, 'data', 'knowledge'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'knowledge', 'workbarn-rules.md'), rules);
    const first = store.context(project.id, 'anything', 'chat-rules');
    expect(first).toContain('PLATFORM_ONLY_RULE_5512');
    expect(first).toContain('PLATFORM_RULE_END_5513');
    expect(first.indexOf(THINKING_CORE)).toBeLessThan(first.indexOf('PLATFORM_ONLY_RULE_5512'));
    expect(store.context(project.id, 'anything else', 'chat-rules')).not.toContain('PLATFORM_ONLY_RULE_5512');
  });

  it('builds the block without the file', async () => {
    const { store, a } = fixture();
    const project = await store.register(a);
    expect(store.context(project.id, 'anything', 'chat-none')).toContain('Persistent user preferences');
  });
});

describe('general rules for agents without a rule file', () => {
  const seed = (root: string): void => {
    const home = path.join(root, 'data', 'cli-home', 'codex');
    fs.mkdirSync(path.join(home, 'skills', 'demo-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(home, 'AGENTS.md'),
      '# rules\nGENERAL_RULE_8841 ' + 'z'.repeat(25_000) + ' GENERAL_END_8842'
    );
    fs.writeFileSync(
      path.join(home, 'skills', 'demo-skill', 'SKILL.md'),
      '---\nname: demo-skill\ndescription: DEMO_SKILL_DESC_8843\n---\nbody'
    );
  };

  it('carries the whole rules file and the skills catalog in the full block when asked', async () => {
    const { store, a, root } = fixture();
    seed(root);
    const project = await store.register(a);
    const first = store.composeContext(project.id, 'anything', 'chat-gemini', '', { generalRules: true }).text;
    expect(first).toContain('GENERAL_RULE_8841');
    expect(first).toContain('GENERAL_END_8842');
    expect(first).toContain('demo-skill：DEMO_SKILL_DESC_8843');
    expect(first).toMatch(/demo-skill[\\/]SKILL\.md/);
  });

  it('leaves them out for Claude Code / Codex and from incremental blocks', async () => {
    const { store, a, root } = fixture();
    seed(root);
    const project = await store.register(a);
    expect(store.context(project.id, 'anything', 'chat-claude')).not.toContain('GENERAL_RULE_8841');
    store.context(project.id, 'anything', 'chat-other');
    const second = store.composeContext(project.id, 'anything else', 'chat-other', '', { generalRules: true }).text;
    expect(second).toContain('(incremental)');
    expect(second).not.toContain('GENERAL_RULE_8841');
  });
});

describe('shared, tiered memory', () => {
  it('sends a memory once per conversation, then only what is new, and the full block again on schedule', async () => {
    const { store, a } = fixture();
    const project = await store.register(a);
    const saved = await store.remember(project.id, {
      title: 'Release rule',
      text: 'ALWAYS_REBUILD_7720 before saying done',
    });
    const first = store.context(project.id, 'release rule', 'chat-x');
    expect(first).toContain('ALWAYS_REBUILD_7720');
    expect(first).toContain('Persistent user preferences');
    // The thinking core (first principles, leading, how to ask) is part of every full block, ahead of the
    // preferences, so no rule file can clip it away.
    expect(first).toContain(THINKING_CORE);
    expect(first.indexOf(THINKING_CORE)).toBeLessThan(first.indexOf('Persistent user preferences'));
    // The skills are also named by folder, for an agent whose own skill list does not have them.
    expect(first).toMatch(/cli-home[\\/]claude[\\/]skills/);
    const second = store.context(project.id, 'release rule', 'chat-x');
    expect(second).toContain('(incremental)');
    expect(second).not.toContain('ALWAYS_REBUILD_7720');
    expect(second).not.toContain('Persistent user preferences');
    // Between full blocks only a one-line reminder of the core is carried.
    expect(second).toContain('思考内核照旧');
    expect(second).not.toContain(THINKING_CORE);
    // A changed memory is new again.
    await store.remember(project.id, { title: 'Release rule', text: 'ALWAYS_REBUILD_7721', key: saved.id });
    expect(store.context(project.id, 'release rule', 'chat-x')).toContain('ALWAYS_REBUILD_7721');
    // Another conversation starts from the full block.
    expect(store.context(project.id, 'release rule', 'chat-y')).toContain('Persistent user preferences');
    // Every 15th message repeats the full block (a CLI may have compacted its context).
    for (let i = 3; i < 15; i++) store.context(project.id, 'release rule', 'chat-x');
    expect(store.context(project.id, 'release rule', 'chat-x')).toContain('Persistent user preferences');
  });

  it('keeps the retrieved part within its budget however much is stored', async () => {
    const { store, a } = fixture();
    const project = await store.register(a);
    for (let i = 0; i < 40; i++)
      await store.remember(project.id, { title: `Budget note ${i}`, text: `budget topic ${i} ` + 'x'.repeat(1500) });
    const block = store.context(project.id, 'budget topic', 'chat-budget');
    const retrieved = block.slice(block.indexOf('Relevant memories'), block.indexOf('Memory tools'));
    expect(retrieved.length).toBeGreaterThan(500);
    expect(retrieved.length).toBeLessThan(4200);
    // At most the twelve best matches of the project are attached.
    expect(retrieved.match(/Budget note \d+$/gm)?.length).toBeLessThanOrEqual(12);
  });

  it('adds only the best matches that are new, instead of topping every message up with weaker ones', async () => {
    const { store, a } = fixture();
    const project = await store.register(a);
    for (let i = 0; i < 40; i++)
      await store.remember(project.id, { title: `Refill note ${i}`, text: `refill topic ${i} details` });
    const first = store.context(project.id, 'refill topic', 'chat-refill');
    expect(first.match(/Refill note \d+$/gm)?.length).toBe(12);
    const second = store.context(project.id, 'refill topic', 'chat-refill');
    expect(second).toContain('(incremental)');
    expect(second).not.toContain('Refill note');
    expect(second.length).toBeLessThan(300);
  });

  it('shares mail memory with every project and browses categories', async () => {
    const { store, a, b } = fixture();
    const first = await store.register(a);
    await store.register(b);
    store.saveEntry('mail', {
      id: 'mail_demo',
      title: 'Mail: order 55821 delayed',
      text: 'Supplier says order 55821 ships Friday.',
      kind: 'mail',
      createdAt: '2026-10-28T00:00:00Z',
      updatedAt: '2026-10-28T00:00:00Z',
      revision: 1,
      pinned: false,
    });
    // Mail is never attached to a project's conversation: the block points at it, the tools open it.
    const block = store.context(first.id, 'order 55821');
    expect(block).not.toContain('ships Friday');
    expect(block).toContain('- [Mail] Mail: order 55821 delayed (id mail_demo; scope mail; mail;');
    expect(block).toContain('mail: 1 memories (scope "mail")');
    expect(store.searchShared(first.id, 'order 55821')[0].text).toContain('ships Friday');
    expect(store.detailsShared(first.id, 'mail_demo').scope).toBe('mail');
    const categories = store.browse(first.id) as Array<{ scope: string; label: string }>;
    expect(categories.map((row) => row.scope)).toContain('mail');
    expect((store.browse(first.id, 'mail') as { topics: Array<{ id: string }> }).topics[0].id).toBe('mail_demo');
  });

  it('refuses to open a private project memory from elsewhere', async () => {
    const { store, a, b } = fixture();
    const first = await store.register(a),
      second = await store.register(b);
    const entry = await store.remember(first.id, { title: 'Secret plan', text: 'PRIVATE_PLAN_4410' });
    await store.setPrivate(first.id, true);
    expect(() => store.detailsShared(second.id, entry.id, first.id)).toThrow('private');
    expect(() => store.detailsShared(second.id, entry.id)).toThrow();
    expect(store.detailsShared(first.id, entry.id).entry.text).toBe('PRIVATE_PLAN_4410');
  });
});

describe('the Workbarn map', () => {
  it('adds, changes and removes modules, keeping the quick section, the details and the log in step', () => {
    let map = mapUpsert(
      '',
      { module: '邮件与消息', summary: '邮箱和聊天｜查：memory_search', details: '- 是什么：邮件', note: '初版' },
      '2026-11-18'
    );
    map = mapUpsert(map, { module: '定时任务', summary: '到点自动跑的任务', note: '新增' }, '2026-11-18');
    expect(mapModules(map)).toEqual(['邮件与消息', '定时任务']);
    expect(mapQuick(map)).toBe('- **邮件与消息**：邮箱和聊天｜查：memory_search\n- **定时任务**：到点自动跑的任务');
    expect(mapSection(map, '邮件与消息')).toBe('### 邮件与消息\n- 是什么：邮件');
    expect(mapSection(map, '定时任务')).toBe('');
    // Changing only the details leaves the quick line alone; changing the summary replaces it in place.
    map = mapUpsert(map, { module: '邮件与消息', details: '- 是什么：邮件和 Teams', note: '加 Teams' }, '2026-11-19');
    map = mapUpsert(map, { module: '邮件与消息', summary: '邮箱、Teams、WhatsApp', note: '改速查' }, '2026-11-19');
    expect(mapModules(map)).toEqual(['邮件与消息', '定时任务']);
    expect(mapQuick(map)).toContain('- **邮件与消息**：邮箱、Teams、WhatsApp');
    expect(mapSection(map, '邮件与消息')).toBe('### 邮件与消息\n- 是什么：邮件和 Teams');
    expect(map).toContain('- 2026-11-18 邮件与消息（新增）：初版');
    expect(map).toContain('- 2026-11-19 邮件与消息（更新）：加 Teams');
    map = mapUpsert(map, { module: '邮件与消息', remove: true, note: '下线' }, '2026-11-20');
    expect(mapModules(map)).toEqual(['定时任务']);
    expect(mapSection(map, '邮件与消息')).toBe('');
    expect(map).toContain('- 2026-11-20 邮件与消息（删除）：下线');
    // The file keeps its fixed layout, so a second writer parses what the first one wrote.
    expect(map.match(/^## (速查|模块详情|更新记录)$/gm)).toEqual(['## 速查', '## 模块详情', '## 更新记录']);
    expect(map).toContain('死规定');
  });

  it('refuses what would break the map: bad names, a new module without a summary, an oversized quick section', () => {
    expect(() => mapUpsert('', { module: '', summary: 'x' }, '2026-11-18')).toThrow('Invalid module name');
    expect(() => mapUpsert('', { module: 'a#b', summary: 'x' }, '2026-11-18')).toThrow('Invalid module name');
    expect(() => mapUpsert('', { module: '新模块', details: '只有详情' }, '2026-11-18')).toThrow('needs a summary');
    expect(() => mapUpsert('', { module: '新模块', summary: 'x', details: '## 标题' }, '2026-11-18')).toThrow(
      'headings'
    );
    expect(() => mapUpsert('', { module: '没有的', remove: true }, '2026-11-18')).toThrow('not on the map');
    let map = '';
    const fill = (): void => {
      for (let i = 0; i < 40; i++)
        map = mapUpsert(map, { module: '模块' + i, summary: '说'.repeat(200) }, '2026-11-18');
    };
    expect(fill).toThrow('shorten the summary');
    expect(mapQuick(map).length).toBeLessThanOrEqual(MAP_QUICK_MAX);
  });

  it('rides with the full block of every conversation, with the two standing rules and live counts', async () => {
    const { store, a, b } = fixture();
    const first = await store.register(a),
      second = await store.register(b);
    await store.remember(first.id, { title: 'Other fact', text: 'something' });
    const empty = store.context(second.id, 'hello', 'chat-map');
    expect(empty).toContain('The map is still empty');
    expect(empty).toContain('Look before you answer');
    expect(empty).toContain('Keep the map current');
    const saved = await store.updateMap(second.id, {
      module: '邮件与消息',
      summary: '邮箱和聊天｜查：memory_search',
      details: '- 数据在哪：scope mail',
      note: '初版',
    });
    expect(saved.modules).toEqual(['邮件与消息']);
    expect(fs.readFileSync(store.mapFile(), 'utf8')).toContain('### 邮件与消息');
    expect(store.readMap('邮件与消息').text).toBe('### 邮件与消息\n- 数据在哪：scope mail');
    // Incremental blocks do not repeat the map; the next conversation's first message carries it.
    expect(store.context(second.id, 'hello', 'chat-map')).not.toContain('邮件与消息');
    const block = store.context(second.id, 'hello', 'chat-map-2');
    expect(block).toContain('- **邮件与消息**：邮箱和聊天｜查：memory_search');
    expect(block).not.toContain('数据在哪：scope mail');
    expect(block).toContain('1 other projects with shared memory, most recent: a (1)');
    // The update log carries the local date, and one-off chat folders are counted without being named.
    const today = new Date();
    const local = [today.getFullYear(), today.getMonth() + 1, today.getDate()]
      .map((part) => String(part).padStart(2, '0'))
      .join('-');
    expect(fs.readFileSync(store.mapFile(), 'utf8')).toContain(`- ${local} 邮件与消息（新增）：初版`);
    const temp = path.join(path.dirname(a), 'codex-temp-1a2b3c4d');
    fs.mkdirSync(temp);
    const chat = await store.register(temp);
    await store.remember(chat.id, { title: 'One-off', text: 'something else' });
    const listed = store.mapBlock(second.id);
    expect(listed).toContain('2 other projects with shared memory');
    expect(listed).not.toContain('codex-temp-1a2b3c4d');
    // A second change keeps the previous file.
    await store.updateMap(first.id, { module: '邮件与消息', summary: '邮箱', note: '缩短' });
    expect(fs.readdirSync(path.join(store.base, 'map-revisions'))).toHaveLength(1);
  });

  it('points only at strong matches elsewhere', () => {
    const entry = (id: string, scope: string, relevance: number): ProjectMemoryEntry => ({
      id,
      scope,
      relevance,
      title: id,
      text: id,
      kind: 'fact',
      createdAt: '',
      updatedAt: '',
      revision: 1,
      pinned: false,
    });
    // Keyword and meaning search both ran: a hit must rank well in both lists.
    const both = [
      entry('home-top', 'home', (1 / 60 + 1 / 60) * 1.25),
      entry('away-both', 'away', (1 / 61 + 1 / 63) * 0.85),
      entry('away-one-list', 'away', (1 / 60) * 0.85),
      entry('away-weak-both', 'away', (1 / 100 + 1 / 110) * 0.85),
    ];
    expect(strongElsewhere(both, 'home').map((row) => row.id)).toEqual(['away-both']);
    // Only one list (no query vector): its first three count.
    const single = [0, 1, 2, 3, 4].map((rank) => entry('away-' + rank, 'away', (1 / (60 + rank)) * 0.85));
    expect(strongElsewhere(single, 'home').map((row) => row.id)).toEqual(['away-0', 'away-1', 'away-2']);
  });
});

describe('one subject, many versions', () => {
  it('shows a subject once even when more of its versions are found than are listed under it', async () => {
    const { store, a } = fixture();
    const project = await store.register(a);
    for (let i = 0; i < 12; i++)
      store.saveEntry(project.id, {
        id: 'ver_' + i,
        title: `Release channel version ${i}`,
        text: `The release channel KESTREL_9 is set to step ${i}`,
        kind: 'fact',
        semanticKey: 'release.channel',
        createdAt: `2026-11-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`,
        updatedAt: `2026-11-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`,
        revision: 1,
        pinned: false,
      });
    const block = store.context(project.id, 'release channel KESTREL_9 version');
    // The newest version in full, once; the earlier ones as single lines under it.
    expect(block.match(/^\[[^\]]*\] fact\/ver_\d+ /gm)).toEqual([expect.stringContaining('ver_11')]);
    expect(block.match(/earlier, same subject/g)?.length).toBe(3);
  });
});

describe('what is not worth attaching', () => {
  it('attaches nothing to a follow-up prompt or a one-word reply between full blocks', async () => {
    const { store, a } = fixture();
    const project = await store.register(a);
    await store.remember(project.id, { title: 'Follow-up habit', text: '继续 means go on with the plan' });
    expect(idleQuery('继续')).toBe(true);
    expect(idleQuery('[Workbarn 任务跟进 1/10] 上一轮结束了，任务还没有标明完成，请接着做。')).toBe(true);
    expect(
      idleQuery('ok\n\n' + WORKBARN_CONTEXT_START + '\nrules that are not the user’s words\n' + WORKBARN_CONTEXT_END)
    ).toBe(true);
    expect(idleQuery('邮件里 PO-55821 什么时候发货')).toBe(false);
    // The first message of a conversation still gets the full block (rules, notes, map), just without a search.
    const first = store.context(project.id, '继续', 'chat-idle');
    expect(first).toContain('Persistent user preferences');
    expect(first).not.toContain('Follow-up habit');
    expect(store.context(project.id, '继续', 'chat-idle')).toBe('');
    expect(store.context(project.id, '[Workbarn 自动续跑] Workbarn 重新启动了', 'chat-idle')).toBe('');
    // The messages still count towards the next full block.
    for (let i = 3; i < 15; i++) store.context(project.id, '继续', 'chat-idle');
    expect(store.context(project.id, '继续', 'chat-idle')).toContain('Persistent user preferences');
  });

  it('does not attach what was just said in the same conversation, nor follow-up prompts kept as messages', async () => {
    const { store, a } = fixture();
    const project = await store.register(a);
    const message = (key: string, text: string, conversationId: string): Promise<unknown> =>
      store.remember(project.id, { key, title: text.slice(0, 40), text, kind: 'request', conversationId });
    await message('m1', 'Please rename the ZEBRA_EXPORT folder today', 'chat-own');
    await message('m2', 'The ZEBRA_EXPORT folder holds ledger files', 'chat-other');
    await message('m3', '[Workbarn 任务跟进 2/10] ZEBRA_EXPORT 上一轮结束了', 'chat-other');
    const own = store.context(project.id, 'where is the ZEBRA_EXPORT folder', 'chat-own');
    expect(own).toContain('holds ledger files');
    expect(own).not.toContain('Please rename the ZEBRA_EXPORT');
    expect(own).not.toContain('任务跟进 2/10');
    // Another conversation of the project is given it; so is the same conversation once the message is old.
    expect(store.context(project.id, 'where is the ZEBRA_EXPORT folder', 'chat-third')).toContain(
      'Please rename the ZEBRA_EXPORT'
    );
    store.saveEntry(project.id, {
      id: 'm4',
      title: 'Old plan',
      text: 'Old plan for the YAK_ARCHIVE folder',
      kind: 'request',
      conversationId: 'chat-own',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      revision: 1,
      pinned: false,
    });
    expect(store.context(project.id, 'YAK_ARCHIVE folder plan', 'chat-own')).toContain('Old plan for the YAK_ARCHIVE');
    // Recent observations of a full block leave the conversation's own messages out as well.
    const recent = store.recent(project.id, 'chat-own').map((entry) => entry.conversationId);
    expect(recent).not.toContain('chat-own');
    expect(recent).toContain('chat-other');
  });
});
