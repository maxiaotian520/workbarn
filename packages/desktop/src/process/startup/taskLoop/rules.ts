import { WORKBARN_CONTEXT_END, WORKBARN_CONTEXT_START, type TaskMarker } from '@/common/platformTypes';

/**
 * 任务管家 (task follow-up): every Workbarn conversation is followed until its task is closed.
 *
 * A reply ends with a hidden status line (see `parseTaskMarker`). When a reply ends without saying the task is done
 * or waiting, Workbarn sends "continue" automatically, up to MAX_AUTO_CONTINUES times in a row without progress;
 * after that it asks for a final summary and closes the task. Tasks still open when Workbarn stops (crash, out of
 * memory, an install) are resumed on the next start. The rules here are pure; `TaskLoopService` applies them.
 */

export type TaskState =
  | 'running'
  | 'waiting_user'
  | 'waiting_restart'
  | 'waiting_later'
  | 'done'
  | 'closed'
  | 'stopped';

export type TaskEntry = {
  conversationId: string;
  state: TaskState;
  /** When the current request (the user's last message) started. */
  startedAt: number;
  updatedAt: number;
  /** A reply is being written now. */
  turnOpen: boolean;
  /** Automatic "continue" messages sent in a row without progress. */
  autoContinues: number;
  /** Completed plan steps when the last reply ended (progress resets `autoContinues`). */
  progress: number;
  /** waiting_later: when to continue. */
  resumeAt?: number;
  /** An automatic message is on its way; its echo must not count as a user message. */
  sentAt?: number;
  /** The final-summary request was sent; the next reply closes the task. */
  closing?: boolean;
};

export type TaskLedger = Record<string, TaskEntry>;

export const MAX_AUTO_CONTINUES = 10;
/** A user message arriving this soon after an automatic message is that message's echo. */
export const ECHO_WINDOW_MS = 60_000;
/** Open tasks older than this are not resumed after a restart. */
export const RESUME_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Finished entries kept for the status chip; older ones are dropped. */
const KEEP_FINISHED = 300;

const RULES =
  '规则：任务没做完就接着做；全部做完，回答最后一行写 <!--task:done-->；需要用户决定或提供信息，把问题写清楚，最后一行写 <!--task:waiting_user-->；' +
  'Workbarn 新版已备好、要等用户自己重启才生效，写 <!--task:waiting_restart-->；在等编译或别的会话，预计 N 分钟，写 <!--task:waiting:N-->。';

/** The chat shows only the first sentence; the rules travel as Workbarn's hidden block (see stripWorkbarnContext). */
const withHidden = (visible: string, hidden: string): string =>
  `${visible}\n\n${WORKBARN_CONTEXT_START}\n${hidden}\n${WORKBARN_CONTEXT_END}`;

export const continueMessage = (count: number): string =>
  withHidden(
    `[Workbarn 任务跟进 ${count}/${MAX_AUTO_CONTINUES}] 上一轮结束了，任务还没有标明完成，请接着做。`,
    `上一轮回答结束时没有写任务状态。请检查任务是否已经全部做完；没做完就从中断处继续做下一步。${RULES}`
  );

export const CLOSE_MESSAGE = withHidden(
  `[Workbarn 任务跟进] 已经自动继续 ${MAX_AUTO_CONTINUES} 次，任务仍没有完成，请写最后总结并收尾。`,
  '请停止继续干活，写最后总结：完成了什么、没完成什么和原因、用户接下来需要做什么。最后一行写 <!--task:done-->。'
);

export const RESUME_MESSAGE = withHidden(
  '[Workbarn 自动续跑] Workbarn 重新启动了，这个任务还没有结束，请接着做。',
  'Workbarn 刚才关闭过（可能是安装新版本、内存不够或被关闭）。请先检查已经完成的部分，以及编译、安装、子 agent 等后台工作是否被中断，然后从中断处继续把任务做完。' +
    RULES
);

