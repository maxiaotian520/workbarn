import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BROWSER_SERVER_NAME, withBrowserServer, type BrowserAttachment } from './browser/sessionServer';

/**
 * Brings existing Claude Code / Codex conversations up to what a new conversation gets today, in place, so an old
 * conversation keeps its CLI session (and history) but runs with the current setup:
 *  - the agent's current MCP connections (added; connections the conversation already had stay),
 *  - Workbarn's memory server, pointing at the current release (every install moves its worker file),
 *  - the in-app browser's tools (see `browser/sessionServer`), likewise pointing at the current release,
 *  - the current default skills (added),
 *  - the agent's current model when the old one is gone or a superseded generation,
 *  - full auto permission (the user's choice, 2026-11-14).
 *
 * WorkbarnCore refuses to change MCP and skill snapshots after creation through its API, but it reads them from the
 * conversation row on every runtime start; so Workbarn edits the rows before WorkbarnCore starts (see
 * `applicationBridge`). Team members (driven by their team) and health checks are left alone. Every changed row's
 * previous settings are saved to `data/platform/conversation-upgrade/<time>.json` first, so a run can be undone.
 */

type Json = Record<string, unknown>;
type Engine = 'claude' | 'codex';

/** A session MCP server as WorkbarnCore stores it on a conversation. */
export type SessionServer = { id: string; name: string; transport: Json };

export type UpgradeAgent = {
  backend: Engine;
  /** The agent's full auto permission mode id. */
  fullAuto: string;
  /** Model ids the agent offers now. */
  models: string[];
  /** The model new conversations of this agent start with. */
  preferredModel?: string;
  /** MCP connections new conversations of this agent start with. */
  defaultMcpIds: string[];
  /** Skills new conversations of this agent start with. */
  defaultSkills: string[];
};

export type UpgradeContext = {
  /** By agent id. */
  agents: Record<string, UpgradeAgent>;
  /** Names of the MCP servers that exist and are enabled, by id. */
  mcpNames: Record<string, string>;
  /** `caller`: the conversation's id, so the memory tools know whose they are (Auto dispatcher tools). */
  memoryServer: (scope: string, engine: Engine, model?: string, effort?: string, caller?: string) => SessionServer;
  /** The memory scope of a conversation without a memory server yet (its project, or mail); none to skip. */
  scopeOf: (extra: Json) => string | undefined;
  /** The in-app browser's tools for conversations; none to leave every conversation as it is. */
  browser?: BrowserAttachment;
  /** The user switched the browser connection off: conversations lose it. */
  browserDisabled?: boolean;
};

export const MEMORY_SERVER = 'workbarn_project_memory';
const MEMORY_SERVER_ID = 'workbarn-project-memory';

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
const objects = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter((item): item is Json => Boolean(item) && typeof item === 'object') : [];
const union = (first: string[], second: string[]): string[] => [...new Set([...first, ...second])];
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** A model of an older generation than the agent's current ones (still offered, but replaced like a missing one). */
export const isSupersededModel = (backend: Engine, model: string): boolean =>
  backend === 'codex' ? /^gpt-[0-5]\./.test(model) : /^claude-[a-z]+-[0-4]-/.test(model);

/** The model an old conversation should use now (`undefined` = keep its own). */
export function upgradedModel(agent: UpgradeAgent, current: string | undefined): string | undefined {
  const usable = (model: string | undefined): model is string =>
    Boolean(model) && agent.models.includes(model!) && !isSupersededModel(agent.backend, model!);
  if (!current || usable(current)) return undefined;
  if (usable(agent.preferredModel)) return agent.preferredModel;
  return agent.models.find((model) => model !== 'default' && usable(model));
}

const argAfter = (args: string[], flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};

/** What changed, in words, for the log and the undo file. */
export type Upgrade = {
  extra: Json;
  changes: string[];
  /** Only the memory and browser tools were refreshed: the session's mode, model and snapshot are not written. */
  serversOnly?: boolean;
};

/** A conversation a team runs as one of its members: the team rebuilds its connections on every start. */
const MEMBER_KEYS = ['teamId', 'team_id', 'slot_id'];

/**
 * One conversation's settings brought up to date, or `null` when it is already current or not followed
 * (other agents, team members, health checks).
 *
 * The conversation a group chat was made from (`workbarn_team_id`) keeps its own settings, but it starts with the
 * memory and browser tools stored on it, and those are files of a release: every install moves them and removes old
 * releases, which left such conversations without memory (2026-12-29: 25 of them). So these two tools are refreshed
 * for it as well, and only these: nothing is added and nothing else is touched.
 */
