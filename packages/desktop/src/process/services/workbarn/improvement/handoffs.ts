import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AutoBrand } from '@/common/platformTypes';

/**
 * Requests to improve Workbarn itself that agents in other modules (apps, Messages, project chats) hand over to
 * 「改进 Workbarn」. The memory tool `platform_open_improvement` writes one file per request; Workbarn's main
 * process picks it up and starts a conversation in the workbench, so the work runs where the Workbarn rules apply.
 */
export type ImprovementHandoff = {
  request: string;
  title: string;
  engine: 'claude' | 'codex';
  model?: string;
  effort?: string;
  /** The module the request came from, e.g. "trading app" (shown to the new conversation). */
  from?: string;
  createdAt: string;
};

export const HANDOFF_DIR = 'improvement-handoffs';
/** The category the handed-over conversations are filed under (「Workbarn 自身改进」). */
export const HANDOFF_CATEGORY = 'workbarn';
const MAX_REQUEST = 20_000;

const text = (value: unknown, limit: number): string => (typeof value === 'string' ? value.trim().slice(0, limit) : '');

/** Queues one request (memory tool side). Written under a temporary name first so a reader never sees half a file. */
export function queueHandoff(stateDir: string, input: Omit<ImprovementHandoff, 'createdAt'>): string {
  const request = text(input.request, MAX_REQUEST);
  if (!request) throw new Error('Describe the Workbarn change in `request`.');
  const dir = path.join(stateDir, HANDOFF_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const temporary = path.join(dir, `${id}.tmp`);
  const handoff: ImprovementHandoff = {
    request,
    title: text(input.title, 80) || request.split('\n')[0].slice(0, 60),
    engine: input.engine === 'claude' ? 'claude' : 'codex',
    ...(input.model ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(text(input.from, 120) ? { from: text(input.from, 120) } : {}),
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(temporary, JSON.stringify(handoff));
  fs.renameSync(temporary, path.join(dir, `${id}.json`));
  return id;
}

/** Takes every queued request (main process side), oldest first; each file is removed as it is taken. */
export function takeHandoffs(stateDir: string): ImprovementHandoff[] {
  const dir = path.join(stateDir, HANDOFF_DIR);
  let names: string[];
  try {
    names = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .sort();
  } catch {
    return [];
  }
  const taken: ImprovementHandoff[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      fs.rmSync(file, { force: true });
      const request = text(raw.request, MAX_REQUEST);
      if (!request) continue;
      taken.push({
        request,
        title: text(raw.title, 80) || request.split('\n')[0].slice(0, 60),
        engine: raw.engine === 'claude' ? 'claude' : 'codex',
        ...(text(raw.model, 120) ? { model: text(raw.model, 120) } : {}),
        ...(text(raw.effort, 40) ? { effort: text(raw.effort, 40) } : {}),
        ...(text(raw.from, 120) ? { from: text(raw.from, 120) } : {}),
        createdAt: text(raw.createdAt, 40) || new Date().toISOString(),
      });
    } catch (error) {
      console.warn('[ImprovementHandoff] Skipped an unreadable request:', name, error);
      fs.rmSync(file, { force: true });
    }
  }
  return taken;
}

type Row = Record<string, unknown>;
const record = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const rows = (value: unknown): Row[] => {
  const data = record(value).data ?? value;
  return Array.isArray(data) ? data.map(record) : [];
};

export type HandoffDeps = {
  /** Workbarn's conversation backend (WorkbarnCore); returns the parsed JSON body. */
  backend: (method: 'GET' | 'POST', relative: string, body?: unknown) => Promise<unknown>;
  /** The trusted desktop transport's preparation (memory connection, project memory) of a backend request. */
  prepare: (method: string, endpoint: string, body: unknown) => Promise<unknown>;
  /** Source checkpoint so the conversation can be reverted like one started in the workbench. */
  checkpoint: (conversationId: string) => Promise<unknown>;
  /** Tells the user the conversation has started (clicking opens it in 「改进 Workbarn」). */
  notify: (conversationId: string, title: string) => void;
  /** The platform root: the folder improvement conversations work in. */
  root: string;
  locale: string;
};

/** The first message: the user's request plus where it came from. */
export const handoffMessage = (handoff: ImprovementHandoff): string =>
  [
    handoff.request,
    '',
    `(Handed over to 「改进 Workbarn」 from ${handoff.from || 'another Workbarn module'}: this is a change to Workbarn itself. Work on it here with the Workbarn improvement rules.)`,
  ].join('\n');

/** The backend's agent for an engine (any other CLI agent when it is missing and `strict` is off). */
export type ChosenAgent = { assistant: Row; permission: string; engine: string; sameEngine: boolean };

/**
 * Picks the generated assistant of `engine` and its full auto permission mode (the agent's own auto-approve mode,
 * like a conversation started in the workbench). With `strict`, only that engine's assistant is accepted; `agentId`
 * names the login to use when the CLI has several.
 */
export async function chooseAgent(
  backend: HandoffDeps['backend'],
  engine: AutoBrand,
  strict = false,
  agentId?: string
): Promise<ChosenAgent> {
  const assistants = rows(await backend('GET', '/api/assistants')).filter(
    (row) => row.source === 'generated' && row.enabled !== false && record(row.agent).acp_backend
  );
  const usable = assistants.filter((row) => record(row.agent).acp_backend === engine && row.agent_status !== 'missing');
  const assistant =
    (agentId ? usable.find((row) => row.agent_id === agentId) : undefined) ??
    usable[0] ??
    (strict ? undefined : assistants.find((row) => row.agent_status !== 'missing'));
  if (!assistant)
    throw new Error(strict ? `No ${engine} agent is available.` : 'No Claude Code or Codex agent is available.');
  const agents = rows(await backend('GET', '/api/agents/management'));
  const permission = String(agents.find((row) => row.id === assistant.agent_id)?.yolo_id || 'yolo');
  const actual = String(record(assistant.agent).acp_backend);
  return { assistant, permission, engine: actual, sameEngine: actual === engine };
}

/** Starts one handed-over request as a new 「改进 Workbarn」 conversation and returns its id. */
export async function openImprovement(deps: HandoffDeps, handoff: ImprovementHandoff): Promise<string> {
  const { assistant, permission, sameEngine } = await chooseAgent(deps.backend, handoff.engine);
  const body = {
    name: handoff.title,
    assistant: {
      id: assistant.id,
      locale: deps.locale,
      conversation_overrides: {
        permission,
        ...(sameEngine && handoff.model ? { model: handoff.model } : {}),
        ...(sameEngine && handoff.effort ? { thought_level: handoff.effort } : {}),
      },
    },
    extra: {
      workspace: deps.root,
      workbarn_improvement: HANDOFF_CATEGORY,
      workbarn_engine: String(record(assistant.agent).acp_backend),
      workbarn_handoff_from: handoff.from || 'other',
      ...(sameEngine && handoff.model ? { current_model_id: handoff.model } : {}),
    },
  };
  const created = record(
    await deps.backend('POST', '/api/conversations', await deps.prepare('POST', '/api/conversations', body))
  );
  const id = String(record(created.data).id ?? created.id ?? '');
  if (!id) throw new Error('The backend did not return the new conversation.');
  await deps.checkpoint(id).catch((error: unknown): void => console.warn('[ImprovementHandoff] No checkpoint:', error));
  await deps
    .backend('POST', `/api/conversations/${encodeURIComponent(id)}/runtime/ensure`, {})
    .catch((): undefined => undefined);
  const endpoint = `/api/conversations/${encodeURIComponent(id)}/messages`;
  await deps.backend('POST', endpoint, await deps.prepare('POST', endpoint, { content: handoffMessage(handoff) }));
  deps.notify(id, handoff.title);
  return id;
}
