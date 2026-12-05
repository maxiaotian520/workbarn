import { useCallback } from 'react';
import { listCronJobs, runCronJobNow, setCronJobEnabled, sortCronJobs, type DeskCronJob } from '../deskModulesApi';
import { useDeskOps, useDeskResource, type OpState } from './useDeskOps';

/** The list is read again this often while the scheduled tasks are on screen (next and last run move on). */
export const CRON_REFRESH_MS = 30_000;

export const cronToggleOp = (jobId: string): string => `cron:${jobId}:toggle`;
export const cronRunOp = (jobId: string): string => `cron:${jobId}:run`;

export type DeskCron = {
  /** Enabled tasks first, the next to run on top; empty before the first read. */
  jobs: DeskCronJob[];
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  /** State of each operation, by `cronToggleOp(id)` / `cronRunOp(id)`. */
  ops: Record<string, OpState>;
  /** Switches a task on or off. */
  setEnabled: (jobId: string, enabled: boolean) => Promise<boolean>;
  /** Runs a task once now. */
  runNow: (jobId: string) => Promise<boolean>;
};

/** The scheduled tasks module: every task, switching one on or off, running one now. Reads only while `active`. */
export function useDeskCron(active: boolean): DeskCron {
  const { data, loading, error, reload, setData } = useDeskResource(active, listCronJobs, CRON_REFRESH_MS);
  const { ops, run } = useDeskOps();

  const setEnabled = useCallback(
    (jobId: string, enabled: boolean) =>
      run(cronToggleOp(jobId), async () => {
        const updated = await setCronJobEnabled(jobId, enabled);
        setData((jobs) => (jobs ? sortCronJobs(jobs.map((job) => (job.id === jobId ? updated : job))) : jobs));
      }),
    [run, setData]
  );

  const runNow = useCallback(
    (jobId: string) =>
      run(cronRunOp(jobId), async () => {
        await runCronJobNow(jobId);
        // Last run and next run changed.
        await reload();
      }),
    [run, reload]
  );

  return { jobs: data ?? [], loading, error, reload, ops, setEnabled, runNow };
}
