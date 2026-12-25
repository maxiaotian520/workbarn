/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Message } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { TMessage } from '@/common/chat/chatLib';
import { autoBrandLabel, type AutoTaskView } from '@/common/platformTypes';
import type { BackgroundStep } from '@/renderer/components/layout/Navigation/BackgroundActivity/activityStore';
import { useAutoTasks } from '@/renderer/pages/conversation/PlanBar/useAutoTasks';
import { markBackgroundStopped } from './useBackgroundSteps';
import { useLatestRef } from '@/renderer/hooks/ui/useLatestRef';
import { useMessageList } from '@/renderer/pages/conversation/Messages/hooks';
import { useLatestTurnSetting } from '@/renderer/pages/conversation/Messages/acp/useTurnSettings';
import { getConversationOrNull } from '@/renderer/pages/conversation/utils/conversationCache';

/** What became of a message sent while the agent was busy (main process `busySend`). */
export type BusySendRoute = 'parallel' | 'queue' | 'now';

type BusySendAnswer = { mode?: unknown; reason?: unknown; task?: AutoTaskView };

/** The latest request of the user in a conversation: the task the agent is busy with. */
export function latestUserRequest(list: TMessage[]): string {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    if (message.type === 'text' && message.position === 'right' && typeof message.content?.content === 'string')
      return message.content.content.slice(0, 4000);
  }
  return '';
}

/**
 * A message sent while the conversation's agent works on another one: Workbarn judges whether it is a separate job
 * (then, when the machine has room, a parallel agent starts on it at once), has to wait for the current task (queued,
 * sent by itself when the agent is free), or belongs to the current task (handed to the busy agent now).
 * Resolves undefined when it cannot be judged (no Workbarn service): the caller keeps its own behaviour.
 */
export function useBusySend(
  conversationId: string,
  backend: string,
  midTurn: boolean
): (text: string) => Promise<BusySendRoute | undefined> {
  const { t } = useTranslation();
  const list = useMessageList();
  const setting = useLatestTurnSetting(conversationId);
  const listRef = useLatestRef(list);
  const settingRef = useLatestRef(setting);
  return useCallback(
    async (text: string): Promise<BusySendRoute | undefined> => {
      const api = window.workbarnAPI;
      if (!api) return undefined;
      const close = Message.loading({ content: t('conversation.busySend.judging'), duration: 0 });
      try {
        const conversation = await getConversationOrNull(conversationId).catch((): null => null);
        const workspace = (conversation?.extra as { workspace?: unknown } | undefined)?.workspace;
        const answer = (await api.request('busySend', {
          conversationId,
          text,
          running: latestUserRequest(listRef.current),
          backend: settingRef.current?.backend || backend,
          model: settingRef.current?.model ?? '',
          effort: settingRef.current?.effort ?? '',
          midTurn,
          workspace: typeof workspace === 'string' ? workspace : '',
        })) as BusySendAnswer;
        const reason = typeof answer?.reason === 'string' ? answer.reason : '';
        if (answer?.mode === 'parallel' && answer.task) {
          const who = [
            autoBrandLabel(answer.task.brand),
            answer.task.model || t('conversation.autoTasks.defaultModel'),
            answer.task.effort,
          ]
            .filter(Boolean)
            .join(' · ');
          Message.success({ content: t('conversation.busySend.parallel', { who, reason }), duration: 6000 });
          return 'parallel';
        }
        if (answer?.mode === 'now' && midTurn) return 'now';
        Message.info({ content: t('conversation.busySend.queued', { reason }), duration: 5000 });
        return 'queue';
      } catch {
        return undefined;
      } finally {
        close();
      }
    },
    [backend, conversationId, listRef, midTurn, settingRef, t]
  );
}

const NO_WORKER_STEPS: BackgroundStep[] = [];

/** The thread root of a conversation (whose progress card lists its parallel agents). */
function useThreadRoot(conversationId: string): string {
  const [root, setRoot] = useState(conversationId);
  useEffect(() => {
    let alive = true;
    setRoot(conversationId);
    void getConversationOrNull(conversationId)
      .then((conversation) => {
        const thread = (conversation?.extra as { workbarn_thread?: unknown } | undefined)?.workbarn_thread;
        if (alive && typeof thread === 'string' && thread) setRoot(thread);
      })
      .catch((): void => undefined);
    return () => {
      alive = false;
    };
  }, [conversationId]);
  return root;
}

/** Parallel agents (Auto workers) of a conversation that are running or waiting to start, as background steps. */
export const workerSteps = (tasks: AutoTaskView[]): BackgroundStep[] => {
  const live = tasks.filter((task) => task.state === 'running' || task.state === 'queued');
  if (!live.length) return NO_WORKER_STEPS;
  return live.map((task) => ({
    key: `auto-worker:${task.id}`,
    kind: 'subagent',
    title: task.title,
    agentType: autoBrandLabel(task.brand),
    model: task.model || undefined,
    effort: task.effort,
    startedAt: task.startedAt ?? task.createdAt,
    detached: true,
    worker: task.state === 'queued' ? 'queued' : 'running',
  }));
};

/**
 * The parallel agents of a conversation's thread that still run: listed above its send box, which shows it busy.
 * `stop` ends them all (the stop button), and the agents of the conversation's other parts, whose background work goes
 * on out of sight after it was continued with another agent; false when that failed.
 */
export function useWorkerSteps(conversationId: string): { steps: BackgroundStep[]; stop: () => Promise<boolean> } {
  const rootId = useThreadRoot(conversationId);
  const tasks = useAutoTasks(rootId);
  const steps = useMemo(() => workerSteps(tasks), [tasks]);
  const stop = useCallback(async (): Promise<boolean> => {
    const api = window.workbarnAPI;
    if (!api) return !steps.length;
    try {
      const ended = await api.request('autoStopAll', { rootId, parts: true, currentId: conversationId });
      if (Array.isArray(ended)) for (const id of ended) markBackgroundStopped(String(id));
      return true;
    } catch (error) {
      console.warn('[useWorkerSteps] stop failed', error);
      return false;
    }
  }, [conversationId, rootId, steps.length]);
  return { steps, stop };
}
