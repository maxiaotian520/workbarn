import WebSocket from 'ws';
import { WORKBARN_CONTEXT_END, WORKBARN_CONTEXT_START, isQuotaReply, stripTaskMarker } from '@/common/platformTypes';
import { readTurn } from '@process/startup/taskLoop/rules';
import { chooseAgent } from '../improvement/handoffs';
import { GEMINI_STANDARD_MODEL } from '../updates/routing/autoProfiles';
import { workerEffort, type AutoTask } from './types';

/**
 * Worker conversations on Workbarn's conversation backend (WorkbarnCore), made like a 「改进 Workbarn」 hand-over
 * (`improvement/handoffs.ts openImprovement`): the brand's generated assistant with its full auto permission, the
 * dispatcher's model and effort, and `extra` passed through `knowledge.prepare()` so the worker gets the memory and
 * browser MCP servers. A worker's turn end is read like the task follow-up does (WebSocket `turn.completed`, then
 * `readTurn()` on its newest messages).
 */

type Row = Record<string, unknown>;
const record = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};

export type BackendCall = (method: 'GET' | 'POST' | 'DELETE', relative: string, body?: unknown) => Promise<unknown>;

export type SessionDeps = {
  backend: BackendCall;
  /** `knowledge.prepare` (memory, browser) of a backend request. */
  prepare: (method: string, endpoint: string, body: unknown) => Promise<unknown>;
  /** Called with the creation request and its answer (links the new conversation's caller keys). */
  created: (body: unknown, response: unknown) => void;
  locale: string;
};

/** Most subagents a worker may start itself (design §4.3). */
export const WORKER_SUBAGENTS = 3;

const hidden = (visible: string, note: string): string =>
  `${visible}\n\n${WORKBARN_CONTEXT_START}\n${note}\n${WORKBARN_CONTEXT_END}`;

/** The worker's first message: the dispatcher's prompt plus Workbarn's worker rules (hidden in the chat). */
export function workerMessage(task: AutoTask): string {
  const place = task.worktree
    ? `You work in a separate git worktree of the project: ${task.worktree.path} (branch ${task.worktree.branch}). Change files only there; Workbarn commits what you leave and merges it after the dispatcher checks it and the tests pass.`
    : task.outputDir
      ? `Write every file you produce into ${task.outputDir} and name them in your summary.`
      : '';
  return hidden(
    task.prompt,
    [
      `[Workbarn Auto worker] You are a background worker. A dispatcher split a larger task and gave you exactly this part: "${task.title}".`,
      'Do only this task; do not start on other parts of the larger task and do not dispatch tasks yourself (no auto_* tools).',
      `Use at most ${WORKER_SUBAGENTS} subagents of your own.`,
      place,
      'Nobody reads this conversation while you work: do not ask questions; decide sensibly and note open points.',
      task.reviewOf
        ? 'End with the VERDICT line and your findings exactly as the task asks.'
        : 'End with a short result summary: what you did, the files you changed or produced, test results, and anything left open.',
    ]
      .filter(Boolean)
      .join('\n')
  );
}

/** A continued chain's next task in the same worker conversation. */
export function chainMessage(task: AutoTask): string {
  return hidden(
    task.prompt,
    `[Workbarn Auto worker] Next task in this conversation: "${task.title}". Same rules as before: do only this task, at most ${WORKER_SUBAGENTS} subagents, end with a short result summary.`
  );
}

