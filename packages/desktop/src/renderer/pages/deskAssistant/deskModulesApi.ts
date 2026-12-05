import { acpConversation, conversation, cron, type ICronJob } from '@/common/adapter/ipcBridge';
import type {
  CliEngine,
  CliUsage,
  CliUsageState,
  CliUsageWindow,
  InboxBackfillState,
  InboxState,
  InstalledApp,
  PlatformAction,
  UsageEngine,
} from '@/common/platformTypes';
import { cliAccounts } from '@/renderer/components/workspace/cliAccounts/cliAccounts';

/**
 * What the desk assistant's modules read and do, on top of the interfaces the main window's own pages use: scheduled
 * tasks (the cron API of the backend), the application library, CLI usage, stopping a reply, and the Messages list.
 * Nothing here keeps state; the hooks in `hooks/` do.
 */

const request = async <T>(action: PlatformAction, payload: Record<string, unknown> = {}): Promise<T> => {
  if (!window.workbarnAPI) throw new Error('Workbarn desktop API unavailable.');
  return (await window.workbarnAPI.request(action, payload)) as T;
};

// ---------------------------------------------------------------------------
// Scheduled tasks
// ---------------------------------------------------------------------------

/** A scheduled task as the desk assistant lists it. */
export type DeskCronJob = {
  id: string;
  name: string;
  enabled: boolean;
  /** The schedule in words, as the task itself describes it. */
  schedule: string;
  nextRunAt?: number;
  lastRunAt?: number;
  lastStatus?: 'ok' | 'error' | 'skipped' | 'missed';
  lastError?: string;
  /** The conversation the task belongs to (it runs there, or was created from it). */
  conversationId: string;
  conversationTitle: string;
};

export function toDeskCronJob(job: ICronJob): DeskCronJob {
  return {
    id: job.id,
    name: job.name,
    enabled: job.enabled,
    schedule: job.schedule?.description ?? '',
    nextRunAt: job.state?.next_run_at_ms,
    lastRunAt: job.state?.last_run_at_ms,
    lastStatus: job.state?.last_status,
    lastError: job.state?.last_error,
    conversationId: job.metadata?.conversation_id ?? '',
    conversationTitle: job.metadata?.conversation_title ?? '',
  };
}

/** Enabled tasks first, the one that runs next on top; switched-off tasks after them by name. */
export function sortCronJobs(jobs: DeskCronJob[]): DeskCronJob[] {
  return jobs.toSorted(
    (a, b) =>
      Number(b.enabled) - Number(a.enabled) ||
      (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity) ||
      a.name.localeCompare(b.name)
  );
}

export const listCronJobs = async (): Promise<DeskCronJob[]> =>
  sortCronJobs((await cron.listJobs.invoke()).map(toDeskCronJob));

/** Switches a task on or off (the same request as the switch on the scheduled tasks page). */
export const setCronJobEnabled = async (jobId: string, enabled: boolean): Promise<DeskCronJob> =>
  toDeskCronJob(await cron.updateJob.invoke({ job_id: jobId, updates: { enabled } }));

/** Runs a task once now, whatever its schedule says. */
export const runCronJobNow = async (jobId: string): Promise<void> => {
  await cron.runNow.invoke({ job_id: jobId });
};

// ---------------------------------------------------------------------------
// Applications
// ---------------------------------------------------------------------------

/** An application of the application library as the desk assistant lists it. */
export type DeskApp = {
  id: string;
  name: string;
  /** Workbarn can start its service (a start program is registered). */
  canStart: boolean;
  /** Its service answers; `null` while that is not known yet. */
  online: boolean | null;
};

export const toDeskApp = (app: InstalledApp, online: boolean | null = null): DeskApp => ({
  id: app.id,
  name: app.name,
  canStart: Boolean(app.launch),
  online,
});

export const listApps = (): Promise<InstalledApp[]> => request<InstalledApp[]>('appsList');

/** Whether the app's service answers. A check that fails counts as "does not answer". */
export const isAppOnline = async (appId: string): Promise<boolean> => {
  try {
    return (await request<{ online: boolean }>('appHealth', { id: appId })).online === true;
  } catch {
    return false;
  }
};

/**
 * Makes sure the app's service answers: a running one is reused, otherwise its start program is run and waited for
 * (a cold start can take a while). The same request as "start the service and connect" on the application page.
 */
export const startApp = async (appId: string): Promise<void> => {
  await request('appStart', { id: appId });
};

// ---------------------------------------------------------------------------
// CLI usage
// ---------------------------------------------------------------------------

