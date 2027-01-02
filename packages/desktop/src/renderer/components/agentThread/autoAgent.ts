import { useCallback, useSyncExternalStore } from 'react';
import { ipcBridge } from '@/common';
import { AUTO_DISPATCH_NOTE, buildEditedInput, isTempPart } from '@/common/chat/agentHandOff';
import type { AutoDecision, AutoRouteRequest, AutoRuleHit, AutoSignal } from '@/common/platformTypes';
import { assistantRuntimeKey, type Assistant } from '@/common/types/agent/assistantTypes';
import type { ChatFileRef } from '@/common/types/chatFile';
import {
  deriveSelectOption,
  getLatestConfigOptions,
  noteAcceptedConfigValue,
  revalidateAcpConfigOptions,
} from '@/renderer/hooks/agent/useAcpConfigOptions';
import { noteAutoPick } from '@/renderer/pages/conversation/Messages/acp/turnSettings';
import { ownerOf, type Part } from './agentThread';
import type { HandOffSettings } from './NextAgentSettings';

/**
 * The "Auto" entry of the agent switcher. In an Auto conversation (root `extra.workbarn_auto: true`) the main
 * process picks, before each message, the agent (Claude Code with the login that has room, Codex or Gemini), model and effort that answer it; a concrete
 * agent picked in the switcher turns Auto off again.
 */
export const AUTO_AGENT_ID = '__workbarn_auto__';
export { AUTO_DISPATCH_NOTE };

/** What Workbarn stores for Auto: the flag on the root, the latest reason on each part Auto chose. */
export type AutoExtra = {
  workbarn_auto?: boolean;
  workbarn_auto_reason?: string;
  workbarn_auto_rule?: AutoRuleHit | null;
};
/** The reason stored on a part chosen by Auto (shown by the Auto tag). */
export type AutoNote = Required<Pick<AutoExtra, 'workbarn_auto_reason' | 'workbarn_auto_rule'>>;

const autoExtra = (row: { extra?: unknown } | null | undefined): AutoExtra => (row?.extra ?? {}) as AutoExtra;

/** Whether a conversation (its root) is answered by Auto. */
export const isAutoThread = (row: { extra?: unknown } | null | undefined): boolean =>
  autoExtra(row).workbarn_auto === true;

/** The reason Auto chose a part, when it did. */
export const autoNoteOf = (row: { extra?: unknown } | null | undefined): AutoNote | undefined => {
  const extra = autoExtra(row);
  return extra.workbarn_auto_reason !== undefined || extra.workbarn_auto_rule
    ? {
        workbarn_auto_reason: extra.workbarn_auto_reason ?? '',
        workbarn_auto_rule: extra.workbarn_auto_rule ?? null,
      }
    : undefined;
};

const updateExtra = (id: string, extra: Record<string, unknown>): Promise<unknown> =>
  ipcBridge.conversation.update.invoke({ id, updates: { extra }, merge_extra: true } as Parameters<
    typeof ipcBridge.conversation.update.invoke
  >[0]);

/** Turns Auto on or off for a conversation (stored on its root, so it survives restarts). */
export async function setThreadAuto(rootId: string, on: boolean): Promise<void> {
  await updateExtra(rootId, { workbarn_auto: on });
}

/** Stores why Auto chose (or kept) the agent of a part. */
export async function noteAutoPart(partId: string, note: AutoNote): Promise<void> {
  await updateExtra(partId, note);
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|svg|heic|heif|tiff?|avif)$/i;

const MEDIA_FILE = /\.(mp4|mov|mkv|webm|avi|m4v|wmv|mp3|wav|m4a|aac|flac|ogg|opus|wma)$/i;

const anyFile = (files: ChatFileRef[], pattern: RegExp): boolean =>
  files.some((file) => pattern.test(file.kind === 'project' ? file.relative_path : file.path));

/** Whether any attachment is an image. */
export const hasImageFile = (files: ChatFileRef[]): boolean => anyFile(files, IMAGE_FILE);