/** Creates the worker conversation and sends its first message; returns the conversation id. */
export async function openWorker(deps: SessionDeps, task: AutoTask, workspace: string): Promise<string> {
  const { assistant, permission } = await chooseAgent(
    (method, relative, body) => deps.backend(method, relative, body),
    task.brand,
    true
  );
  // After a switch the dispatcher's model means nothing to the new brand: its default, or Gemini's everyday model.
  const fallbackModel = task.brand === 'antigravity' ? GEMINI_STANDARD_MODEL : undefined;
  const model = task.switchedFrom ? fallbackModel : task.model || undefined;
  const effort = workerEffort(task);
  const body = {
    name: `Auto · ${task.title}`,
    assistant: {
      id: assistant.id,
      locale: deps.locale,
      conversation_overrides: {
        permission,
        ...(model ? { model } : {}),
        ...(effort ? { thought_level: effort } : {}),
      },
    },
    extra: {
      workspace,
      workbarn_engine: task.brand,
      workbarn_auto_worker: task.rootId,
      workbarn_auto_task: task.id,
      workbarn_auto_scope: task.scope,
      ...(model ? { current_model_id: model } : {}),
    },
  };
  const prepared = await deps.prepare('POST', '/api/conversations', body);
  const created = record(await deps.backend('POST', '/api/conversations', prepared));
  deps.created(prepared, created);
  const id = String(record(created.data).id ?? created.id ?? '');
  if (!id) throw new Error('The backend did not return the worker conversation.');
  await send(deps, id, workerMessage(task));
  return id;
}

/** Sends a message into a worker conversation (its runtime is started first). */
export async function send(deps: SessionDeps, conversationId: string, content: string): Promise<void> {
  const base = `/api/conversations/${encodeURIComponent(conversationId)}`;
  await deps.backend('POST', `${base}/runtime/ensure`, {}).catch((): undefined => undefined);
  const endpoint = `${base}/messages`;
  await deps.backend('POST', endpoint, await deps.prepare('POST', endpoint, { content }));
}

export type WorkerTurn = {
  /** The conversation is still writing. */
  processing: boolean;
  reply: string;
  /** The reply (or the error the turn ended with) only says the brand ran out of usage. */
  quota: boolean;
  /** The turn ended with this error and no answer (its CLI did not start, the login expired …). */
  error?: string;
};

/** The worker's last answer; `null` when the conversation is gone, `undefined` when the backend did not answer. */
export async function readWorker(deps: SessionDeps, conversationId: string): Promise<WorkerTurn | null | undefined> {
  const base = `/api/conversations/${encodeURIComponent(conversationId)}`;
  let conversation: Row;
  try {
    const value = record(await deps.backend('GET', base));
    conversation = record(value.data ?? value);
  } catch (error) {
    return /\(404\)/.test((error as Error).message) ? null : undefined;
  }
  const processing = record(conversation.runtime).is_processing === true;
  let messages: Array<Record<string, unknown>> = [];
  try {
    const value = record(await deps.backend('GET', `${base}/messages?limit=80`));
    const items = record(value.data).items;
    messages = Array.isArray(items) ? items.map(record) : [];
  } catch {
    return undefined;
  }
  // The backend returns the newest page in order (oldest first), as the task follow-up reads it.
  const turn = readTurn(messages);
  const reply = stripTaskMarker(turn.reply);
  if (reply || !turn.notice) return { processing, reply, quota: isQuotaReply(reply) };
  return { processing, reply, quota: isQuotaReply(turn.notice), error: turn.notice };
}

/**
 * Ends the agent of a conversation: its turn, and its process with every sub-agent and background command it started
 * (restarting the runtime ends the whole process tree). Rejects when it may still run.
 */
export async function endAgent(
  deps: { backend: (method: 'GET' | 'POST', relative: string, body?: unknown) => Promise<unknown> },
  conversationId: string
): Promise<void> {
  const base = `/api/conversations/${encodeURIComponent(conversationId)}`;
  let runtime: Row;
  try {
    const value = record(await deps.backend('GET', base));
    runtime = record(record(value.data ?? value).runtime);
  } catch (error) {
    if (/\(404\)/.test((error as Error).message)) return; // The conversation is gone, and its agent with it.
    throw error;
  }
  const turnId = typeof runtime.turn_id === 'string' && runtime.turn_id ? runtime.turn_id : undefined;
  // The agent is not built yet: the backend keeps the cancel and applies it as soon as it is.
  if (runtime.has_task !== true) {
    if (turnId) await deps.backend('POST', `${base}/cancel`, { turn_id: turnId });
    return;
  }
  if (turnId) await deps.backend('POST', `${base}/cancel`, { turn_id: turnId }).catch((): undefined => undefined);
  await deps.backend('POST', `${base}/runtime/restart`, {});
}

