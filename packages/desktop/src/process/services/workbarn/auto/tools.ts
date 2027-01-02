import { AUTO_BRANDS } from '@/common/platformTypes';
import { AUTO_NEVER_EFFORTS, scenarioText } from '../updates/routing/autoProfiles';
/**
 * The Auto dispatcher's MCP tools (design §4.2), served by Workbarn's memory MCP server (memory/worker.ts) to
 * conversations whose server knows its caller (`--caller`). Each tool is a thin client of the app's local API
 * (`/auto/*`, see api.ts). No Electron imports: this file is bundled into the memory worker (Node).
 */

/** Task states after which auto_wait stops waiting for a task. */
export const AUTO_FINAL_STATES: ReadonlySet<string> = new Set([
  'done',
  'failed',
  'cancelled',
  'waiting_user',
  'merged',
  'declined',
]);

/**
 * Longest auto_wait call: Codex gives an MCP tool call about 60 s, Claude Code waits longer (10 minutes here). The
 * limit of Gemini's CLI is not known, so it gets the short one.
 */
export const autoWaitMax = (engine: string): number => (engine === 'codex' || engine === 'antigravity' ? 50 : 600);

const BRANDS = [...AUTO_BRANDS];

/** Whether auto_wait is done: any / all of the watched tasks finished (nothing to watch counts as done). */
export function waitMet(tasks: Array<Record<string, unknown>>, ids: string[], mode: 'any' | 'all'): boolean {
  const watched = tasks.filter((task) => ids.includes(String(task.id)));
  const finished = watched.filter((task) => AUTO_FINAL_STATES.has(String(task.state)));
  return mode === 'any' ? finished.length > 0 || !watched.length : finished.length === watched.length;
}

