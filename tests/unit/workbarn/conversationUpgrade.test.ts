import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isSupersededModel,
  soloTeamPlan,
  undoConversationUpgrade,
  upgradeConversations,
  upgradeExtra,
  upgradedModel,
  type UpgradeContext,
} from '@process/services/workbarn/workspace/conversationUpgrade';

const memoryServer: UpgradeContext['memoryServer'] = (scope, engine, model, effort) => ({
  id: 'workbarn-project-memory',
  name: 'workbarn_project_memory',
  transport: {
    type: 'stdio',
    command: 'node',
    args: ['current/worker.cjs', '--scope', scope, '--engine', engine, model ?? '-', effort ?? '-'],
  },
});
const claude = {
  backend: 'claude' as const,
  fullAuto: 'bypassPermissions',
  models: ['default', 'opus', 'sonnet', 'claude-opus-4-8'],
  preferredModel: 'opus',
  defaultMcpIds: ['mail', 'chat'],
  defaultSkills: ['cron', 'video-reader'],
};
const codex = {
  backend: 'codex' as const,
  fullAuto: 'full-access',
  models: ['gpt-6.1-sol', 'gpt-5.6-sol'],
  preferredModel: 'gpt-6.1-sol',
  defaultMcpIds: ['mail'],
  defaultSkills: ['cron', 'video-reader'],
};
const ctx: UpgradeContext = {
  agents: { c1: claude, x1: codex },
  mcpNames: { mail: 'gmail', chat: 'whatsapp', trade: 'stock-notes' },
  memoryServer,
  scopeOf: (extra) => (extra.workspace === 'D:/Projects/App' ? 'project_app' : undefined),
};