export function upgradeExtra(extra: Json, ctx: UpgradeContext, id?: string): Upgrade | null {
  const agent = ctx.agents[String(extra.agent_id ?? '')];
  if (!agent || agent.backend !== extra.backend) return null;
  if (extra.is_health_check === true || MEMBER_KEYS.some((key) => extra[key] != null)) return null;
  const serversOnly = extra.workbarn_team_id != null;
  const next: Json = { ...extra };
  const changes: string[] = [];

  if (!serversOnly) {
    // MCP connections: keep the conversation's own, add the agent's current ones that still exist.
    const ownIds = strings(extra.mcp_server_ids);
    const ids = union(
      ownIds,
      agent.defaultMcpIds.filter((id) => ctx.mcpNames[id])
    );
    if (ids.length !== ownIds.length) {
      next.mcp_server_ids = ids;
      changes.push('mcp');
    }

    // Skills.
    const ownSkills = strings(extra.skills);
    const skills = union(ownSkills, agent.defaultSkills);
    if (skills.length !== ownSkills.length) {
      next.skills = skills;
      changes.push('skills');
    }

    // Model.
    const model = upgradedModel(agent, typeof extra.current_model_id === 'string' ? extra.current_model_id : undefined);
    if (model) {
      next.current_model_id = model;
      changes.push('model');
    }

    // Permission: full auto.
    if (extra.session_mode !== agent.fullAuto || extra.current_mode_id !== agent.fullAuto) {
      next.session_mode = agent.fullAuto;
      next.current_mode_id = agent.fullAuto;
      changes.push('permission');
    }
  }

  // Workbarn memory: refreshed to the current release, or added.
  const sessions = objects(extra.session_mcp_servers);
  const memory = sessions.find((row) => row.name === MEMORY_SERVER);
  const memoryArgs = strings((memory?.transport as Json | undefined)?.args);
  const scope = argAfter(memoryArgs, '--scope') ?? (serversOnly ? undefined : ctx.scopeOf(extra));
  if (scope && (memory || !serversOnly)) {
    const engine = (argAfter(memoryArgs, '--engine') ?? (agent.backend === 'claude' ? 'claude' : 'codex')) as Engine;
    const server = ctx.memoryServer(
      scope,
      engine,
      typeof next.current_model_id === 'string' ? next.current_model_id : undefined,
      typeof extra.thought_level === 'string' ? extra.thought_level : undefined,
      id
    );
    if (!memory || !same(memory.transport, server.transport)) {
      next.session_mcp_servers = [...sessions.filter((row) => row.name !== MEMORY_SERVER), server];
      changes.push(memory ? 'memory-refresh' : 'memory');
    }
  }

  // The in-app browser: added, refreshed to the current release, or taken out when it is switched off.
  const withBrowser = withBrowserServer(
    next.session_mcp_servers ?? sessions,
    serversOnly && ctx.browser ? { ...ctx.browser, attach: false } : ctx.browser,
    !ctx.browserDisabled,
    id ? { group: id } : undefined
  );
  if (withBrowser) {
    next.session_mcp_servers = withBrowser;
    changes.push('browser');
  }

  if (!changes.length) return null;
  if (serversOnly) {
    // The same tools at a new place: the names and statuses shown in the chat stay, minus a tool that was taken out.
    const left = new Set(objects(next.session_mcp_servers).map((row) => String(row.name)));
    const gone = sessions.map((row) => String(row.name)).filter((name) => !left.has(name));
    if (gone.length) {
      next.mcp_servers = strings(extra.mcp_servers).filter((name) => !gone.includes(name));
      next.mcp_statuses = objects(extra.mcp_statuses).filter((row) => !gone.includes(String(row.name)));
    }
    return { extra: next, changes, serversOnly };
  }
  // The names and statuses shown in the chat follow the connections.
  const sessionRows = objects(next.session_mcp_servers);
  const ownNames = strings(extra.mcp_servers);
  const nameOf = (id: string, index: number): string => ctx.mcpNames[id] ?? ownNames[index] ?? id;
  next.mcp_servers = [
    ...strings(next.mcp_server_ids).map(nameOf),
    ...sessionRows.map((row) => String(row.name)),
  ].filter((name, index, all) => all.indexOf(name) === index);
  const statuses = objects(extra.mcp_statuses);
  next.mcp_statuses = [
    ...strings(next.mcp_server_ids).map((id, index) => ({ id, name: nameOf(id, index) })),
    ...sessionRows.map((row) => ({ id: String(row.id ?? row.name), name: String(row.name) })),
  ].map((row) => statuses.find((status) => status.id === row.id) ?? { ...row, status: 'loaded' });
  return { extra: next, changes };
}

