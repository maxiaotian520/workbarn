import type { IMessageThinking } from '@/common/chat/chatLib';
import type { TurnSetting } from '@/common/platformTypes';
import type { AcpConfigOptionDto } from '@/common/types/platform/acpTypes';
import { findConfigOption } from '@/renderer/hooks/agent/useAcpConfigOptions';
import { inheritsParentModel } from './subagentRuns';

/**
 * Which model and effort a turn ran with, for the activity and sub-agent rows.
 *
 * A turn's settings are recorded when it starts (`useTurnSettings`), from the values the running agent itself
 * reported; the conversation's stored `current_model_id` is only a fallback, because manual switches do not keep it
 * up to date. What Auto chose for the turn is recorded with it, so a row can show when the two differ.
 */

/** An activity row belongs to the last turn that started before it (allowing for clock and ordering slack). */
export const TURN_SLACK_MS = 3000;
/** How long an Auto choice waits for the turn it was made for. */
export const AUTO_PICK_WINDOW_MS = 2 * 60 * 1000;

export type AutoPick = {
  backend: string;
  model?: string;
  effort?: string;
  reason: string;
  at: number;
  /** The conversation the turn runs in, when known (same agent); a hand-off or a new conversation leaves it out. */
  conversationId?: string;
  /** The thread the turn belongs to, when known (a new conversation has none yet). */
  rootId?: string;
};

const autoPicks: AutoPick[] = [];

/** Remembers what Auto chose for the turn about to start (read once by that turn's recorder). */
export function noteAutoPick(pick: AutoPick): void {
  autoPicks.push(pick);
  while (autoPicks.length > 20) autoPicks.shift();
}

/**
 * The Auto choice made for a turn that starts now in `conversationId` (thread `rootId`, agent `backend`): one for this
 * conversation, else one for its thread or a new conversation on the same agent; each choice is used once.
 */
export function takeAutoPick(conversationId: string, rootId: string, backend: string | undefined, now: number) {
  for (let index = autoPicks.length - 1; index >= 0; index--) {
    const pick = autoPicks[index];
    if (now - pick.at > AUTO_PICK_WINDOW_MS) continue;
    const matches = pick.conversationId
      ? pick.conversationId === conversationId
      : (pick.rootId === undefined || pick.rootId === rootId) && (!backend || pick.backend === backend);
    if (!matches) continue;
    autoPicks.splice(index, 1);
    return pick;
  }
  return undefined;
}

const CODEX_MODEL = /^(gpt-|o\d|codex)/i;
const CLAUDE_MODEL = /^(claude|opus|sonnet|haiku|fable)/i;

/**
 * True when `model` plainly belongs to the other CLI brand than `backend` (a Codex model on a Claude turn, or the
 * reverse). Such a value was read from another conversation of the same thread and must never label this one.
 */
export function foreignModel(backend: string | undefined, model: string | undefined): boolean {
  if (!backend || !model) return false;
  if (backend === 'claude') return CODEX_MODEL.test(model);
  if (backend === 'codex') return CLAUDE_MODEL.test(model);
  return false;
}

/** A turn record whose model belongs to its agent (records made before this check may not). */
export const trustedSetting = (setting: Pick<TurnSetting, 'backend' | 'model'>): boolean =>
  !foreignModel(setting.backend, setting.model);

type Choice = { value: string; name?: string | null; label?: string | null; description?: string | null };

/** The name shown for a model choice; "Default (recommended)" names the model it stands for when the agent says so. */
export function choiceLabel(choice: Choice | undefined, value: string): string {
  if (!choice) return value;
  const name = choice.name || choice.label || value;
  const first = choice.description?.split(' · ')[0]?.trim();
  return value === 'default' && first && first.length <= 40 ? first : name;
}

const selected = (options: AcpConfigOptionDto[], category: string, ids: string[]) => {
  const option = findConfigOption(options, category, ids);
  const value = option?.current_value ?? undefined;
  if (!value) return {};
  const choice = (option?.options as Choice[] | undefined)?.find((row) => row.value === value);
  return { value, label: choiceLabel(choice, value) };
};

