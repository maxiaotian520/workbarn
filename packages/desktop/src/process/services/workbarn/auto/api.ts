import type { JsonValue } from '@/common/fleet/types';
import { AUTO_BRANDS } from '@/common/platformTypes';
import type { AiApiResponse } from '../fleet/aiApi';
import type { AutoWorkers } from './AutoWorkers';
import { FINAL_STATES, taskView, type AutoBrand, type AutoTask } from './types';

/**
 * The `/auto/*` endpoints of Workbarn's local AI API (fleet/aiApi.ts `registerAiRoutes`), called by the memory
 * MCP's dispatcher tools (memory/worker.ts `auto_*`). Every body carries `caller` (the memory server's `--caller`
 * key) and `scope`; a dispatcher only sees the tasks of its own conversation (its thread root).
 */

export type AutoApiDeps = {
  workers: AutoWorkers;
  /** Whether Grok may read the dispatcher's project (Cursor's Privacy Mode is on). */
  grokReadsProject?: () => boolean;
  /** The conversation a caller key means (`new:<uuid>` keys once linked); undefined when unknown. */
  resolveCaller: (key: string) => string | undefined;
  /** A conversation's thread root, whether it is a worker itself, and its project folder. */
  conversation: (conversationId: string) => Promise<{ rootId: string; worker: boolean; workspace?: string }>;
  /** The diff summary of a code task (auto_result). */
  diff: (task: AutoTask) => Promise<string>;
};

type Input = Record<string, JsonValue>;
const ok = (body: Record<string, unknown>): AiApiResponse => ({ status: 200, body });
const fail = (status: number, error: string): AiApiResponse => ({ status, body: { error } });
const text = (value: JsonValue | undefined): string => (typeof value === 'string' ? value : '');
const brand = (value: JsonValue | undefined): AutoBrand | undefined => AUTO_BRANDS.find((item) => item === value);

const elapsedSeconds = (task: AutoTask, now: number): number | null =>
  task.startedAt ? Math.round(((task.endedAt ?? now) - task.startedAt) / 1000) : null;

/** One task as the dispatcher reads it in auto_status. */
function statusRow(task: AutoTask, now: number): Record<string, unknown> {
  return {
    id: task.id,
    title: task.title,
    brand: task.brand,
    model: task.switchedFrom ? `(default ${task.brand} model; ${task.switchedFrom} was over quota)` : task.model,
    kind: task.kind,
    state: task.state,
    ...(task.waitReason && task.state === 'queued' ? { waitingFor: task.waitReason } : {}),
    elapsedSeconds: elapsedSeconds(task, now),
    ...(task.dependsOn.length ? { dependsOn: task.dependsOn } : {}),
    ...(task.error ? { error: task.error.slice(0, 500) } : {}),
    ...(task.merge ? { merge: task.merge.status } : {}),
    ...(task.reviewOf ? { reviewOf: task.reviewOf } : {}),
    ...(task.review ? { reviewTaskId: task.review.taskId } : {}),
    ...(task.pending && task.state === 'waiting_user'
      ? { waitingForUser: { reason: task.pending.kind, reasons: task.pending.reasons } }
      : {}),
  };
}

export async function handleAutoRequest(deps: AutoApiDeps, pathname: string, input: Input): Promise<AiApiResponse> {
  const key = text(input.caller);
  if (!key) return fail(400, 'This conversation has no caller identity yet: restart Workbarn once.');
  const conversationId = deps.resolveCaller(key);
  if (!conversationId)
    return fail(409, 'Workbarn does not know this conversation yet; send the next message and try again.');
  const origin = await deps.conversation(conversationId).catch((error: unknown) => {
    throw new Error(`Cannot read this conversation: ${(error as Error).message}`);
  });
  const { workers } = deps;
  const own = (id: string): AutoTask | undefined => {
    const task = workers.get(id);
    return task && task.rootId === origin.rootId ? task : undefined;
  };
  const now = Date.now();
  switch (pathname) {
    case '/auto/dispatch': {
      if (origin.worker) return fail(403, 'Workers cannot dispatch tasks; use your own subagents (at most 3) instead.');
      const chosen = brand(input.brand);
      if (!chosen) return fail(400, `brand must be one of: ${AUTO_BRANDS.join(', ')}.`);
      const kind = input.kind === 'code' ? 'code' : input.kind === 'other' ? 'other' : null;
      if (!kind) return fail(400, 'kind must be "code" or "other".');
      const dependsOn = Array.isArray(input.dependsOn) ? input.dependsOn.map((id) => String(id)) : [];
      try {
        const task = workers.dispatch(
          {
            rootId: origin.rootId,
            scope: text(input.scope),
            ...(origin.workspace ? { project: origin.workspace } : {}),
          },
          {
            title: text(input.title),
            brand: chosen,
            model: text(input.model),
            effort: text(input.effort) || undefined,
            prompt: text(input.prompt),
            kind,
            dependsOn,
            fallbackBrand: brand(input.fallbackBrand),
          }
        );
        const blind = task.brand === 'cursor' && deps.grokReadsProject?.() !== true;
        return ok({
          taskId: task.id,
          state: task.state,
          next: 'Use auto_wait / auto_status, then auto_result.',
          ...(blind
            ? {
                note: "Grok sees only your prompt and the public web, no project files: Cursor's Privacy Mode is off. If this chore needs project files, cancel it and give it to claude (sonnet, low) instead.",
              }
            : {}),
        });
      } catch (error) {
        return fail(400, (error as Error).message);
      }
    }
    case '/auto/status': {
      const ids = Array.isArray(input.ids) ? input.ids.map(String) : [];
      const tasks = workers.list(origin.rootId).filter((task) => !ids.length || ids.includes(task.id));
      return ok({
        tasks: tasks.map((task) => statusRow(task, now)),
        running: tasks.filter((task) => task.state === 'running').length,
        queued: tasks.filter((task) => task.state === 'queued').length,
        finished: tasks.filter((task) => FINAL_STATES.has(task.state)).length,
      });
    }
    case '/auto/result': {
      const task = own(text(input.id));
      if (!task) return fail(404, `Unknown task ${text(input.id) || '(missing id)'}.`);
      const diff = task.worktree ? await deps.diff(task).catch((error: unknown) => String(error)) : '';
      return ok({
        ...statusRow(task, now),
        result: task.result ?? null,
        ...(task.worktree
          ? { worktree: task.worktree.path, branch: task.worktree.branch, base: task.worktree.base, diff }
          : {}),
        ...(task.outputDir ? { outputDir: task.outputDir } : {}),
        ...(task.merge ? { mergeResult: task.merge } : {}),
      });
    }
    case '/auto/merge': {
      const task = own(text(input.id));
      if (!task) return fail(404, `Unknown task ${text(input.id) || '(missing id)'}.`);
      // `reviewed` / `userConfirmed` from older tool schemas are ignored: reviews are dispatched by Workbarn and
      // only the user's click on the progress card allows a change that needs them.
      const result = await workers.merge(task.id);
      return ok({ taskId: task.id, ...result });
    }
    case '/auto/cancel': {
      const task = own(text(input.id));
      if (!task) return fail(404, `Unknown task ${text(input.id) || '(missing id)'}.`);
      const cancelled = await workers.cancel(task.id);
      return ok({ task: taskView(cancelled) });
    }
    default:
      return fail(404, `Unknown endpoint ${pathname}.`);
  }
}