export const deleteWorker = (deps: SessionDeps, conversationId: string): Promise<unknown> =>
  deps.backend('DELETE', `/api/conversations/${encodeURIComponent(conversationId)}`);

/**
 * Ends the agents of the other parts of a conversation: when it goes on with another agent (Auto may pick one per
 * message), the earlier agent's sub-agents and background commands keep running out of sight. Returns the ended parts.
 */
export async function endOtherParts(
  deps: Parameters<typeof endAgent>[0],
  rootId: string,
  currentId?: string
): Promise<string[]> {
  const read = async (id: string): Promise<Row> => {
    const value = record(await deps.backend('GET', `/api/conversations/${encodeURIComponent(id)}`));
    return record(value.data ?? value);
  };
  const root = await read(rootId);
  const later = record(root.extra).workbarn_thread_parts;
  const ids = [rootId, ...(Array.isArray(later) ? later.filter((id): id is string => typeof id === 'string') : [])];
  const results = await Promise.allSettled(
    ids
      .filter((id) => id !== currentId)
      .map(async (id) => {
        const runtime = record((id === rootId ? root : await read(id)).runtime);
        if (runtime.has_task !== true && runtime.is_processing !== true) return [];
        await endAgent(deps, id);
        return [id];
      })
  );
  // A part that was deleted has no agent either.
  const failed = results.find((result) => result.status === 'rejected' && !/\(404\)/.test(String(result.reason)));
  if (failed?.status === 'rejected') throw failed.reason;
  return results.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
}

/** The thread root (the conversation the user sees) of a conversation, and whether it is itself a worker. */
export async function conversationRoot(
  deps: Pick<SessionDeps, 'backend'>,
  conversationId: string
): Promise<{ rootId: string; worker: boolean; workspace?: string; extra: Record<string, unknown> }> {
  const value = record(await deps.backend('GET', `/api/conversations/${encodeURIComponent(conversationId)}`));
  const extra = record(record(value.data ?? value).extra);
  const thread = extra.workbarn_thread;
  const workspace = typeof extra.workspace === 'string' && extra.workspace ? extra.workspace : undefined;
  return {
    rootId: typeof thread === 'string' && thread ? thread : conversationId,
    worker: typeof extra.workbarn_auto_worker === 'string' && extra.workbarn_auto_worker.length > 0,
    ...(workspace ? { workspace } : {}),
    extra,
  };
}

/** Workbarn's conversation backend over HTTP (the port the desktop set when the backend started). */
export const httpBackend: BackendCall = async (method, relative, body) => {
  const port = (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort;
  if (!port) throw new Error('The conversation backend is not ready.');
  const response = await fetch(`http://127.0.0.1:${port}${relative}`, {
    method,
    ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`The conversation backend refused ${relative} (${response.status}).`);
  return response.json().catch(() => ({}));
};

/**
 * Listens to the backend's WebSocket for finished turns (reconnecting every 3 s) and calls `onTurnEnd` with their
 * conversation id. Returns the function that stops it.
 */
export function watchTurns(port: () => number | undefined, onTurnEnd: (conversationId: string) => void): () => void {
  let socket: WebSocket | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  const connect = (): void => {
    if (stopped) return;
    const current = port();
    if (!current) {
      timer = setTimeout(connect, 3000);
      timer.unref?.();
      return;
    }
    socket = new WebSocket(`ws://127.0.0.1:${current}/ws`);
    socket.on('message', (data) => {
      try {
        const event = JSON.parse(String(data)) as { name?: string; event?: string; data?: unknown; payload?: unknown };
        const id = record(event.data ?? event.payload).conversation_id;
        if ((event.name ?? event.event) === 'turn.completed' && typeof id === 'string' && id) onTurnEnd(id);
      } catch {
        // Not an event.
      }
    });
    socket.on('error', () => socket?.close());
    socket.on('close', () => {
      if (stopped) return;
      timer = setTimeout(connect, 3000);
      timer.unref?.();
    });
  };
  connect();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    socket?.close();
  };
}

/** The other brand (cross-brand reviews, fallbacks). */
export { otherBrand } from './review';