/** Whether any attachment is a video or audio recording. */
export const hasMediaFile = (files: ChatFileRef[]): boolean => anyFile(files, MEDIA_FILE);

/**
 * The main process answers within 10 s for the brain (`AUTO_BRAIN_TIMEOUT_MS`) plus the usage check; this guards
 * against a main process that never answers.
 */
export const AUTO_DECISION_WAIT_MS = 13_000;

/** The latest Auto decision of a conversation, for the Auto tag (including one that kept everything as it was). */
export type LatestAutoDecision = Pick<AutoDecision, 'backend' | 'model' | 'effort' | 'reason' | 'ruleHit'> & {
  at: number;
};
const latestDecisions = new Map<string, LatestAutoDecision>();
const decisionListeners = new Set<() => void>();

/** Remembers the latest decision for a conversation (its root id) while the app runs. */
export function noteLatestAutoDecision(rootId: string, decision: LatestAutoDecision): void {
  latestDecisions.set(rootId, decision);
  decisionListeners.forEach((listener) => listener());
}

/** The latest Auto decision of a conversation (its root id), undefined before its first Auto message here. */
export function useLatestAutoDecision(rootId: string | undefined): LatestAutoDecision | undefined {
  const subscribe = useCallback((listener: () => void) => {
    decisionListeners.add(listener);
    return () => {
      decisionListeners.delete(listener);
    };
  }, []);
  const snapshot = useCallback(() => (rootId ? latestDecisions.get(rootId) : undefined), [rootId]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

const isDecision = (value: unknown): value is AutoDecision => {
  const row = value as Partial<AutoDecision> | null;
  return Boolean(row && typeof row.backend === 'string' && row.backend && typeof row.reason === 'string');
};

/** Asks the main process for the Auto decision; null (keep everything) when unavailable, slow or failing. */
export async function requestAutoDecision(
  request: AutoRouteRequest,
  waitMs = AUTO_DECISION_WAIT_MS
): Promise<AutoDecision | null> {
  const api = window.workbarnAPI;
  if (!api) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      api.request('autoRoute', request as unknown as Record<string, unknown>),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), waitMs);
      }),
    ]);
    return isDecision(value) ? value : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** How long a draft must stay unchanged before Auto prepares its decision in the background. */
export const AUTO_PREPARE_DELAY_MS = 800;
/** The main process keeps a prepared decision this long; the same draft is not prepared again before. */
export const AUTO_PREPARE_KEEP_MS = 2 * 60 * 1000;

/**
 * Asks the main process to prepare the decision for a draft still being typed (speculative triage): it starts the
 * brain call when the rules would ask it, so the real send of the same text does not wait. Never routes or records.
 */
export async function prepareAutoDecision(request: AutoRouteRequest): Promise<void> {
  await window.workbarnAPI
    ?.request('autoRoute', { ...(request as unknown as Record<string, unknown>), prepare: true })
    .catch((): undefined => undefined);
}

/** Everything a prepared decision depends on, from the renderer's side. */
const prepareKey = (request: AutoRouteRequest): string =>
  JSON.stringify([
    request.rootId,
    request.backend,
    request.model,
    request.effort,
    request.hasImage,
    request.hasMedia,
    request.text,
  ]);

export type AutoPreparer = {
  /** The current draft (null or empty: nothing to prepare). Prepares it once it stayed unchanged for the delay. */
  draft: (request: AutoRouteRequest | null) => void;
  /** Stops the timer and forgets any waiting draft. */
  dispose: () => void;
};

/**
 * Debounces drafts and keeps at most one prepare request in flight: a draft that becomes stable while one runs waits
 * for it (a newer one replaces it), and a draft prepared in the last `AUTO_PREPARE_KEEP_MS` is not asked again.
 */
