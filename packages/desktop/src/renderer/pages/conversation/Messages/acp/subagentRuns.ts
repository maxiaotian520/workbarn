import type { IMessageToolCall, TMessage } from '@/common/chat/chatLib';

/**
 * Sub-agents in the message list.
 *
 * The backend stores a sub-agent as plain `tool_call` rows: the launching call (its
 * arguments carry `subagent_type` and the task `prompt`; it stays `running` for as long
 * as the sub-agent works and its description ends with an elapsed clock), and every
 * step the sub-agent takes, tagged with `parent_call_id` pointing at that launch.
 * Nothing here talks to the backend: these helpers only regroup rows already loaded.
 */

type ToolCallContent = IMessageToolCall['content'] & { parent_call_id?: string };

export type SubagentStatus = 'running' | 'completed' | 'error' | 'canceled';

export type SubagentRun = {
  /** `call_id` of the launching tool call. */
  key: string;
  launch: IMessageToolCall;
  /** Steps the sub-agent took, in arrival order. */
  steps: IMessageToolCall[];
};

const contentOf = (message: IMessageToolCall): ToolCallContent => message.content ?? ({} as ToolCallContent);

/** The launch a step belongs to, when the step was taken by a sub-agent. */
export const parentCallIdOf = (message: TMessage): string | undefined => {
  if (message.type !== 'tool_call') return undefined;
  const parent = contentOf(message).parent_call_id;
  return typeof parent === 'string' && parent ? parent : undefined;
};

/** Every `call_id` that some loaded step names as its parent. */
export function collectParentCallIds(list: TMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of list) {
    const parent = parentCallIdOf(message);
    if (parent) ids.add(parent);
  }
  return ids;
}

/** A text argument of a tool call, wherever the backend stored its arguments. */
export const stringArg = (message: IMessageToolCall, key: string): string | undefined => {
  const content = contentOf(message);
  for (const source of [content.args, content.input]) {
    const value = source && typeof source === 'object' ? (source as Record<string, unknown>)[key] : undefined;
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
};

/**
 * Whether a tool call launched a sub-agent: its arguments name a `subagent_type`, or
 * some loaded step points at it as its parent (covers backends that tag the steps but
 * use other argument names).
 */
export const isSubagentLaunch = (message: TMessage, parentIds: Set<string>): message is IMessageToolCall => {
  if (message.type !== 'tool_call') return false;
  const callId = contentOf(message).call_id;
  if (!callId) return false;
  return parentIds.has(callId) || stringArg(message, 'subagent_type') !== undefined;
};

const statusOfCall = (message: IMessageToolCall): SubagentStatus => {
  const status = contentOf(message).status as string | undefined;
  if (status === 'completed' || status === 'error' || status === 'canceled') return status;
  return 'running';
};

/**
 * Status of a sub-agent. A launch still marked running that was created before the user
 * last stopped everything is shown as stopped: that stop ended the agent process, and
 * the sub-agent with it, even though the stored row never got a final status.
 */
export function subagentStatus(run: SubagentRun, stoppedAt: number): SubagentStatus {
  const status = statusOfCall(run.launch);
  if (status === 'running' && (run.launch.created_at ?? 0) <= stoppedAt) return 'canceled';
  return status;
}

const CLOCK = /(?:^|[\s·])(\d{1,3}):(\d{2})(?::(\d{2}))?\s*$/;

/** Seconds from the elapsed clock the backend appends to the launch description ("… · 35:10"). */
export function clockSeconds(description: string | undefined): number | undefined {
  const match = description ? CLOCK.exec(description) : null;
  if (!match) return undefined;
  const [first, second, third] = [
    Number(match[1]),
    Number(match[2]),
    match[3] === undefined ? undefined : Number(match[3]),
  ];
  return third === undefined ? first * 60 + second : first * 3600 + second * 60 + third;
}

/** A background launch returns this notice at once; it is not the sub-agent's answer. */
const LAUNCH_NOTICE = /^\s*Async agent launched/i;

export type SubagentInfo = {
  name: string;
  agentType?: string;
  model?: string;
  /** The effort the launch asked for, when it named one. */
  effort?: string;
  prompt?: string;
  /** The sub-agent's final answer, when the launch call returned one. */
  result?: string;
  /** Run time in seconds, once known: the backend clock, else the span of the loaded steps. */
  durationSeconds?: number;
};

export function describeSubagent(run: SubagentRun): SubagentInfo {
  const content = contentOf(run.launch);
  const output = typeof content.output === 'string' ? content.output.trim() : '';
  const startedAt = run.launch.created_at ?? 0;
  const lastStepAt = run.steps.reduce((latest, step) => Math.max(latest, step.created_at ?? 0), 0);
  const spanSeconds = startedAt && lastStepAt > startedAt ? Math.round((lastStepAt - startedAt) / 1000) : undefined;
  return {
    name: stringArg(run.launch, 'description') || content.name || '',
    agentType: stringArg(run.launch, 'subagent_type'),
    model: stringArg(run.launch, 'model'),
    effort: stringArg(run.launch, 'effort') ?? stringArg(run.launch, 'reasoning_effort'),
    prompt: stringArg(run.launch, 'prompt'),
    result: output && !LAUNCH_NOTICE.test(output) ? output : undefined,
    durationSeconds: clockSeconds(content.description) ?? spanSeconds,
  };
}

/** Sub-agent types that run on their parent's model unless the launch names one (no model of their own). */
const INHERITING_TYPES = new Set(['general-purpose', 'fork', 'claude', 'plan']);

/** Whether a sub-agent without a model of its own runs on its parent's (true for the general types and no type). */
export const inheritsParentModel = (agentType: string | undefined): boolean =>
  !agentType || INHERITING_TYPES.has(agentType.toLowerCase());