/** The model and effort the agent reports as current, or null when it reports neither. */
export function settingFromOptions(
  options: AcpConfigOptionDto[] | undefined,
  at: number,
  backend?: string
): TurnSetting | null {
  if (!options?.length) return null;
  const model = selected(options, 'model', ['model']);
  const effort = selected(options, 'thought_level', ['thought_level', 'reasoning_effort', 'effort']);
  if (!model.value && !effort.value) return null;
  // Options of another agent (its model is the other brand's): none of their values describe this conversation.
  if (foreignModel(backend, model.value)) return null;
  return {
    at,
    backend,
    model: model.value,
    modelLabel: model.label,
    effort: effort.value,
    effortLabel: effort.label,
    source: 'agent',
  };
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/** The model and effort the conversation stored (used when the agent's own values were not loaded). */
export function settingFromExtra(extra: Record<string, unknown> | undefined, at: number): TurnSetting | null {
  const backend = text(extra?.backend);
  const stored = text(extra?.current_model_id);
  const model = foreignModel(backend, stored) ? undefined : stored;
  const effort = text(extra?.thought_level);
  if (!model && !effort) return null;
  return { at, backend, model, effort, source: 'stored' };
}

/**
 * The settings a turn starts with: what the agent reports, with what it leaves out (Codex reports no effort until one
 * is picked in the session) taken from the conversation's stored settings, then marked as `stored`.
 */
export function combineSettings(live: TurnSetting | null, stored: TurnSetting | null): TurnSetting | null {
  if (!live) return stored;
  if (!stored) return live;
  const model = live.model ? {} : { model: stored.model };
  const effort = live.effort ? {} : { effort: stored.effort };
  const filled = Boolean(('model' in model && model.model) || ('effort' in effort && effort.effort));
  return filled ? { ...live, ...model, ...effort, source: 'stored' } : live;
}

/** The settings of the turn a row created at `createdAt` belongs to. `turns` is sorted oldest first. */
export function settingAt(turns: TurnSetting[], createdAt: number): TurnSetting | undefined {
  let found: TurnSetting | undefined;
  for (const turn of turns) {
    if (turn.at > createdAt + TURN_SLACK_MS) break;
    found = turn;
  }
  return found;
}

/** "Opus 5.5 · high" (or what of it is known). */
export function formatSetting(setting: Pick<TurnSetting, 'model' | 'modelLabel' | 'effort' | 'effortLabel'>): string {
  return [setting.modelLabel || setting.model, setting.effortLabel || setting.effort].filter(Boolean).join(' · ');
}

/** What a sub-agent's launch named, as far as its settings go. */
export type SubagentSettingSource = { model?: string; effort?: string; agentType?: string };
/** The translated words the sub-agent setting line uses. */
export type SubagentSettingWords = { typeDefault: string; inherited: string; inheritedNote: string };

/**
 * The model and effort a sub-agent runs with: what its launch named, the rest from its parent's turn (a type with
 * settings of its own, such as Explore, is marked as using its type's default model).
 */
export function subagentSettingText(
  info: SubagentSettingSource,
  parent: TurnSetting | undefined,
  words: SubagentSettingWords
): { text: string; note?: string } {
  const parentModel = parent?.modelLabel || parent?.model;
  const parentEffort = parent?.effortLabel || parent?.effort;
  const inheritsModel = !info.model && inheritsParentModel(info.agentType);
  const model = info.model || (inheritsModel ? parentModel : words.typeDefault);
  const effort = info.effort || parentEffort;
  const inherited = (inheritsModel && Boolean(parentModel)) || (!info.effort && Boolean(effort));
  const text = [model, effort].filter(Boolean).join(' · ');
  if (!text) return { text: '' };
  return inherited ? { text: `${text} · ${words.inherited}`, note: words.inheritedNote } : { text };
}

/** What Auto chose, when the turn did not start with it (a model or effort Auto named that the turn does not have). */
export function autoMismatch(setting: TurnSetting): string | undefined {
  const auto = setting.auto;
  if (!auto) return undefined;
  const otherAgent = Boolean(setting.backend && auto.backend !== setting.backend);
  const otherModel = Boolean(auto.model && setting.model && auto.model !== setting.model);
  const otherEffort = Boolean(auto.effort && setting.effort && auto.effort !== setting.effort);
  if (!otherAgent && !otherModel && !otherEffort) return undefined;
  return [otherAgent ? auto.backend : '', auto.model, auto.effort].filter(Boolean).join(' · ');
}

const BRIEF_LENGTH = 40;

/** A short line on what a thinking step is about: its subject, else the first line of its text. */
export function thinkingBrief(message: IMessageThinking): string {
  const subject = message.content.subject?.trim();
  if (subject) return subject.length > BRIEF_LENGTH ? `${subject.slice(0, BRIEF_LENGTH)}…` : subject;
  const line = (message.content.content || '')
    .split('\n')
    .map((row) => row.replace(/[*#>`_]+/g, '').trim())
    .find(Boolean);
  if (!line) return '';
  return line.length > BRIEF_LENGTH ? `${line.slice(0, BRIEF_LENGTH)}…` : line;
}