export function createAutoPreparer(
  send: (request: AutoRouteRequest) => Promise<unknown> = prepareAutoDecision,
  delayMs = AUTO_PREPARE_DELAY_MS,
  clock: () => number = Date.now
): AutoPreparer {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight = false;
  let waiting: AutoRouteRequest | null = null;
  let disposed = false;
  const prepared = new Map<string, number>();
  const fire = (request: AutoRouteRequest): void => {
    if (disposed) return;
    const key = prepareKey(request);
    const at = prepared.get(key);
    if (at !== undefined && clock() - at < AUTO_PREPARE_KEEP_MS) return;
    if (inFlight) {
      waiting = request;
      return;
    }
    inFlight = true;
    prepared.set(key, clock());
    void Promise.resolve()
      .then(() => send(request))
      .catch((): undefined => undefined)
      .finally(() => {
        inFlight = false;
        const next = waiting;
        waiting = null;
        if (next) fire(next);
      });
  };
  return {
    draft(request) {
      if (timer) clearTimeout(timer);
      timer = undefined;
      // The draft changed: an older stable draft still waiting is no longer what will be sent.
      waiting = null;
      if (disposed || !request || !request.text.trim()) return;
      timer = setTimeout(() => {
        timer = undefined;
        fire(request);
      }, delayMs);
    },
    dispose() {
      disposed = true;
      waiting = null;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}

/** Records what the user did after an Auto answer (best effort, never blocks). */
export function sendAutoSignal(rootId: string, signal: AutoSignal): void {
  void window.workbarnAPI?.request('autoSignal', { rootId, signal }).catch((): undefined => undefined);
}

/** What Auto picked for the first message of a conversation that does not exist yet (a start composer). */
export type AutoStart = {
  /** The agent that answers: Auto's brand when this page offers it, else the one shown. */
  assistant: Assistant;
  model?: string;
  thoughtLevel?: string;
  /** Stored on the new conversation: Auto on, and why it chose this agent. */
  extra: AutoExtra;
  /** Hidden text for the first message (a big job: the dispatcher note). */
  note?: string;
  /** The provisional id the decision was logged under; `adoptAutoDecision` moves it to the real conversation. */
  decisionId: string;
};

/**
 * Auto for a start composer: asks the main process which agent, model and effort answer the first message, before
 * the conversation is created (so it is created with them, without an empty first part). Without an answer the agent
 * shown starts with its own defaults; the conversation is an Auto conversation either way.
 */
export async function autoStartChoice({
  agents,
  assistant,
  text,
  files,
  decisionId = `auto-start-${crypto.randomUUID()}`,
}: {
  agents: Assistant[];
  assistant: Assistant;
  text: string;
  files: ChatFileRef[];
  decisionId?: string;
}): Promise<AutoStart> {
  const decision = await requestAutoDecision({
    rootId: decisionId,
    backend: assistantRuntimeKey(assistant),
    ...(assistant.agent_id ? { agentId: assistant.agent_id } : {}),
    text,
    hasImage: hasImageFile(files),
    ...(hasMediaFile(files) ? { hasMedia: true } : {}),
  });
  if (!decision) return { assistant, extra: { workbarn_auto: true }, decisionId };
  const target = agentForLogin(agents, decision) ?? agentForBackend(agents, decision.backend, assistant) ?? assistant;
  // A model or effort only means something to the brand it was chosen for.
  const same = assistantRuntimeKey(target) === decision.backend;
  // The conversation does not exist yet: its first turn takes this choice (matched by agent).
  if (same) noteAutoPick(pickOf(decision));
  return {
    assistant: target,
    model: same ? decision.model : undefined,
    thoughtLevel: same ? decision.effort : undefined,
    extra: {
      workbarn_auto: true,
      workbarn_auto_reason: decision.reason,
      workbarn_auto_rule: decision.ruleHit,
    },
    note: decision.parallel ? AUTO_DISPATCH_NOTE : undefined,
    decisionId,
  };
}

/** Moves the decision logged under a start composer's provisional id to the conversation it created (best effort). */
export async function adoptAutoDecision(from: string, to: string): Promise<void> {
  // Never rejects: callers fire and forget it, so a failed (or not even started) request must not surface.
  try {
    await window.workbarnAPI?.request('autoAdopt', { from, to });
  } catch {
    // Best effort: the decision then stays under the provisional id.
  }
}

/** A question asked again within this time counts as a re-ask of the previous answer. */
export const REASK_WINDOW_MS = 10 * 60 * 1000;
const lastAsked = new Map<string, { text: string; at: number }>();

const bigrams = (text: string): string[] => {
  const clean = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const pairs: string[] = [];
  for (let at = 0; at < clean.length - 1; at++) pairs.push(clean.slice(at, at + 2));
  return pairs;
};

/** Two messages ask the same thing (Dice similarity of character pairs ≥ 0.7; very short messages never do). */
export function similarRequest(a: string, b: string): boolean {
  const left = bigrams(a);
  const right = bigrams(b);
  if (left.length < 5 || right.length < 5) return false;
  const pool = new Map<string, number>();
  for (const pair of left) pool.set(pair, (pool.get(pair) ?? 0) + 1);
  let shared = 0;
  for (const pair of right) {
    const count = pool.get(pair) ?? 0;
    if (count > 0) {
      shared++;
      pool.set(pair, count - 1);
    }
  }
  return (2 * shared) / (left.length + right.length) >= 0.7;
}

/** Remembers the latest message of an Auto conversation; true when it repeats the previous one within 10 minutes. */
export function noteAsked(rootId: string, text: string, now = Date.now()): boolean {
  const previous = lastAsked.get(rootId);
  lastAsked.set(rootId, { text, at: now });
  return Boolean(previous && now - previous.at <= REASK_WINDOW_MS && similarRequest(previous.text, text));
}

/** Parts of Auto conversations on screen → their root, so a stop in any send box is reported for its conversation. */
const autoParts = new Map<string, string>();

/** Registers (or, with `on` false, forgets) the parts of an Auto conversation. */
export function trackAutoParts(rootId: string, partIds: string[], on: boolean): void {
  for (const id of partIds) {
    if (on) autoParts.set(id, rootId);
    else if (autoParts.get(id) === rootId) autoParts.delete(id);
  }
}

/** The user stopped a reply: an outcome signal when the conversation is answered by Auto. */
export function noteAutoStop(conversationId: string): void {
  const rootId = autoParts.get(conversationId);
  if (rootId) sendAutoSignal(rootId, 'stop');
}

/** The agent that answers for a backend: the current one when it already is that backend, else the first one. */
export function agentForBackend(agents: Assistant[], backend: string, current?: Assistant): Assistant | undefined {
  if (current && assistantRuntimeKey(current) === backend) return current;
  return agents.find((row) => assistantRuntimeKey(row) === backend);
}

/** The agent of the login a decision names (another account of the same CLI), when this page offers it. */
export const agentForLogin = (agents: Assistant[], decision: AutoDecision): Assistant | undefined =>
  decision.agentId
    ? agents.find((row) => row.agent_id === decision.agentId && assistantRuntimeKey(row) === decision.backend)
    : undefined;

/** The login a part answers with (recorded by the backend when the part was created). */
const loginOf = (part: Part): string | undefined =>
  text((part.conversation.extra as { agent_id?: unknown } | undefined)?.agent_id);

/** Rules that only keep the current agent leave no reason on the part (nothing was chosen). */
const KEEPING_RULES: ReadonlySet<AutoRuleHit | null> = new Set<AutoRuleHit | null>(['followUp', 'short', 'fallback']);

/** The note stored on the part that answers, or undefined when Auto only kept what was there. */
export const decisionNote = (decision: AutoDecision): AutoNote | undefined =>
  KEEPING_RULES.has(decision.ruleHit)
    ? undefined
    : { workbarn_auto_reason: decision.reason, workbarn_auto_rule: decision.ruleHit };

/**
 * Same brand: switches the running session's model and effort to the decision (config-options PUT), only to values
 * the session offers. Best effort: on any failure the message goes out with the current settings.
 */
export async function applyAutoSettings(
  conversationId: string,
  decision: Pick<AutoDecision, 'model' | 'effort'>
): Promise<void> {
  if (!decision.model && !decision.effort) return;
  const ensured = await ipcBridge.conversation.ensureRuntime.invoke({ conversation_id: conversationId });
  const options = getLatestConfigOptions(conversationId) ?? ensured?.config_options ?? [];
  const model = deriveSelectOption(options, 'model', ['model']);
  const effort = deriveSelectOption(options, 'thought_level', ['thought_level', 'reasoning_effort', 'effort']);
  const changes: Array<{ id: string; value: string }> = [];
  if (model && decision.model && decision.model !== model.currentValue)
    if (model.options.some((choice) => choice.value === decision.model))
      changes.push({ id: model.id, value: decision.model });
  if (effort && decision.effort && decision.effort !== effort.currentValue)
    if (effort.options.some((choice) => choice.value === decision.effort))
      changes.push({ id: effort.id, value: decision.effort });
  for (const change of changes) {
    // One after the other: the agent applies one option change at a time.
    // oxlint-disable-next-line no-await-in-loop
    const response = await ipcBridge.acpConversation.setConfigOption.invoke({
      conversation_id: conversationId,
      option_id: change.id,
      value: change.value,
    });
    // Accepted for the next turn (the one about to start): the pickers and the turn record show it as chosen.
    if (response?.confirmation === 'pending_next_turn')
      noteAcceptedConfigValue(conversationId, change.id, change.value);
  }
  if (changes.length) void revalidateAcpConfigOptions(conversationId);
}

export type AutoTurn = {
  rootId: string;
  /** The part answering now. */
  part: Part;
  agents: Assistant[];
  input: string;
  files: ChatFileRef[];
  /** Continues the conversation with another agent (a new part) that starts with `input` (the message to send). */
  handOff: (target: Assistant, settings: HandOffSettings | undefined, note: AutoNote, input: string) => Promise<void>;
  /** The current part got a new Auto reason (reload it to show the tag). */
  onNoted?: () => void;
};

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/** What a decision chose, for the record of the turn it was made for. */
const pickOf = (decision: AutoDecision) => ({
  backend: decision.backend,
  model: decision.model,
  effort: decision.effort,
  reason: decision.reason,
  at: Date.now(),
});

/**
 * The model and effort a part runs with now. The values the agent itself reports (including a switch it accepted for
 * its next turn) come first: the stored `current_model_id` / `thought_level` miss switches made in the pickers.
 */
export function currentSettingsOf(part: Part): { model?: string; effort?: string } {
  const extra = (part.conversation.extra ?? {}) as { current_model_id?: unknown; thought_level?: unknown };
  const live = getLatestConfigOptions(part.id);
  const liveModel = deriveSelectOption(live, 'model', ['model'])?.currentValue;
  const liveEffort = deriveSelectOption(live, 'thought_level', [
    'thought_level',
    'reasoning_effort',
    'effort',
  ])?.currentValue;
  return {
    model: text(liveModel) ?? text(extra.current_model_id),
    effort: text(liveEffort) ?? text(extra.thought_level),
  };
}

/** What the send box calls before a message of an Auto conversation (see `ThreadAuto.autoSend`). */
export type AutoSend = (payload: { input: string; files: ChatFileRef[] }) => Promise<boolean | string>;

/**
 * Auto for a message that must begin a new part whatever Auto decides (「临时聊天」 was switched): when Auto keeps the
 * agent, `restart` continues with it, after Auto set its model and effort.
 */
export const autoSendOr =
  (autoSend: AutoSend, restart?: (payload: { input: string; files: ChatFileRef[] }) => Promise<void>): AutoSend =>
  async (payload) => {
    if (!restart) return autoSend(payload);
    const outcome = await autoSend(payload);
    if (outcome !== true) await restart({ ...payload, input: typeof outcome === 'string' ? outcome : payload.input });
    return true;
  };

/** What a part that takes over begins with, when it is not the defaults of an agent the user picked. */
export type HandOffChoice = {
  files: ChatFileRef[];
  settings: { model?: string; thoughtLevel?: string };
  /** The permission of the part before it. */
  mode?: string;
  extra?: Record<string, unknown>;
};

/**
 * For pages that keep their own parts (Messages): how the next message begins a new part with the same agent, after
 * 「临时聊天」 was switched. Undefined while the part answering now already matches the switch.
 */
export function restartOf(
  parts: Part[] | undefined,
  agents: Assistant[],
  tempOn: boolean,
  handOff: (agent: Assistant, input: string, choice: HandOffChoice) => Promise<void>
): ((payload: { input: string; files: ChatFileRef[] }) => Promise<void>) | undefined {
  const last = parts?.[parts.length - 1];
  const agent = last && ownerOf(agents, last);
  if (!last || !agent || tempOn === isTempPart(last.conversation)) return undefined;
  const { model, effort } = currentSettingsOf(last);
  const mode = text((last.conversation.extra as { session_mode?: unknown } | undefined)?.session_mode);
  return ({ input, files }) => handOff(agent, input, { files, settings: { model, thoughtLevel: effort }, mode });
}

/** The Auto request for a message of the part answering now (the same for a prepared draft and the real send). */
export function autoRequestOf(rootId: string, part: Part, input: string, files: ChatFileRef[]): AutoRouteRequest {
  const { model, effort } = currentSettingsOf(part);
  return {
    rootId,
    backend: part.backend,
    ...(loginOf(part) ? { agentId: loginOf(part) } : {}),
    model,
    effort,
    text: input,
    hasImage: hasImageFile(files),
    ...(hasMediaFile(files) ? { hasMedia: true } : {}),
  };
}

/**
 * One message of an Auto conversation, before it is sent: asks for the decision, then either switches the current
 * session's model and effort (same brand; the caller sends the message as usual) or hands the message to the other
 * brand's agent in a new part. Returns true when the message was handed off (the caller must not send it), a string
 * when the caller must send that text instead (a big job carries the dispatcher note), false to send as typed.
 */
export async function runAutoTurn(turn: AutoTurn): Promise<boolean | string> {
  const { rootId, part, agents, input, files } = turn;
  if (noteAsked(rootId, input)) sendAutoSignal(rootId, 'reask');
  const decision = await requestAutoDecision(autoRequestOf(rootId, part, input, files));
  // Shown by the Auto tag, so a decision that could not be made is not mistaken for one that kept the agent.
  noteLatestAutoDecision(
    rootId,
    decision
      ? { ...pickOf(decision), ruleHit: decision.ruleHit }
      : { backend: part.backend, reason: '', ruleHit: 'fallback', at: Date.now() }
  );
  if (!decision) return false;
  const note = decisionNote(decision);
  const sendInput = decision.parallel ? buildEditedInput(input, AUTO_DISPATCH_NOTE) : input;
  // The login answering now is used up: the next login of the same CLI goes on.
  const nextLogin = decision.agentId !== loginOf(part) ? agentForLogin(agents, decision) : undefined;
  if (decision.backend !== part.backend || nextLogin) {
    const target = nextLogin ?? agentForBackend(agents, decision.backend);
    // The chosen brand has no usable agent here: the current one answers.
    if (!target) return false;
    noteAutoPick({ ...pickOf(decision), rootId });
    // Another login of the same CLI keeps the model and effort in use unless the decision changes them.
    const kept = decision.backend === part.backend ? currentSettingsOf(part) : {};
    const model = decision.model ?? kept.model;
    const thoughtLevel = decision.effort ?? kept.effort;
    const settings = model || thoughtLevel ? { model, thoughtLevel } : undefined;
    await turn.handOff(
      target,
      settings,
      note ?? { workbarn_auto_reason: decision.reason, workbarn_auto_rule: decision.ruleHit },
      sendInput
    );
    return true;
  }
  await applyAutoSettings(part.id, decision).catch((): undefined => undefined);
  noteAutoPick({ ...pickOf(decision), rootId, conversationId: part.id });
  if (note)
    void noteAutoPart(part.id, note)
      .then(() => turn.onNoted?.())
      .catch((): undefined => undefined);
  return sendInput === input ? false : sendInput;
}