export type TurnEnd = {
  marker: TaskMarker | null;
  progress: number;
  now: number;
  /** The reply was only the CLI saying this account ran out of usage: continuing would just fail again. */
  quota?: boolean;
  /** The reply (or the turn's error) was the CLI saying it is signed out: continuing would fail the same way. */
  login?: boolean;
};
export type Notice = 'done' | 'waiting_user' | 'closed';
export type Decision = {
  entry: TaskEntry;
  /** Message Workbarn sends into the conversation now (or at `entry.resumeAt`). */
  send?: string;
  notify?: Notice;
};

/** A new request from the user (not one of Workbarn's own follow-up messages). */
export function userRequest(previous: TaskEntry | undefined, conversationId: string, now: number): TaskEntry {
  return {
    conversationId,
    state: 'running',
    startedAt: now,
    updatedAt: now,
    turnOpen: true,
    autoContinues: 0,
    progress: previous?.progress ?? 0,
  };
}

/** Whether a user message right now is the echo of Workbarn's own follow-up message. */
export const isOwnEcho = (entry: TaskEntry | undefined, now: number): boolean =>
  Boolean(entry?.sentAt && now - entry.sentAt < ECHO_WINDOW_MS);

/** What to do when a reply ends. */
export function decideTurnEnd(entry: TaskEntry, end: TurnEnd): Decision {
  const base: TaskEntry = { ...entry, turnOpen: false, updatedAt: end.now, sentAt: undefined };
  if (entry.state === 'stopped') return { entry: base };
  const marker = end.marker;
  if (marker?.state === 'done') return { entry: { ...base, state: 'done', closing: false }, notify: 'done' };
  // Out of usage or signed out: wait for the user (sign in again, another agent or account, or later) instead of
  // sending "continue" into the same error (weekly maintenance 2026-12-14).
  if (end.quota || end.login)
    return { entry: { ...base, state: 'waiting_user', closing: false }, notify: 'waiting_user' };
  if (entry.closing) return { entry: { ...base, state: 'closed', closing: false }, notify: 'closed' };
  if (marker?.state === 'waiting_user') return { entry: { ...base, state: 'waiting_user' }, notify: 'waiting_user' };
  if (marker?.state === 'waiting_restart') return { entry: { ...base, state: 'waiting_restart' } };
  if (marker?.state === 'waiting_later')
    return {
      entry: { ...base, state: 'waiting_later', resumeAt: end.now + marker.minutes * 60_000 },
      send: continueMessage(Math.min(entry.autoContinues + 1, MAX_AUTO_CONTINUES)),
    };
  const progressed = end.progress > entry.progress;
  const count = (progressed ? 0 : entry.autoContinues) + 1;
  const next: TaskEntry = { ...base, state: 'running', progress: Math.max(entry.progress, end.progress) };
  if (count > MAX_AUTO_CONTINUES) return { entry: { ...next, closing: true }, send: CLOSE_MESSAGE };
  return { entry: { ...next, autoContinues: count }, send: continueMessage(count) };
}

/** After a restart: which open tasks to resume now, which to resume later, and which to forget. */
export function selectOpenTasks(
  ledger: TaskLedger,
  now: number
): { resume: TaskEntry[]; later: TaskEntry[]; keep: TaskLedger } {
  const resume: TaskEntry[] = [];
  const later: TaskEntry[] = [];
  const keep: TaskLedger = {};
  const finished: TaskEntry[] = [];
  for (const entry of Object.values(ledger)) {
    const open = entry.state === 'running' || entry.state === 'waiting_restart' || entry.state === 'waiting_later';
    if (!open) {
      finished.push(entry);
      continue;
    }
    if (now - entry.updatedAt > RESUME_MAX_AGE_MS) continue;
    keep[entry.conversationId] = { ...entry, turnOpen: false, sentAt: undefined };
    if (entry.state === 'waiting_later' && (entry.resumeAt ?? 0) > now) later.push(keep[entry.conversationId]);
    else resume.push(keep[entry.conversationId]);
  }
  for (const entry of finished.toSorted((a, b) => b.updatedAt - a.updatedAt).slice(0, KEEP_FINISHED))
    keep[entry.conversationId] = { ...entry, turnOpen: false, sentAt: undefined };
  return { resume, later, keep };
}