/** One usage limit as a progress bar. */
export type DeskUsageBar = {
  kind: CliUsageWindow['kind'];
  /** The CLI's own text for windows Workbarn has no name for. */
  label: string;
  model?: string;
  minutes?: number;
  /** 0–100. */
  usedPercent: number;
  /** ISO time of the reset when the CLI reports one. */
  resetsAt: string | null;
  /** The CLI's own reset text otherwise. */
  resetsText?: string;
};

/** One login of a CLI with its limits. */
export type DeskUsageAccount = {
  /** The engine for the CLI's own login, the agent id for an extra account. */
  id: string;
  engine: UsageEngine;
  /** Name of an extra account; empty for the CLI's own login. */
  name: string;
  loggedIn: boolean;
  email: string | null;
  plan: string | null;
  bars: DeskUsageBar[];
  error: string | null;
  /** ISO time these numbers were read from the CLI. */
  checkedAt?: string;
};

export function toUsageAccount(id: string, name: string, usage: CliUsage): DeskUsageAccount {
  return {
    id,
    engine: usage.engine,
    name,
    loggedIn: usage.loggedIn,
    email: usage.email,
    plan: usage.plan,
    bars: usage.windows.map((window) => ({
      kind: window.kind,
      label: window.label,
      model: window.model,
      minutes: window.minutes,
      usedPercent: Math.min(100, Math.max(0, Math.round(Number(window.usedPercent) || 0))),
      resetsAt: window.resetsAt,
      resetsText: window.resetsText,
    })),
    error: usage.error,
    checkedAt: usage.checkedAt,
  };
}

const USAGE_ENGINES: readonly UsageEngine[] = ['claude', 'codex', 'gemini'];

/**
 * Usage of every login: the CLIs' own logins (`usageStatus`) and each extra account of Claude Code or Codex
 * (`accountUsage`), as the usage page shows them. An extra account that cannot be read is listed with its error.
 * `force` asks the CLIs again instead of using what was read a moment ago.
 */
export async function loadUsage(force = false): Promise<DeskUsageAccount[]> {
  const state = await request<CliUsageState>('usageStatus', { force });
  const own = USAGE_ENGINES.flatMap((engine) => {
    const usage = state?.[engine];
    return usage ? [toUsageAccount(engine, '', usage)] : [];
  });
  const agents = await acpConversation.getManagedAgents.invoke().catch((): never[] => []);
  const extras = cliAccounts(Array.isArray(agents) ? agents : []).filter(
    (account): account is { agentId: string; engine: CliEngine; name: string; dir: string } => account.dir !== null
  );
  const more = await Promise.all(
    extras.map(async (account): Promise<DeskUsageAccount> => {
      try {
        const usage = await request<CliUsage>('accountUsage', { engine: account.engine, dir: account.dir, force });
        return toUsageAccount(account.agentId, account.name, usage);
      } catch (error) {
        return {
          id: account.agentId,
          engine: account.engine,
          name: account.name,
          loggedIn: false,
          email: null,
          plan: null,
          bars: [],
          error: error instanceof Error ? error.message : String(error),
        };
      }
    })
  );
  return [...own, ...more];
}

// ---------------------------------------------------------------------------
// Conversations and messages
// ---------------------------------------------------------------------------

/**
 * Stops a running conversation the way the chat's stop button does: the task follow-up is told not to continue it
 * (`taskStop` alone would only do that), the reply being written is cancelled, and the agent's process is recycled
 * so sub-agents and background commands end too. `cancelled` is false when no reply was being written (the
 * conversation was between two replies): then stopping the follow-up is all there is to do.
 */
export async function stopConversation(conversationId: string): Promise<{ cancelled: boolean }> {
  await request('taskStop', { conversationId });
  const current = await conversation.get.invoke({ id: conversationId });
  const turnId = current?.runtime?.turn_id;
  if (!turnId) return { cancelled: false };
  await conversation.stop.invoke({ conversation_id: conversationId, turn_id: turnId });
  // Best effort, as in the chat: the reply is stopped either way.
  await conversation.restartRuntime.invoke({ conversation_id: conversationId }).catch((): undefined => undefined);
  return { cancelled: true };
}

/** Marks a message as read in its mailbox (the same request as the Messages list). */
export const markMessageRead = (key: string): Promise<InboxState> =>
  request<InboxState>('inboxAction', { key, action: 'read' });

/** Pauses or resumes the first scan of the mailboxes. */
export const setBackfillPaused = (paused: boolean): Promise<InboxBackfillState> =>
  request<InboxBackfillState>('inboxBackfill', { op: paused ? 'pause' : 'resume' });
