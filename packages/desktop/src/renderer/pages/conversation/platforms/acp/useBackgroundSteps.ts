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

/** Stops of this window, for when storage is unavailable: they then apply until the page is reloaded. */
const stoppedHere = new Map<string, number>();

/** When the user last stopped everything in this conversation (ms), 0 if never. */
export const readStoppedAt = (conversationId: string): number => {
  try {
    return Number(localStorage.getItem(stoppedKey(conversationId))) || stoppedHere.get(conversationId) || 0;
  } catch {
    return stoppedHere.get(conversationId) ?? 0;
  }
};

/** Everything that ran in this conversation was ended: its rows are no longer shown as running in any view. */
export function markBackgroundStopped(conversationId: string): void {
  const now = Date.now();
  stoppedHere.set(conversationId, now);
  try {
    localStorage.setItem(stoppedKey(conversationId), String(now));
  } catch {
    // Kept in `stoppedHere` only.
  }
  window.dispatchEvent(new CustomEvent(BACKGROUND_STOPPED_EVENT, { detail: conversationId }));
}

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

/** Where the agent CLI said a background command writes its output. */
const OUTPUT_PATH = /Output is being written to: (.+?\.output)/;
/** Background commands older than this are not looked for any more. */
const SURVIVOR_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;
/** How often still-running survivors are checked again (each check asks Windows, about two seconds). */
export const SURVIVOR_POLL_MS = 20_000;
/** Output files found no longer written by any process: such a command has ended for good. */
const endedOutputs = new Set<string>();
const NO_PATHS: ReadonlySet<string> = new Set();

type SurvivorCandidate = { path: string; message: ToolMessage };

/**
 * Background commands whose stored rows were settled without finishing (the backend marks every running row
 * canceled when it starts again), but whose processes may still run: each with the output file they write.
 */
export function survivorCandidates(list: TMessage[], stoppedAt: number, now: number): SurvivorCandidate[] {
  const since = Math.max(stoppedAt, now - SURVIVOR_WINDOW_MS);
  return list.flatMap((message): SurvivorCandidate[] => {
    if (message.type !== 'tool_call' || !isDetached(message) || (message.created_at ?? 0) <= since) return [];
    const status = normalizeToolMessages([message])[0]?.status;
    if (status === 'running' || status === 'completed') return [];
    const found = OUTPUT_PATH.exec(String(message.content.output ?? ''));
    return found ? [{ path: found[1], message }] : [];
  });
}

/** Background commands that outlived their agent, found by asking which output files a process still holds. */
function useSurvivorSteps(
  list: TMessage[],
  stoppedAt: number
): { steps: BackgroundStep[]; stop: () => Promise<boolean> } {
  const candidates = useMemo(() => survivorCandidates(list, stoppedAt, Date.now()), [list, stoppedAt]);
  const key = candidates.map((candidate) => candidate.path).join('\n');
  const [alive, setAlive] = useState<ReadonlySet<string>>(NO_PATHS);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async (): Promise<void> => {
      const paths = key ? key.split('\n').filter((path) => !endedOutputs.has(path)) : [];
      if (!paths.length || !window.workbarnAPI) {
        setAlive(NO_PATHS);
        return;
      }
      const result = (await window.workbarnAPI
        .request('backgroundSurvivors', { paths })
        .catch((): undefined => undefined)) as Record<string, number[]> | undefined;
      if (cancelled) return;
      if (result) {
        const held = new Set(
          Object.entries(result)
            .filter(([, pids]) => Array.isArray(pids) && pids.length > 0)
            .map(([path]) => path.toLowerCase())
        );
        const running = paths.filter((path) => held.has(path.toLowerCase()));
        for (const path of paths) if (!running.includes(path)) endedOutputs.add(path);
        setAlive(running.length ? new Set(running) : NO_PATHS);
        if (!running.length) return;
      }
      timer = setTimeout(() => void check(), SURVIVOR_POLL_MS);
    };
    void check();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key]);
  const steps = useMemo(() => {
    const found = candidates.filter((candidate) => alive.has(candidate.path));
    if (!found.length) return NO_STEPS;
    const parentIds = collectParentCallIds(list);
    return found.map(({ path, message }) => ({ ...describeStep(message, list, parentIds), survivorPath: path }));
  }, [alive, candidates, list]);
  const stop = useCallback(async (): Promise<boolean> => {
    const paths = steps.flatMap((step) => (step.survivorPath ? [step.survivorPath] : []));
    if (!paths.length) return true;
    const result = (await window.workbarnAPI
      ?.request('backgroundStopSurvivors', { paths })
      .catch((): undefined => undefined)) as { left?: number } | undefined;
    if (!result || result.left) return false;
    for (const path of paths) endedOutputs.add(path);
    setAlive(NO_PATHS);
    return true;
  }, [steps]);
  return { steps, stop };
}

/**
 * Background work of an ACP conversation for its send box, so a conversation is never shown as finished while any
 * sub-agent or background command still runs. `live` is false when no agent process exists: then only background
 * commands that outlived their agent (e.g. across an app restart) can still run.
 */
export function useBackgroundSteps(
  conversationId: string,
  live: boolean,
  answering: boolean
): {
  steps: BackgroundStep[];
  markStopped: () => void;
  /** Ends background commands that outlived their agent; false when some could not be ended. */
  stopSurvivors: () => Promise<boolean>;
} {
  const list = useMessageList();
  const stoppedAt = useBackgroundStoppedAt(conversationId);
  // Survivors run on without any agent, so they are listed whether or not an agent process exists.
  const survivors = useSurvivorSteps(list, stoppedAt);
  const steps = useMemo(() => {
    const inAgent = live ? backgroundStepsOf(listRunningSteps(list, stoppedAt), answering) : NO_STEPS;
    return survivors.steps.length ? [...inAgent, ...survivors.steps] : inAgent;
  }, [answering, list, live, stoppedAt, survivors.steps]);
  // The tab bar lists background work of every open conversation, including the ones in background tabs.
  useEffect(() => publishBackgroundSteps(conversationId, steps), [conversationId, steps]);
  useEffect(() => () => publishBackgroundSteps(conversationId, NO_STEPS), [conversationId]);
  const markStopped = useCallback(() => markBackgroundStopped(conversationId), [conversationId]);
  return { steps, markStopped, stopSurvivors: survivors.stop };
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