type ConversationInfo = {
  source?: string | null;
  extra?: Record<string, unknown> | null;
  runtime?: { is_processing?: boolean; state?: string } | null;
};

/** Team members are driven by their lead; following them directly would bypass the team. */
export function isTeamConversation(conversation: ConversationInfo): boolean {
  const extra = conversation.extra ?? {};
  return (
    /team/i.test(conversation.source ?? '') ||
    ['team_id', 'teamId', 'team_slot', 'teamSlot', 'workbarn_team_id'].some(
      (key) => extra[key] !== undefined && extra[key] !== null
    )
  );
}

/** An Auto agent worker (background conversation driven by its dispatcher, see `services/workbarn/auto`). */
export const isAutoWorker = (conversation: ConversationInfo): boolean => {
  const root = (conversation.extra ?? {}).workbarn_auto_worker;
  return typeof root === 'string' && root.length > 0;
};

/**
 * Conversations the follow-up leaves alone: team members, Auto workers (their dispatcher reads and continues them)
 * and old health-check rows.
 */
export const isFollowed = (conversation: ConversationInfo): boolean =>
  !isTeamConversation(conversation) &&
  !isAutoWorker(conversation) &&
  (conversation.extra ?? {}).is_health_check !== true;

type StoredMessage = { type?: string; position?: string; content?: unknown };

const PLAN_TOOL = /(^|[_.:/])plan_update$/;
const completedSteps = (rows: unknown): number | null =>
  Array.isArray(rows)
    ? rows.filter((row) => /^(completed|complete|done)$/i.test(String((row as { status?: unknown })?.status ?? '')))
        .length
    : null;
const argsOf = (value: unknown): Record<string, unknown> => {
  if (typeof value === 'string')
    try {
      return JSON.parse(value) as Record<string, unknown>;
    } catch {
      return {};
    }
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
};

/**
 * Reads a conversation's newest messages (oldest first): the last reply's text after the user's last message,
 * and the number of completed steps in the newest checklist (`plan_update` or a Codex plan).
 */
export function readTurn(messages: StoredMessage[]): { reply: string; progress: number; notice: string } {
  let reply = '';
  let notice = '';
  let progress: number | null = null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const content = (message.content ?? {}) as Record<string, unknown>;
    if (message.type === 'text' && message.position === 'right' && !reply) break;
    if (!reply && !notice) notice = errorNotice(message);
    if (message.type === 'text' && message.position !== 'right' && !reply) reply = String(content.content ?? '');
    if (progress === null && message.type === 'plan') progress = completedSteps(content.entries);
    if (progress === null && message.type === 'tool_call' && PLAN_TOOL.test(String(content.name ?? '')))
      progress = completedSteps(argsOf(content.args).items);
  }
  if (progress === null)
    for (let index = messages.length - 1; index >= 0 && progress === null; index -= 1) {
      const message = messages[index];
      const content = (message.content ?? {}) as Record<string, unknown>;
      if (message.type === 'plan') progress = completedSteps(content.entries);
      else if (message.type === 'tool_call' && PLAN_TOOL.test(String(content.name ?? '')))
        progress = completedSteps(argsOf(content.args).items);
    }
  return { reply, progress: progress ?? 0, notice };
}

/** The words of an error the turn ended with: an error tip or an `error` message ('' for anything else). */
function errorNotice(message: StoredMessage): string {
  const content = (message.content ?? {}) as Record<string, unknown>;
  if (message.type === 'tips' && content.type !== 'error') return '';
  if (message.type !== 'tips' && message.type !== 'error') return '';
  const nested = (content.error && typeof content.error === 'object' ? content.error : {}) as Record<string, unknown>;
  const text = [content.content, content.message, content.detail, nested.message].find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0
  );
  return text?.trim() ?? '';
}
