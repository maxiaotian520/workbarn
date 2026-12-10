import { useCallback, useEffect, useMemo, useState } from 'react';
import type { TMessage } from '@/common/chat/chatLib';
import { hasRunningToolMessages, normalizeToolMessages, type ToolMessage } from '@/common/chat/normalizeToolCall';
import {
  publishBackgroundSteps,
  type BackgroundStep,
} from '@/renderer/components/layout/Navigation/BackgroundActivity/activityStore';
import {
  collectParentCallIds,
  describeSubagent,
  isSubagentLaunch,
  parentCallIdOf,
  stringArg,
} from '@/renderer/pages/conversation/Messages/acp/subagentRuns';
import { useMessageList } from '@/renderer/pages/conversation/Messages/hooks';

const isStep = (message: TMessage): message is ToolMessage =>
  message.type === 'tool_call' || message.type === 'acp_tool_call' || message.type === 'tool_group';

const NO_STEPS: BackgroundStep[] = [];

const stoppedKey = (conversationId: string): string => `workbarn.backgroundStoppedAt.${conversationId}`;

/** Fired on `window` (detail: conversation id) when the user stops everything in a conversation. */
export const BACKGROUND_STOPPED_EVENT = 'workbarn:background-stopped';

/** When the user last stopped everything in this conversation (ms), 0 if never. */
export const readStoppedAt = (conversationId: string): number => {
  try {
    return Number(localStorage.getItem(stoppedKey(conversationId))) || 0;
  } catch {
    return 0;
  }
};

const isDetached = (message: ToolMessage): boolean =>
  message.type === 'tool_call' &&
  [message.content.args, message.content.input].some(
    (source) => (source as Record<string, unknown> | undefined)?.run_in_background === true
  );

function describeStep(message: ToolMessage, list: TMessage[], parentIds: Set<string>): BackgroundStep {
  const startedAt = message.created_at ?? 0;
  const detached = isDetached(message);
  // Read before the sub-agent check, whose type guard would otherwise rule out every other tool call.
  const call = message.type === 'tool_call' ? message : undefined;
  const command = call && stringArg(call, 'command');
  if (isSubagentLaunch(message, parentIds)) {
    const key = message.content.call_id;
    const steps = list.filter((row): row is typeof message => parentCallIdOf(row) === key);
    const info = describeSubagent({ key, launch: message, steps });
    const last = normalizeToolMessages(steps.slice(-1)).at(-1);
    const latest = last
      ? [last.name, last.description !== last.name ? last.description : ''].filter(Boolean).join(' ')
      : undefined;
    return {
      key,
      kind: 'subagent',
      title: info.name,
      text: info.prompt,
      latest,
      agentType: info.agentType,
      model: info.model,
      effort: info.effort,
      startedAt,
      detached,
    };
  }
  const tools = normalizeToolMessages([message]);
  const tool = tools.find((item) => item.status === 'running') ?? tools[0];
  if (call && command) {
    return {
      key: call.content.call_id,
      kind: 'command',
      title: stringArg(call, 'description') ?? command,
      text: command,
      notice: tool?.output?.trim() || undefined,
      startedAt,
      detached,
    };
  }
  return {
    key: tool?.key ?? message.id,
    kind: 'step',
    title: tool?.name ?? '',
    text: tool?.input ?? tool?.description,
    startedAt,
    detached,
  };
}

/**
 * Steps still running in a conversation: sub-agents and background commands the agent started and that outlive its
 * reply. Steps created before the user last stopped everything are left out: that stop ended the agent process
 * (and so them), even though their stored rows may still say "running".
 */
export function listRunningSteps(list: TMessage[], stoppedAt: number): BackgroundStep[] {
  const running = list.filter(
    (message): message is ToolMessage =>
      isStep(message) && (message.created_at ?? 0) > stoppedAt && hasRunningToolMessages([message])
  );
  if (!running.length) return NO_STEPS;
  const parentIds = collectParentCallIds(list);
  const runningCalls = new Set(
    running.flatMap((message) => (message.type === 'tool_call' ? [message.content.call_id] : []))
  );
  return (
    running
      // What a running sub-agent does itself is shown as that sub-agent's latest step, not as work of its own.
      .filter((message) => !runningCalls.has(parentCallIdOf(message) ?? ''))
      .map((message) => describeStep(message, list, parentIds))
  );
}

/**
 * The part of the running steps that is background work. While the agent answers, the tool call it is waiting for is
 * part of that answer; only sub-agents and what was started to run on by itself are listed.
 */
export const backgroundStepsOf = (steps: BackgroundStep[], answering: boolean): BackgroundStep[] =>
  answering ? steps.filter((step) => step.kind === 'subagent' || step.detached) : steps;

/**
 * Background work of an ACP conversation for its send box, so a conversation is never shown as finished while any
 * sub-agent still runs. `live` is false when no agent process exists (nothing can be running then).
 */
export function useBackgroundSteps(
  conversationId: string,
  live: boolean,
  answering: boolean
): { steps: BackgroundStep[]; markStopped: () => void } {
  const list = useMessageList();
  const [stoppedAt, setStoppedAt] = useState(() => readStoppedAt(conversationId));
  useEffect(() => setStoppedAt(readStoppedAt(conversationId)), [conversationId]);
  const steps = useMemo(
    () => (live ? backgroundStepsOf(listRunningSteps(list, stoppedAt), answering) : NO_STEPS),
    [answering, list, live, stoppedAt]
  );
  // The tab bar lists background work of every open conversation, including the ones in background tabs.
  useEffect(() => publishBackgroundSteps(conversationId, steps), [conversationId, steps]);
  useEffect(() => () => publishBackgroundSteps(conversationId, NO_STEPS), [conversationId]);
  const markStopped = useCallback(() => {
    const now = Date.now();
    try {
      localStorage.setItem(stoppedKey(conversationId), String(now));
    } catch {
      // Storage unavailable: the stop still applies until the page is reloaded.
    }
    setStoppedAt(now);
    window.dispatchEvent(new CustomEvent(BACKGROUND_STOPPED_EVENT, { detail: conversationId }));
  }, [conversationId]);
  return { steps, markStopped };
}

/**
 * The last "stop everything" time of a conversation, kept current for views other than the send box
 * (the message list shows sub-agents started before it as stopped instead of still running).
 */
export function useBackgroundStoppedAt(conversationId: string | undefined): number {
  const [stoppedAt, setStoppedAt] = useState(() => (conversationId ? readStoppedAt(conversationId) : 0));
  useEffect(() => {
    const sync = () => setStoppedAt(conversationId ? readStoppedAt(conversationId) : 0);
    sync();
    const onStopped = (event: Event) => {
      if ((event as CustomEvent<string>).detail === conversationId) sync();
    };
    window.addEventListener(BACKGROUND_STOPPED_EVENT, onStopped);
    return () => window.removeEventListener(BACKGROUND_STOPPED_EVENT, onStopped);
  }, [conversationId]);
  return stoppedAt;
}