describe('bringing an old conversation up to date', () => {
  it('adds connections, memory and skills, takes full auto and keeps what it had', () => {
    const result = upgradeExtra(
      {
        backend: 'codex',
        agent_id: 'x1',
        workspace: 'D:/Projects/App',
        session_mode: 'auto',
        current_mode_id: 'auto',
        current_model_id: 'gpt-5.6-sol',
        thought_level: 'high',
        skills: ['cron'],
        mcp_server_ids: ['trade'],
        mcp_servers: ['stock-notes'],
        mcp_statuses: [{ id: 'trade', name: 'stock-notes', status: 'failed' }],
        workbarn_import: 'x',
      },
      ctx
    );
    expect(result?.changes.toSorted()).toEqual(['mcp', 'memory', 'model', 'permission', 'skills']);
    expect(result?.extra).toMatchObject({
      session_mode: 'full-access',
      current_mode_id: 'full-access',
      current_model_id: 'gpt-6.1-sol',
      skills: ['cron', 'video-reader'],
      mcp_server_ids: ['trade', 'mail'],
      mcp_servers: ['stock-notes', 'gmail', 'workbarn_project_memory'],
      workbarn_import: 'x',
    });
    // The memory server runs from the current release, for the conversation's project, with its new model.
    expect(result?.extra.session_mcp_servers).toEqual([memoryServer('project_app', 'codex', 'gpt-6.1-sol', 'high')]);
    // Existing statuses stay; new connections show as loaded.
    expect(result?.extra.mcp_statuses).toEqual([
      { id: 'trade', name: 'stock-notes', status: 'failed' },
      { id: 'mail', name: 'gmail', status: 'loaded' },
      { id: 'workbarn-project-memory', name: 'workbarn_project_memory', status: 'loaded' },
    ]);
  });

  it('refreshes a memory server left pointing at an old release and keeps its scope', () => {
    const old = {
      id: 'workbarn-project-memory',
      name: 'workbarn_project_memory',
      transport: {
        type: 'stdio',
        command: 'node',
        args: ['releases/old/worker.cjs', '--scope', 'platform', '--engine', 'claude'],
      },
    };
    const result = upgradeExtra(
      {
        backend: 'claude',
        agent_id: 'c1',
        session_mode: 'bypassPermissions',
        current_mode_id: 'bypassPermissions',
        current_model_id: 'opus',
        thought_level: 'high',
        skills: ['cron', 'video-reader'],
        mcp_server_ids: ['mail', 'chat'],
        session_mcp_servers: [{ id: 'other', name: 'other', transport: {} }, old],
      },
      ctx
    );
    expect(result?.changes).toEqual(['memory-refresh']);
    expect(result?.extra.session_mcp_servers).toEqual([
      { id: 'other', name: 'other', transport: {} },
      memoryServer('platform', 'claude', 'opus', 'high'),
    ]);
  });

  it('leaves current conversations, team members, health checks and other agents alone', () => {
    const current = {
      backend: 'claude',
      agent_id: 'c1',
      session_mode: 'bypassPermissions',
      current_mode_id: 'bypassPermissions',
      current_model_id: 'sonnet',
      skills: ['cron', 'video-reader'],
      mcp_server_ids: ['mail', 'chat'],
      session_mcp_servers: [memoryServer('platform', 'claude', 'sonnet', undefined)],
    };
    expect(upgradeExtra(current, ctx)).toBeNull();
    expect(upgradeExtra({ ...current, session_mode: 'plan', teamId: 't1' }, ctx)).toBeNull();
    expect(upgradeExtra({ ...current, session_mode: 'plan', is_health_check: true }, ctx)).toBeNull();
    expect(upgradeExtra({ ...current, agent_id: 'gemini', backend: 'gemini' }, ctx)).toBeNull();
    // A connection that no longer exists is not added.
    expect(
      upgradeExtra(current, { ...ctx, agents: { c1: { ...claude, defaultMcpIds: ['mail', 'gone'] } } })
    ).toBeNull();
  });

  it('moves only the memory and browser tools of a group chat conversation to the current release', () => {
    const oldMemory = {
      id: 'workbarn-project-memory',
      name: 'workbarn_project_memory',
      transport: {
        type: 'stdio',
        command: 'node',
        args: ['releases/old/worker.cjs', '--scope', 'project_app', '--engine', 'codex'],
      },
    };
    const oldBrowser = {
      id: 'workbarn-browser-row',
      name: 'workbarn-browser',
      transport: { type: 'stdio', command: 'node', args: ['releases/old/builtin-mcp-browser.js'], env: {} },
    };
    const browser = {
      ...oldBrowser,
      transport: { ...oldBrowser.transport, args: ['current/builtin-mcp-browser.js'] },
    };
    // Everything an ordinary conversation would get changed: mode, model, skills, connections.
    const owner = {
      backend: 'codex',
      agent_id: 'x1',
      workspace: 'D:/Projects/App',
      workbarn_team_id: 'team-1',
      session_mode: 'auto',
      current_mode_id: 'auto',
      current_model_id: 'gpt-5.6-sol',
      thought_level: 'high',
      skills: ['cron'],
      mcp_server_ids: ['trade'],
      mcp_servers: ['stock-notes', 'workbarn_project_memory', 'workbarn-browser'],
      mcp_statuses: [
        { id: 'trade', name: 'stock-notes', status: 'failed' },
        { id: 'workbarn-project-memory', name: 'workbarn_project_memory', status: 'failed' },
        { id: 'workbarn-browser-row', name: 'workbarn-browser', status: 'loaded' },
      ],
      session_mcp_servers: [oldMemory, oldBrowser],
    };
    // `attach: true` must not count here: a group chat conversation is given nothing it did not have.
    const withBrowser = { ...ctx, browser: { server: () => browser, attach: true } };
    const result = upgradeExtra(owner, withBrowser, 'conv-1');
    expect(result?.serversOnly).toBe(true);
    expect(result?.changes).toEqual(['memory-refresh', 'browser']);
    expect(result?.extra).toEqual({
      ...owner,
      session_mcp_servers: [memoryServer('project_app', 'codex', 'gpt-5.6-sol', 'high'), browser],
    });
    // Already at the current release: nothing to do.
    expect(upgradeExtra(result!.extra, withBrowser, 'conv-1')).toBeNull();

    // Without memory or browser of its own it gets neither, whatever its project says.
    const bare = { ...owner, session_mcp_servers: [{ id: 'other', name: 'other', transport: {} }] };
    expect(upgradeExtra(bare, withBrowser, 'conv-1')).toBeNull();

    // The browser switched off: its entry goes, and with it its name and status in the chat.
    const off = upgradeExtra(result!.extra, { ...withBrowser, browserDisabled: true }, 'conv-1');
    expect(off?.changes).toEqual(['browser']);
    expect(off?.extra.session_mcp_servers).toEqual([memoryServer('project_app', 'codex', 'gpt-5.6-sol', 'high')]);
    expect(off?.extra.mcp_servers).toEqual(['stock-notes', 'workbarn_project_memory']);
    expect(off?.extra.mcp_statuses).toEqual(owner.mcp_statuses.slice(0, 2));
    expect(off?.extra.session_mode).toBe('auto');

    // The same conversation as a member of its team stays the team's.
    expect(upgradeExtra({ ...owner, teamId: 'team-1' }, withBrowser, 'conv-1')).toBeNull();
    expect(upgradeExtra({ ...owner, slot_id: 's1' }, withBrowser, 'conv-1')).toBeNull();
  });

  it('gives a conversation the in-app browser, refreshes an old entry, and takes it out when it is switched off', () => {
    const browser = {
      id: 'workbarn-browser',
      name: 'workbarn-browser',
      transport: { type: 'stdio', command: 'node', args: ['current/builtin-mcp-browser.js'], env: {} },
    };
    const current = {
      backend: 'claude',
      agent_id: 'c1',
      session_mode: 'bypassPermissions',
      current_mode_id: 'bypassPermissions',
      current_model_id: 'sonnet',
      skills: ['cron', 'video-reader'],
      mcp_server_ids: ['mail', 'chat'],
      session_mcp_servers: [memoryServer('platform', 'claude', 'sonnet', undefined)],
    };
    // Added next to what the conversation has; the names and statuses shown in the chat follow.
    const added = upgradeExtra(current, { ...ctx, browser: { server: () => browser, attach: true } });
    expect(added?.changes).toEqual(['browser']);
    expect(added?.extra.session_mcp_servers).toEqual([
      memoryServer('platform', 'claude', 'sonnet', undefined),
      browser,
    ]);
    expect(added?.extra.mcp_servers).toEqual(['gmail', 'whatsapp', 'workbarn_project_memory', 'workbarn-browser']);
    expect((added!.extra.mcp_statuses as Array<{ id: string }>).at(-1)).toEqual({
      id: 'workbarn-browser',
      name: 'workbarn-browser',
      status: 'loaded',
    });
    // Up to date: nothing to do.
    expect(upgradeExtra(added!.extra, { ...ctx, browser: { server: () => browser, attach: true } })).toBeNull();
    // An entry of an older release (or the backend's own row, as Messages attached it) becomes the current one.
    const stale = {
      ...current,
      session_mcp_servers: [
        ...current.session_mcp_servers,
        { id: 'mcp_row', name: 'workbarn-browser', transport: { type: 'stdio', command: 'node', args: ['old/x.js'] } },
      ],
    };
    const refreshed = upgradeExtra(stale, { ...ctx, browser: { server: () => browser, attach: false } });
    expect(refreshed?.changes).toEqual(['browser']);
    expect(refreshed?.extra.session_mcp_servers).toEqual([...current.session_mcp_servers, browser]);
    // The legacy engine adds it to no conversation, and no browser input leaves every conversation as it is.
    expect(upgradeExtra(current, { ...ctx, browser: { server: () => browser, attach: false } })).toBeNull();
    expect(upgradeExtra(stale, ctx)).toBeNull();
    // Switched off in the MCP settings: conversations lose it.
    const removed = upgradeExtra(added!.extra, {
      ...ctx,
      browser: { server: () => browser, attach: true },
      browserDisabled: true,
    });
    expect(removed?.changes).toEqual(['browser']);
    expect(removed?.extra.session_mcp_servers).toEqual(current.session_mcp_servers);
    expect(removed?.extra.mcp_servers).toEqual(['gmail', 'whatsapp', 'workbarn_project_memory']);
    // The entry names its conversation, for CLIs whose MCP servers cannot see which conversation they serve.
    const named = upgradeExtra(
      current,
      {
        ...ctx,
        browser: {
          server: (caller) => ({
            ...browser,
            transport: { ...browser.transport, env: { WORKBARN_BROWSER_GROUP: caller?.group ?? '' } },
          }),
          attach: true,
        },
      },
      'conv-7'
    );
    expect(
      (named!.extra.session_mcp_servers as Array<{ transport: { env: Record<string, string> } }>).at(-1)!.transport.env
    ).toEqual({ WORKBARN_BROWSER_GROUP: 'conv-7' });
    // Team members stay as their team set them up.
    expect(
      upgradeExtra({ ...current, teamId: 't1' }, { ...ctx, browser: { server: () => browser, attach: true } })
    ).toBeNull();
  });

  it('replaces only models that are gone or of an older generation', () => {
    expect(isSupersededModel('codex', 'gpt-5.6-sol')).toBe(true);
    expect(isSupersededModel('codex', 'gpt-6-astra')).toBe(false);
    expect(isSupersededModel('claude', 'claude-opus-4-8')).toBe(true);
    expect(isSupersededModel('claude', 'opus')).toBe(false);
    expect(upgradedModel(claude, 'sonnet')).toBeUndefined();
    expect(upgradedModel(claude, 'claude-opus-4-8')).toBe('opus');
    expect(upgradedModel(claude, 'retired-model')).toBe('opus');
    expect(upgradedModel({ ...claude, preferredModel: 'gone' }, 'retired-model')).toBe('opus');
    expect(upgradedModel(claude, undefined)).toBeUndefined();
  });
});