/** The tool list; `waitMax` is the engine's auto_wait limit in seconds (see `autoWaitMax`). */
export function autoTools(
  waitMax: number
): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
  return [
    {
      name: 'auto_dispatch',
      description:
        'Auto dispatcher: hand one part of a big task to a background worker (a hidden Claude Code, Codex or Gemini conversation with memory and browser tools, or a Grok run without them). ' +
        'Split only work that is really independent (different files or questions); a task one agent can finish alone is not split. ' +
        'You only split, dispatch, check and summarize: do not change files yourself. ' +
        'Workbarn runs at most 4 workers at once, starts none below the free-memory floor (except the first), and skips a brand whose usage is >= 90 % (then uses fallbackBrand or waits). ' +
        'kind "code": the worker gets its own git worktree of this project (branch auto/<taskId>) and its changes are merged later with auto_merge; kind "other": research, documents, analysis; it writes files into its own output folder. ' +
        'dependsOn: task ids that must finish first; a task depending on exactly one task of the same brand and model continues in that worker conversation (and worktree). ' +
        'Cross-brand review is automatic: auto_merge itself dispatches a review of a risky change to the OTHER brand (you do not dispatch or do reviews yourself). ' +
        'Brand "antigravity" is Google Gemini: use it as the third worker for independent research parts, very long material and video or audio, only with kind "other"; its strength is part of the model id, so it takes no effort; when it is signed out the part goes to fallbackBrand (default claude). ' +
        'Brand "cursor" is Grok: give it the tiny, unimportant, scattered chores, also outside a big job, to spare your own usage: put many small independent items into ONE task, it splits them over up to 8 subagents of its own. Only kind "other", no effort. Write its prompt as a complete list of points with an example of the wanted output, and always check its result (it may skip points or say done too early). It knows nothing of the project or the memory, and it usually sees only what you write into the prompt (the answer tells you): never put customer, financial, mail, health, login or other private data into it. Never important, risky or final work. ' +
        'A brand with several logins (two Claude Code accounts) moves to its next login by itself when one is used up. ' +
        'Pick brand, model and effort for each part from this table (the user decided it):\n' +
        scenarioText() +
        `\nNever above high effort (${AUTO_NEVER_EFFORTS.join(', ')} are turned into high). ` +
        'Returns {taskId}; then auto_wait / auto_status, auto_result, auto_merge.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short task name shown on the progress card.' },
          brand: { type: 'string', enum: BRANDS },
          model: {
            type: 'string',
            description:
              'Model id of that brand, e.g. "claude-opus-5-5", "gpt-6.3-astra", "gemini-4-neon-medium" or "grok-4.7-low-fast". Codex: no gpt-6.2 model except gpt-6.2-astra; use gpt-6.3-astra at high effort unless the user asked for another; models older than 6.1 are replaced by it.',
          },
          effort: { type: 'string', description: 'Reasoning effort, e.g. low, medium, high.' },
          prompt: {
            type: 'string',
            description:
              'Everything the worker needs: goal, files or folders, constraints, how to verify, what to report. It sees nothing of this conversation.',
          },
          kind: { type: 'string', enum: ['code', 'other'] },
          dependsOn: { type: 'array', items: { type: 'string' } },
          fallbackBrand: { type: 'string', enum: BRANDS, description: 'Used when the brand is over its quota.' },
        },
        required: ['title', 'brand', 'model', 'prompt', 'kind'],
      },
    },
    {
      name: 'auto_status',
      description:
        'Auto dispatcher: the state of the tasks you dispatched (queued with waitingFor dependency / memory / quota / capacity, running, done, failed, cancelled, waiting_user = waits for the user’s click on the progress card, merged, declined = the user chose not to merge) and their elapsed seconds. Review tasks Workbarn dispatched show reviewOf.',
      inputSchema: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'string' }, description: 'Only these tasks; all when omitted.' },
        },
      },
    },
    {
      name: 'auto_wait',
      description: `Auto dispatcher: wait until any or all of the given tasks (default: every unfinished task) are finished, at most ${waitMax} s per call. Returns the status and timedOut; call it again to keep waiting.`,
      inputSchema: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'string' } },
          mode: { type: 'string', enum: ['any', 'all'], description: 'Default all.' },
          waitSeconds: { type: 'number', description: `1-${waitMax}; default ${waitMax}.` },
        },
      },
    },
    {
      name: 'auto_result',
      description:
        'Auto dispatcher: a task’s final answer, plus for code tasks its worktree, branch and diff summary (check it before auto_merge), for other tasks its output folder.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
    {
      name: 'auto_merge',
      description:
        'Auto dispatcher: merge a finished code task’s worktree into the project. Workbarn commits what is left, runs the project’s tests in the worktree (package.json test script, cargo, go or pytest; without tests a check: typecheck / lint / build script, tsc --noEmit or python compileall; tests.kind says which) and merges only when they pass, then removes the worktree and branch. ' +
        'Risky changes (security, permissions, concurrency, business data, ERP, migrations, deleted folders, more than 300 changed lines, or nothing to test with) are first reviewed by the OTHER brand: Workbarn dispatches that review itself. ' +
        'Answers: merged, nothing_to_merge, tests_failed (with output), conflict (merge undone), ' +
        'review_running (reviewTaskId: auto_wait on it, then call auto_merge again), ' +
        'review_changes (the review asked for changes, findings included: dispatch a fix task with dependsOn this task, same brand and model so it continues in the same worktree, then call auto_merge again for a fresh review; or tell the user they may still allow it), ' +
        'needs_user (business data, ERP, database migrations or deleted folders: never merged automatically). ' +
        'For needs_user and review_changes the task waits as waiting_user: only the user decides, by clicking "Allow merge" or "Don’t merge" on that task in the progress card above the chat. Tell them so in your summary; do not ask for confirmation in the chat, and an answer in the chat does not allow anything. ' +
        'Any new commit on the branch voids an earlier review or approval.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    },
    {
      name: 'auto_cancel',
      description: 'Auto dispatcher: stop a queued or running task (tasks that depend on it then fail).',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
  ];
}
