/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { ipcBridge } from '@/common';
import type { AutoTasksView, AutoTaskView } from '@/common/platformTypes';
import { useEffect, useState } from 'react';

/**
 * The Auto worker tasks dispatched from one conversation (its root id): read once from the main process, then kept
 * up to date by its `autoTasks.changed` events. Empty outside the Workbarn desktop.
 */
export function useAutoTasks(rootId?: string): AutoTaskView[] {
  const [tasks, setTasks] = useState<AutoTaskView[]>([]);
  useEffect(() => {
    setTasks([]);
    const api = window.workbarnAPI;
    if (!rootId || !api) return undefined;
    let alive = true;
    // An event that arrives before the first read is newer than that read.
    let pushed = false;
    void api
      .request('autoTasks', { rootId })
      .then((view) => {
        if (alive && !pushed) setTasks((view as AutoTasksView | null)?.tasks ?? []);
      })
      .catch((): void => undefined);
    const off = ipcBridge.autoTasks.changed.on((view) => {
      if (!view || view.rootId !== rootId) return;
      pushed = true;
      setTasks(view.tasks);
    });
    return () => {
      alive = false;
      off();
    };
  }, [rootId]);
  return tasks;
}

/**
 * The user's answer to a task waiting for them on the card: "Allow merge" (merged at once with the user's approval of
 * the branch as it is now) or "Don't merge". Goes through the main process's module request bridge.
 */
export async function decideAutoTask(id: string, decision: 'allow' | 'decline'): Promise<void> {
  const api = window.workbarnAPI;
  if (!api) throw new Error('Workbarn desktop only.');
  await api.request('autoTaskDecision', { id, decision });
}

/** Whether a task waits for the user's "Allow merge" / "Don't merge". */
export const isAutoTaskWaitingForUser = (task: AutoTaskView): boolean =>
  task.state === 'waiting_user' && !!task.pending;

/** Whether a task's work is over (nothing more will happen without the dispatcher or the user). */
export const isAutoTaskFinished = (task: AutoTaskView): boolean => task.state !== 'queued' && task.state !== 'running';

/** Elapsed time as m:ss or h:mm:ss. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}