describe('upgrading WorkbarnCore conversations', () => {
  let folder = '';
  afterEach(() => {
    if (folder) fs.rmSync(folder, { recursive: true, force: true });
    folder = '';
  });

  function database(): string {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-upgrade-'));
    const file = path.join(folder, 'workbarn-backend.db');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE agent_metadata(agent_id TEXT, backend TEXT, yolo_id TEXT, available_models TEXT, available_modes TEXT, enabled INTEGER);
      CREATE TABLE assistant_preferences(assistant_definition_id TEXT, last_model_id TEXT, last_mcp_ids TEXT);
      CREATE TABLE assistant_definitions(id TEXT);
      CREATE TABLE conversation_assistant_snapshots(conversation_id TEXT, assistant_definition_id TEXT, agent_id TEXT, updated_at INTEGER, resolved_mcp_ids TEXT, resolved_model_id TEXT, resolved_permission_value TEXT);
      CREATE TABLE mcp_servers(id TEXT, name TEXT, enabled INTEGER, deleted_at INTEGER);
      CREATE TABLE conversations(id TEXT, type TEXT, extra TEXT, created_at INTEGER, archived_at INTEGER);
      CREATE TABLE acp_session(conversation_id TEXT, session_config TEXT);
    `);
    db.prepare('INSERT INTO agent_metadata VALUES (?,?,?,?,?,1)').run(
      'c1',
      'claude',
      'bypassPermissions',
      JSON.stringify({ available_models: [{ id: 'default' }, { id: 'opus' }, { id: 'haiku' }] }),
      JSON.stringify({ available_modes: [{ id: 'default' }, { id: 'plan' }, { id: 'bypassPermissions' }] })
    );
    db.prepare("INSERT INTO assistant_definitions VALUES ('def1')").run();
    db.prepare("INSERT INTO assistant_preferences VALUES ('def1','haiku',?)").run(JSON.stringify(['mail', 'off']));
    db.prepare("INSERT INTO mcp_servers VALUES ('mail','gmail',1,NULL),('off','disabled',0,NULL)").run();
    const newest = {
      backend: 'claude',
      agent_id: 'c1',
      skills: ['cron', 'video-reader'],
      session_mode: 'bypassPermissions',
      current_mode_id: 'bypassPermissions',
      current_model_id: 'haiku',
      mcp_server_ids: ['mail'],
    };
    const old = {
      backend: 'claude',
      agent_id: 'c1',
      skills: ['cron'],
      session_mode: 'plan',
      current_mode_id: 'plan',
      current_model_id: 'opus',
      mcp_server_ids: [],
      workspace: 'D:/Projects/App',
    };
    const insert = db.prepare('INSERT INTO conversations VALUES (?,?,?,?,NULL)');
    insert.run('new', 'acp', JSON.stringify(newest), 2);
    insert.run('old', 'acp', JSON.stringify(old), 1);
    insert.run('team', 'acp', JSON.stringify({ ...old, teamId: 't' }), 1);
    // The conversation a group chat was made from, with its memory at a release that is gone.
    const moved = memoryServer('project_app', 'claude');
    const gone = {
      ...moved,
      transport: {
        ...moved.transport,
        args: ['releases/old/worker.cjs', '--scope', 'project_app', '--engine', 'claude'],
      },
    };
    insert.run('owner', 'acp', JSON.stringify({ ...old, workbarn_team_id: 't', session_mcp_servers: [gone] }), 1);
    db.prepare(
      "INSERT INTO conversation_assistant_snapshots VALUES ('old','def1','c1',1,'[]','opus','plan'),('new','def1','c1',2,'[\"mail\"]','haiku','bypassPermissions'),('owner','def1','c1',1,'[]','opus','plan')"
    ).run();
    db.prepare("INSERT INTO acp_session VALUES ('owner', ?)").run(
      JSON.stringify({ runtime: { current_mode_id: 'plan' } })
    );
    db.prepare("INSERT INTO acp_session VALUES ('old', ?)").run(
      JSON.stringify({ runtime: { current_mode_id: 'plan', current_model_id: 'opus' }, other: 1 })
    );
    db.close();
    return file;
  }

  it('upgrades old rows in place, keeps a record to undo them, and does nothing the second time', () => {
    const file = database();
    const undoDir = path.join(folder, 'undo');
    const run = () =>
      upgradeConversations({ database: file, undoDir, memoryServer, scopeOf: () => 'project_app', now: new Date(0) });
    const report = run();
    expect(report).toMatchObject({
      checked: 4,
      upgraded: 3,
      changes: { memory: 2, 'memory-refresh': 1, mcp: 1, skills: 1, permission: 1 },
    });
    const db = new DatabaseSync(file);
    const row = (id: string) =>
      JSON.parse(String((db.prepare('SELECT extra FROM conversations WHERE id=?').get(id) as { extra: string }).extra));
    expect(row('old')).toMatchObject({
      session_mode: 'bypassPermissions',
      current_model_id: 'opus',
      skills: ['cron', 'video-reader'],
      mcp_server_ids: ['mail'],
      mcp_servers: ['gmail', 'workbarn_project_memory'],
      workspace: 'D:/Projects/App',
    });
    expect(row('team').session_mode).toBe('plan');
    // The group chat conversation: its memory file moved, its mode, session and snapshot were not written.
    expect(row('owner').session_mode).toBe('plan');
    expect(row('owner').session_mcp_servers).toEqual([memoryServer('project_app', 'claude', 'opus', undefined)]);
    expect(row('owner').mcp_server_ids).toEqual([]);
    expect(db.prepare("SELECT session_config AS c FROM acp_session WHERE conversation_id='owner'").get()).toEqual({
      c: JSON.stringify({ runtime: { current_mode_id: 'plan' } }),
    });
    expect(
      db
        .prepare(
          "SELECT resolved_permission_value AS p FROM conversation_assistant_snapshots WHERE conversation_id='owner'"
        )
        .get()
    ).toEqual({ p: 'plan' });
    const session = JSON.parse(
      String(
        (
          db.prepare("SELECT session_config FROM acp_session WHERE conversation_id='old'").get() as {
            session_config: string;
          }
        ).session_config
      )
    );
    expect(session).toEqual({ runtime: { current_mode_id: 'bypassPermissions', current_model_id: 'opus' }, other: 1 });
    expect(
      db
        .prepare(
          "SELECT resolved_permission_value AS p FROM conversation_assistant_snapshots WHERE conversation_id='old'"
        )
        .get()
    ).toEqual({ p: 'bypassPermissions' });
    db.close();

    const saved = JSON.parse(fs.readFileSync(report.undoFile!, 'utf8')) as Array<{
      id: string;
      extra: { session_mode: string };
    }>;
    expect(saved.find((entry) => entry.id === 'old')?.extra.session_mode).toBe('plan');
    expect(run()).toMatchObject({ upgraded: 0 });

    expect(undoConversationUpgrade(file, report.undoFile!)).toBe(3);
    const after = new DatabaseSync(file);
    expect(
      JSON.parse(
        String((after.prepare("SELECT extra FROM conversations WHERE id='owner'").get() as { extra: string }).extra)
      ).session_mcp_servers[0].transport.args[0]
    ).toBe('releases/old/worker.cjs');
    expect(
      JSON.parse(
        String((after.prepare("SELECT extra FROM conversations WHERE id='old'").get() as { extra: string }).extra)
      ).session_mode
    ).toBe('plan');
    after.close();
  });

  it('adds the in-app browser to the rows, and not when its connection is switched off', () => {
    const browser = {
      server: (caller?: { group?: string }) => ({
        id: 'workbarn-browser',
        name: 'workbarn-browser',
        transport: { type: 'stdio', command: 'node', args: ['b.js'], env: { WORKBARN_BROWSER_GROUP: caller?.group } },
      }),
      attach: true,
    };
    const names = (file: string, id: string): string[] => {
      const db = new DatabaseSync(file);
      const extra = JSON.parse(
        String((db.prepare('SELECT extra FROM conversations WHERE id=?').get(id) as { extra: string }).extra)
      ) as { session_mcp_servers?: Array<{ name: string }> };
      db.close();
      return (extra.session_mcp_servers ?? []).map((row) => row.name);
    };
    const on = database();
    const report = upgradeConversations({
      database: on,
      undoDir: path.join(folder, 'undo'),
      memoryServer,
      scopeOf: () => 'project_app',
      browser,
      now: new Date(0),
    });
    expect(report.changes.browser).toBe(2);
    expect(names(on, 'old')).toEqual(['workbarn_project_memory', 'workbarn-browser']);
    expect(names(on, 'team')).toEqual([]);
    // Each row's entry carries that row's own id.
    const check = new DatabaseSync(on);
    const groupOf = (id: string): unknown =>
      (
        JSON.parse(
          String((check.prepare('SELECT extra FROM conversations WHERE id=?').get(id) as { extra: string }).extra)
        ) as { session_mcp_servers: Array<{ name: string; transport: { env?: Record<string, string> } }> }
      ).session_mcp_servers.find((row) => row.name === 'workbarn-browser')?.transport.env?.WORKBARN_BROWSER_GROUP;
    expect([groupOf('old'), groupOf('new')]).toEqual(['old', 'new']);
    check.close();
    fs.rmSync(folder, { recursive: true, force: true });

    const off = database();
    const db = new DatabaseSync(off);
    db.prepare("INSERT INTO mcp_servers VALUES ('b','workbarn-browser',0,NULL)").run();
    db.close();
    const quiet = upgradeConversations({
      database: off,
      undoDir: path.join(folder, 'undo'),
      memoryServer,
      scopeOf: () => 'project_app',
      browser,
      now: new Date(0),
    });
    expect(quiet.changes.browser).toBeUndefined();
    expect(names(off, 'old')).toEqual(['workbarn_project_memory']);
  });

  it('does nothing without a database', () => {
    expect(
      upgradeConversations({
        database: path.join(os.tmpdir(), 'missing-db.db'),
        undoDir: os.tmpdir(),
        memoryServer,
        scopeOf: () => undefined,
      })
    ).toEqual({ checked: 0, upgraded: 0, changes: {} });
  });
});

describe('a team of one becomes an ordinary conversation again', () => {
  const lead = (id: string, created: number, messages: number) => ({
    id,
    created_at: created,
    messages,
    extra: {
      teamId: 'T',
      slot_id: 's',
      role: 'lead',
      team_mcp_stdio_config: { port: 1 },
      backend: 'claude',
      agent_id: 'c1',
    },
  });
  const root = { id: 'root', created_at: 1, messages: 5, extra: { workbarn_team_id: 'T', workbarn_code: true } };

  it('joins the lead conversations with messages to the original one and archives the rest', () => {
    const plan = soloTeamPlan(
      [
        { id: 'T', agents: [{ role: 'lead' }] },
        { id: 'BIG', agents: [{ role: 'lead' }, { role: 'teammate' }] },
      ],
      [root, lead('l2', 3, 0), lead('l1', 2, 40), { ...root, id: 'big-root', extra: { workbarn_team_id: 'BIG' } }]
    );
    expect(plan.teams).toEqual(['T']);
    expect(plan.extras.root).toEqual({ workbarn_code: true, workbarn_thread_parts: ['l1'] });
    expect(plan.extras.l1).toEqual({ backend: 'claude', agent_id: 'c1', workbarn_thread: 'root' });
    expect(plan.archive).toEqual(['l2']);
    // A team of two or more stays a team; a team of one without its original conversation is left alone.
    expect(plan.extras['big-root']).toBeUndefined();
    expect(soloTeamPlan([{ id: 'T', agents: [{}] }], [lead('l1', 2, 40)]).teams).toEqual([]);
  });

  it('runs before the upgrade, so the lead conversation gets today’s setup too, and can be undone', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-team-'));
    try {
      const file = path.join(folder, 'workbarn-backend.db');
      const db = new DatabaseSync(file);
      db.exec(`
        CREATE TABLE agent_metadata(agent_id TEXT, backend TEXT, yolo_id TEXT, available_models TEXT, available_modes TEXT, enabled INTEGER);
        CREATE TABLE assistant_preferences(assistant_definition_id TEXT, last_model_id TEXT, last_mcp_ids TEXT);
        CREATE TABLE assistant_definitions(id TEXT);
        CREATE TABLE conversation_assistant_snapshots(conversation_id TEXT, assistant_definition_id TEXT, agent_id TEXT, updated_at INTEGER, resolved_mcp_ids TEXT, resolved_model_id TEXT, resolved_permission_value TEXT);
        CREATE TABLE mcp_servers(id TEXT, name TEXT, enabled INTEGER, deleted_at INTEGER);
        CREATE TABLE conversations(id TEXT, type TEXT, extra TEXT, created_at INTEGER, archived_at INTEGER);
        CREATE TABLE acp_session(conversation_id TEXT, session_config TEXT);
        CREATE TABLE teams(id TEXT, agents TEXT, archived_at INTEGER);
        CREATE TABLE messages(id TEXT, conversation_id TEXT);
      `);
      db.prepare('INSERT INTO agent_metadata VALUES (?,?,?,?,?,1)').run(
        'c1',
        'claude',
        'bypassPermissions',
        JSON.stringify({ available_models: [{ id: 'opus' }] }),
        JSON.stringify({ available_modes: [{ id: 'bypassPermissions' }] })
      );
      db.prepare("INSERT INTO teams VALUES ('T', ?, NULL)").run(JSON.stringify([{ role: 'lead' }]));
      const insert = db.prepare('INSERT INTO conversations VALUES (?,?,?,?,NULL)');
      insert.run('root', 'acp', JSON.stringify({ ...root.extra, backend: 'claude', agent_id: 'c1' }), 1);
      insert.run(
        'l1',
        'acp',
        JSON.stringify({ ...lead('l1', 2, 1).extra, session_mode: 'default', current_model_id: 'opus' }),
        2
      );
      insert.run('l2', 'acp', JSON.stringify(lead('l2', 3, 0).extra), 3);
      db.prepare("INSERT INTO messages VALUES ('m1','l1')").run();
      db.close();

      const report = upgradeConversations({
        database: file,
        undoDir: path.join(folder, 'undo'),
        memoryServer,
        scopeOf: () => 'project_cad',
        now: new Date(5000),
      });
      expect(report.soloTeams).toBe(1);
      const check = new DatabaseSync(file);
      const extra = (id: string) =>
        JSON.parse(
          String((check.prepare('SELECT extra FROM conversations WHERE id=?').get(id) as { extra: string }).extra)
        );
      expect(extra('root').workbarn_thread_parts).toEqual(['l1']);
      expect(extra('root').workbarn_team_id).toBeUndefined();
      expect(extra('l1')).toMatchObject({ workbarn_thread: 'root', session_mode: 'bypassPermissions' });
      expect(extra('l1').teamId).toBeUndefined();
      expect(extra('l1').mcp_servers).toContain('workbarn_project_memory');
      expect(check.prepare("SELECT archived_at AS a FROM conversations WHERE id='l2'").get()).toEqual({ a: 5000 });
      expect(check.prepare("SELECT archived_at AS a FROM teams WHERE id='T'").get()).toEqual({ a: 5000 });
      check.close();

      undoConversationUpgrade(
        file,
        path.join(folder, 'undo', `${new Date(5000).toISOString().replace(/[:.]/g, '-')}-teams.json`)
      );
      const after = new DatabaseSync(file);
      expect(after.prepare("SELECT archived_at AS a FROM teams WHERE id='T'").get()).toEqual({ a: null });
      expect(after.prepare("SELECT archived_at AS a FROM conversations WHERE id='l2'").get()).toEqual({ a: null });
      expect(
        JSON.parse(
          String((after.prepare("SELECT extra FROM conversations WHERE id='root'").get() as { extra: string }).extra)
        ).workbarn_team_id
      ).toBe('T');
      after.close();
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('the memory server knows its conversation (Auto dispatcher tools)', () => {
  it('passes the conversation id as the caller and refreshes a server without it', () => {
    const callers: Array<string | undefined> = [];
    const withCaller: UpgradeContext['memoryServer'] = (scope, engine, model, effort, caller) => {
      callers.push(caller);
      const server = memoryServer(scope, engine, model, effort);
      const args = (server.transport as { args: string[] }).args;
      return {
        ...server,
        transport: { ...server.transport, args: [...args, ...(caller ? ['--caller', caller] : [])] },
      };
    };
    const extra = {
      backend: 'codex',
      agent_id: 'x1',
      workspace: 'D:/Projects/App',
      session_mode: 'full-access',
      current_mode_id: 'full-access',
      current_model_id: 'gpt-6.1-sol',
      skills: ['cron', 'video-reader'],
      mcp_server_ids: ['mail'],
      session_mcp_servers: [memoryServer('project_app', 'codex', 'gpt-6.1-sol', undefined)],
    };
    const result = upgradeExtra(extra, { ...ctx, memoryServer: withCaller }, 'conv-1');
    expect(callers).toEqual(['conv-1']);
    expect(result?.changes).toEqual(['memory-refresh']);
    expect(JSON.stringify(result?.extra.session_mcp_servers)).toContain('"--caller","conv-1"');
  });
});