// ── Running it on WorkbarnCore's database ─────────────────────────────────────────

type Statement = {
  all(...params: unknown[]): Json[];
  get(...params: unknown[]): Json | undefined;
  run(...params: unknown[]): unknown;
};
type Database = { prepare(sql: string): Statement; exec(sql: string): void; close(): void };

const parse = (text: unknown, fallback: unknown = {}): unknown => {
  try {
    return JSON.parse(String(text));
  } catch {
    return fallback;
  }
};

/** Agent settings new conversations start with, read from WorkbarnCore's tables. */
export function readAgents(db: Database): Record<string, UpgradeAgent> {
  const agents: Record<string, UpgradeAgent> = {};
  const rows = db
    .prepare(
      "SELECT agent_id, backend, yolo_id, available_models, available_modes FROM agent_metadata WHERE backend IN ('claude','codex') AND enabled=1"
    )
    .all();
  for (const row of rows) {
    const id = String(row.agent_id);
    const backend = row.backend as Engine;
    const modes = objects((parse(row.available_modes) as Json).available_modes).map((mode) => String(mode.id));
    const models = objects((parse(row.available_models) as Json).available_models).map((model) => String(model.id));
    const fullAuto = ['bypassPermissions', 'full-access'].find((mode) => modes.includes(mode)) ?? String(row.yolo_id);
    // What the start page uses for this agent: its last choices (WorkbarnCore's "auto" defaults).
    const preference = db
      .prepare(
        'SELECT p.last_model_id, p.last_mcp_ids FROM assistant_preferences p JOIN assistant_definitions d ON d.id=p.assistant_definition_id WHERE d.id IN (SELECT assistant_definition_id FROM conversation_assistant_snapshots WHERE agent_id=? ORDER BY updated_at DESC LIMIT 1)'
      )
      .get(id);
    // The newest ordinary conversation of the agent shows the skills a new one gets.
    const newest = db
      .prepare(
        "SELECT extra FROM conversations WHERE json_extract(extra,'$.agent_id')=? AND json_extract(extra,'$.workbarn_code') IS NULL AND json_extract(extra,'$.teamId') IS NULL ORDER BY created_at DESC LIMIT 1"
      )
      .get(id);
    agents[id] = {
      backend,
      fullAuto,
      models,
      preferredModel: typeof preference?.last_model_id === 'string' ? preference.last_model_id : undefined,
      defaultMcpIds: strings(parse(preference?.last_mcp_ids, [])),
      defaultSkills: strings((parse(newest?.extra) as Json).skills),
    };
  }
  return agents;
}

export function readMcpNames(db: Database): Record<string, string> {
  return Object.fromEntries(
    db
      .prepare('SELECT id, name FROM mcp_servers WHERE enabled=1 AND deleted_at IS NULL')
      .all()
      .map((row) => [String(row.id), String(row.name)])
  );
}

/** The user switched the in-app browser's connection off in the MCP settings (no row yet counts as on). */
export function browserSwitchedOff(db: Database): boolean {
  const row = db
    .prepare('SELECT enabled FROM mcp_servers WHERE name=? AND deleted_at IS NULL')
    .get(BROWSER_SERVER_NAME);
  return row !== undefined && Number(row.enabled) === 0;
}

// ── Teams of one ────────────────────────────────────────────────────────────

/** Keys that make a conversation a team member's; dropped when a team of one becomes an ordinary conversation. */
const TEAM_KEYS = ['teamId', 'slot_id', 'role', 'team_mcp_stdio_config', 'assistant_mcp_fingerprint'];

type TeamRow = { id: string; agents: unknown[] };
type ConversationRow = { id: string; extra: Json; created_at: number; messages: number };

/** What turning teams of one back into ordinary conversations changes. */
export type SoloTeamPlan = { teams: string[]; extras: Record<string, Json>; archive: string[] };

