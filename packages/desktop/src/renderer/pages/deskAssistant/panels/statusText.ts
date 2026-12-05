import type { DeskTaskItem } from '@/common/platformTypes';
import { whenText } from '../deskFormat';
import type { DeskApp, DeskCronJob, DeskUsageBar } from '../deskModulesApi';
import { taskItemId, type CommandStatus } from '../hooks/useDeskCommands';
import type { OpState } from '../hooks/useDeskOps';

/**
 * The words and tones the rows show, worked out from what the hooks hold. No drawing here, so the rules can be
 * tested without a page.
 */

type Translate = (key: string, options?: Record<string, unknown>) => string;

export type Tone = 'normal' | 'success' | 'error';
export type StatusLine = { text: string; tone: Tone };
/** The small dot before a status text: fine, needs a look, failed, or switched off / unknown. */
export type DotTone = 'ok' | 'warn' | 'danger' | 'idle';

/** An instruction that did not go through; the row offers to try again with the same text. */
export const isFailedCommand = (status: CommandStatus | undefined): boolean =>
  status?.phase === 'failed' || status?.phase === 'busy' || status?.phase === 'noAgent';

/**
 * The line under a row for its last instruction. `task` is given for a conversation: once the instruction is
 * delivered, what the conversation does next (working, waiting again, finished) is the status.
 */
export function commandStatusLine(
  status: CommandStatus | undefined,
  t: Translate,
  task?: DeskTaskItem
): StatusLine | undefined {
  if (!status) return undefined;
  switch (status.phase) {
    case 'sending':
      return { text: t('desk.status.sending'), tone: 'normal' };
    case 'sent':
      if (task?.state === 'running') return { text: t('desk.status.working'), tone: 'normal' };
      // The state the conversation had before the instruction says nothing about the instruction.
      if (task && task.since > status.at)
        return task.state === 'done'
          ? { text: t('desk.status.done'), tone: 'success' }
          : { text: t('desk.status.waiting'), tone: 'normal' };
      return { text: t('desk.status.sent'), tone: 'success' };
    case 'busy':
      return { text: t('desk.status.busy'), tone: 'error' };
    case 'noAgent':
      return { text: t('desk.status.noAgent'), tone: 'error' };
    case 'failed':
      return { text: t('desk.status.failed', { reason: status.reason }), tone: 'error' };
    case 'working':
      return { text: t('desk.status.working'), tone: 'normal' };
    case 'drafted':
      return { text: t('desk.status.drafted', { text: status.detail }), tone: 'success' };
    case 'answered':
      return { text: t('desk.status.answered', { text: status.detail }), tone: 'success' };
    case 'confirming':
      return { text: t('desk.status.confirming'), tone: 'normal' };
    case 'mailSent':
      return { text: t('desk.status.mailSent'), tone: 'success' };
    case 'notSent':
      return { text: t('desk.status.notSent', { reason: status.reason }), tone: 'error' };
    default:
      return undefined;
  }
}

/** The line for an operation (start, stop, run, mark read): under way, done (`doneKey`), or why it failed. */
export function opStatusLine(op: OpState | undefined, t: Translate, doneKey = 'desk.op.done'): StatusLine | undefined {
  if (!op) return undefined;
  if (op.phase === 'running') return { text: t('desk.op.running'), tone: 'normal' };
  if (op.phase === 'failed') return { text: t('desk.op.failed', { reason: op.reason }), tone: 'error' };
  return { text: t(doneKey), tone: 'success' };
}

/**
 * The conversations of the panels. `working` are running ones the user just gave an instruction to, or talks to in
 * the conversation window: they stay in sight on the conversations panel while the agent works.
 */
export function panelTasks(
  tasks: DeskTaskItem[],
  statuses: Record<string, CommandStatus>,
  openConversationId?: string
): { working: DeskTaskItem[]; waiting: DeskTaskItem[]; done: DeskTaskItem[]; running: DeskTaskItem[] } {
  const running = tasks.filter((task) => task.state === 'running');
  return {
    working: running.filter(
      (task) =>
        statuses[taskItemId(task.conversationId)] !== undefined ||
        // The conversation open in the conversation window keeps its row while the agent answers there.
        task.conversationId === openConversationId
    ),
    waiting: tasks.filter((task) => task.state === 'waiting_user'),
    done: tasks.filter((task) => task.state === 'done'),
    running,
  };
}

/** The second line of a scheduled task: when it runs next and how the last run went. */
export function cronLine(job: DeskCronJob, now: number, t: Translate): { dot: DotTone; text: string } {
  const last = !job.lastRunAt
    ? t('desk.cron.never')
    : job.lastStatus === 'error'
      ? job.lastError
        ? t('desk.cron.lastErrorReason', { reason: job.lastError })
        : t('desk.cron.lastError')
      : job.lastStatus === 'skipped'
        ? t('desk.cron.lastSkipped')
        : job.lastStatus === 'missed'
          ? t('desk.cron.lastMissed')
          : t('desk.cron.lastOk');
  const first = !job.enabled
    ? t('desk.cron.off')
    : job.nextRunAt
      ? t('desk.cron.next', { time: whenText(job.nextRunAt, now, t) })
      : '';
  const failed = job.lastStatus === 'error';
  return {
    dot: !job.enabled ? 'idle' : failed ? 'warn' : 'ok',
    text: [first, last].filter(Boolean).join(' · '),
  };
}

/** What an application row says and which button it offers. */
export function appLine(
  app: DeskApp,
  start: OpState | undefined,
  t: Translate
): { dot: DotTone; text: string; tone: Tone; action: 'open' | 'start' | 'starting' } {
  if (start?.phase === 'running')
    return { dot: 'warn', text: t('desk.apps.starting'), tone: 'normal', action: 'starting' };
  if (app.online === true) return { dot: 'ok', text: t('desk.apps.online'), tone: 'normal', action: 'open' };
  if (app.online === null) return { dot: 'idle', text: t('desk.apps.checking'), tone: 'normal', action: 'open' };
  // Stopped: Workbarn can start it when a start program is registered; otherwise the application page helps.
  const action = app.canStart ? 'start' : 'open';
  if (start?.phase === 'failed')
    return { dot: 'danger', text: t('desk.apps.startFailed', { reason: start.reason }), tone: 'error', action };
  return {
    dot: 'idle',
    text: app.canStart ? t('desk.apps.offline') : `${t('desk.apps.offline')} · ${t('desk.apps.noLauncher')}`,
    tone: 'normal',
    action,
  };
}

/** The name of a usage limit: the known windows are translated, anything else is the CLI's own text. */
export function usageBarLabel(bar: DeskUsageBar, t: Translate): string {
  if (bar.kind === 'session') return t('settings.usage.session');
  if (bar.kind === 'week') return t('settings.usage.week');
  if (bar.kind === 'weekModel') return t('settings.usage.weekModel', { model: bar.model ?? '' });
  return bar.label || t('settings.usage.hours', { hours: Math.round((bar.minutes ?? 0) / 60) });
}

/** The line under a usage bar: which limit it is and when it resets. */
export function usageBarLine(bar: DeskUsageBar, now: number, t: Translate): string {
  const reset = bar.resetsAt ? whenText(Date.parse(bar.resetsAt), now, t) : (bar.resetsText ?? '');
  return [usageBarLabel(bar, t), reset ? t('settings.usage.resets', { time: reset }) : ''].filter(Boolean).join(' · ');
}