/**
 * A team whose only member is its lead is one agent in a group chat window. When it was made from a conversation
 * ("add members": the conversation stores `workbarn_team_id`), that conversation becomes ordinary again and the
 * lead's conversations that have messages become its later parts (see renderer `agentThread`): the page shows one
 * timeline in the normal chat window and the next message continues the lead's own session. The lead's empty
 * conversations and the team are archived (not deleted).
 */
export function soloTeamPlan(teams: TeamRow[], conversations: ConversationRow[]): SoloTeamPlan {
  const plan: SoloTeamPlan = { teams: [], extras: {}, archive: [] };
  for (const team of teams) {
    if (team.agents.length !== 1) continue;
    const root = conversations.find((row) => row.extra.workbarn_team_id === team.id && row.extra.teamId == null);
    if (!root) continue;
    const leads = conversations
      .filter((row) => row.extra.teamId === team.id)
      .toSorted((a, b) => a.created_at - b.created_at);
    const kept = leads.filter((row) => row.messages > 0);
    const { workbarn_team_id: _team, ...rootExtra } = root.extra;
    plan.extras[root.id] = {
      ...rootExtra,
      workbarn_thread_parts: union(
        strings(root.extra.workbarn_thread_parts),
        kept.map((row) => row.id)
      ),
    };
    for (const lead of kept)
      plan.extras[lead.id] = {
        ...Object.fromEntries(Object.entries(lead.extra).filter(([key]) => !TEAM_KEYS.includes(key))),
        workbarn_thread: root.id,
      };
    plan.archive.push(...leads.filter((row) => row.messages === 0).map((row) => row.id));
    plan.teams.push(team.id);
  }
  return plan;
}

/** Applies `soloTeamPlan` to WorkbarnCore's tables, saving what it replaces to `undoFile` first. */
function dissolveSoloTeams(db: Database, undoFile: string, now: number): number {
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('teams','messages')")
      .all()
      .map((row) => String(row.name))
  );
  if (tables.size < 2) return 0;
  const teams = db
    .prepare('SELECT id, agents FROM teams WHERE archived_at IS NULL')
    .all()
    .map((row) => ({ id: String(row.id), agents: parse(row.agents, []) as unknown[] }))
    .filter((team) => Array.isArray(team.agents));
  if (!teams.some((team) => team.agents.length === 1)) return 0;
  const conversations = db
    .prepare(
      "SELECT c.id, c.extra, c.created_at, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id=c.id) AS messages FROM conversations c WHERE c.archived_at IS NULL AND (c.extra LIKE '%workbarn_team_id%' OR c.extra LIKE '%teamId%')"
    )
    .all()
    .map((row) => ({
      id: String(row.id),
      extra: parse(row.extra) as Json,
      created_at: Number(row.created_at),
      messages: Number(row.messages),
    }));
  const plan = soloTeamPlan(teams, conversations);
  if (!plan.teams.length) return 0;
  const before = conversations.filter((row) => plan.extras[row.id] || plan.archive.includes(row.id));
  fs.mkdirSync(path.dirname(undoFile), { recursive: true });
  fs.writeFileSync(
    undoFile,
    JSON.stringify(
      { teams: plan.teams, archived: plan.archive, conversations: before.map(({ id, extra }) => ({ id, extra })) },
      null,
      1
    )
  );
  const updateRow = db.prepare('UPDATE conversations SET extra=? WHERE id=?');
  const archiveRow = db.prepare('UPDATE conversations SET archived_at=? WHERE id=?');
  const archiveTeam = db.prepare('UPDATE teams SET archived_at=? WHERE id=?');
  db.exec('BEGIN');
  try {
    for (const [id, extra] of Object.entries(plan.extras)) updateRow.run(JSON.stringify(extra), id);
    for (const id of plan.archive) archiveRow.run(now, id);
    for (const id of plan.teams) archiveTeam.run(now, id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return plan.teams.length;
}

export type UpgradeReport = {
  checked: number;
  upgraded: number;
  changes: Record<string, number>;
  undoFile?: string;
  /** Teams of one turned back into ordinary conversations (their own undo file: `<time>-teams.json`). */
  soloTeams?: number;
};

/**
 * Upgrades every conversation in WorkbarnCore's database. Must run while WorkbarnCore is stopped. Rows are written in one
 * transaction after their previous settings are saved to `undoDir`.
 */
export function upgradeConversations(input: {
  database: string;
  undoDir: string;
  memoryServer: UpgradeContext['memoryServer'];
  scopeOf: UpgradeContext['scopeOf'];
  browser?: BrowserAttachment;
  now?: Date;
}): UpgradeReport {
  const report: UpgradeReport = { checked: 0, upgraded: 0, changes: {} };
  if (!fs.existsSync(input.database)) return report;
  const db = new DatabaseSync(input.database) as unknown as Database;
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const now = input.now ?? new Date();
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    // First, so the lead conversations of a team of one are upgraded below like any other conversation.
    const solo = dissolveSoloTeams(db, path.join(input.undoDir, `${stamp}-teams.json`), now.getTime());
    if (solo) report.soloTeams = solo;
    const ctx: UpgradeContext = {
      agents: readAgents(db),
      mcpNames: readMcpNames(db),
      memoryServer: input.memoryServer,
      scopeOf: input.scopeOf,
      browser: input.browser,
      browserDisabled: browserSwitchedOff(db),
    };
    const rows = db
      .prepare("SELECT id, extra FROM conversations WHERE archived_at IS NULL AND type IN ('acp','antigravity')")
      .all();
    const updates: Array<{ id: string; before: Json; after: Upgrade }> = [];
    for (const row of rows) {
      report.checked += 1;
      const before = parse(row.extra) as Json;
      const after = upgradeExtra(before, ctx, String(row.id));
      if (after) updates.push({ id: String(row.id), before, after });
    }
    if (!updates.length) return report;
    fs.mkdirSync(input.undoDir, { recursive: true });
    report.undoFile = path.join(input.undoDir, `${stamp}.json`);
    fs.writeFileSync(
      report.undoFile,
      JSON.stringify(
        updates.map(({ id, before, after }) => ({ id, changes: after.changes, extra: before })),
        null,
        1
      )
    );
    const updateRow = db.prepare('UPDATE conversations SET extra=? WHERE id=?');
    const readSession = db.prepare('SELECT session_config FROM acp_session WHERE conversation_id=?');
    const updateSession = db.prepare('UPDATE acp_session SET session_config=? WHERE conversation_id=?');
    const updateSnapshot = db.prepare(
      'UPDATE conversation_assistant_snapshots SET resolved_mcp_ids=?, resolved_model_id=?, resolved_permission_value=? WHERE conversation_id=?'
    );
    db.exec('BEGIN');
    try {
      for (const { id, after } of updates) {
        const extra = after.extra;
        updateRow.run(JSON.stringify(extra), id);
        // A group chat's own conversation: only its tool files moved; its mode, model and snapshot are not ours.
        if (!after.serversOnly) {
          // WorkbarnCore also keeps the session's mode and model; keep them in step (the row wins on start anyway).
          const session = readSession.get(id);
          if (session) {
            const config = parse(session.session_config) as Json;
            const runtime = { ...(config.runtime as Json | undefined) };
            runtime.current_mode_id = extra.current_mode_id;
            if (typeof extra.current_model_id === 'string') runtime.current_model_id = extra.current_model_id;
            updateSession.run(JSON.stringify({ ...config, runtime }), id);
          }
          updateSnapshot.run(
            JSON.stringify(strings(extra.mcp_server_ids)),
            typeof extra.current_model_id === 'string' ? extra.current_model_id : null,
            String(extra.session_mode),
            id
          );
        }
        report.upgraded += 1;
        for (const change of after.changes) report.changes[change] = (report.changes[change] ?? 0) + 1;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return report;
  } finally {
    db.close();
  }
}

/** Puts back what a run saved: the rows of one undo file (and, for a `-teams` file, its teams and archived rows). */
export function undoConversationUpgrade(database: string, undoFile: string): number {
  const saved = parse(fs.readFileSync(undoFile, 'utf8'), []) as
    | Array<{ id: string; extra: Json }>
    | { teams: string[]; archived: string[]; conversations: Array<{ id: string; extra: Json }> };
  const rows = Array.isArray(saved) ? saved : saved.conversations;
  const db = new DatabaseSync(database) as unknown as Database;
  try {
    const update = db.prepare('UPDATE conversations SET extra=? WHERE id=?');
    for (const row of rows) update.run(JSON.stringify(row.extra), row.id);
    if (!Array.isArray(saved)) {
      const unarchive = db.prepare('UPDATE conversations SET archived_at=NULL WHERE id=?');
      for (const id of saved.archived) unarchive.run(id);
      const team = db.prepare('UPDATE teams SET archived_at=NULL WHERE id=?');
      for (const id of saved.teams) team.run(id);
    }
    return rows.length;
  } finally {
    db.close();
  }
}
