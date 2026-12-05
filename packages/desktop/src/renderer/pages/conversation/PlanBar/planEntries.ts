import type { TMessage } from '@/common/chat/chatLib';

export type PlanItemStatus = 'pending' | 'in_progress' | 'completed';
export type PlanItem = { content: string; status: PlanItemStatus };

/**
 * Workbarn's `plan_update` MCP tool as each CLI names it, e.g. Claude Code's
 * `mcp__workbarn_project_memory__plan_update` or a dotted Codex form.
 */
const PLAN_TOOL = /(^|[_.:/])plan_update$/;

const toStatus = (value: unknown): PlanItemStatus => {
  const status = String(value || '').toLowerCase();
  if (status === 'completed' || status === 'complete' || status === 'done') return 'completed';
  if (status === 'in_progress' || status === 'in-progress' || status === 'running' || status === 'active')
    return 'in_progress';
  return 'pending';
};

const toItems = (rows: unknown): PlanItem[] | null => {
  if (!Array.isArray(rows)) return null;
  const items = rows
    .map((row) => {
      const value = (row && typeof row === 'object' ? row : {}) as Record<string, unknown>;
      const content = String(value.content ?? value.title ?? value.step ?? value.text ?? '').trim();
      return { content: content.slice(0, 300), status: toStatus(value.status) };
    })
    .filter((item) => item.content);
  return items.length ? items : null;
};

const parseArgs = (value: unknown): Record<string, unknown> => {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
};

/** True for a `plan_update` tool call; such calls render as the checklist, never as a step. */
export function isPlanToolCall(message: TMessage): boolean {
  if (message.type === 'tool_call') return PLAN_TOOL.test(message.content.name || '');
  if (message.type === 'acp_tool_call') return PLAN_TOOL.test(String(message.content?.update?.title || ''));
  return false;
}

/** The plan snapshot carried by a message: ACP plan updates (Codex update_plan) or `plan_update` calls. */
export function planItemsFromMessage(message: TMessage): PlanItem[] | null {
  if (message.type === 'plan') return toItems(message.content.entries);
  if (!isPlanToolCall(message)) return null;
  if (message.type === 'tool_call') {
    const args = parseArgs(message.content.args);
    return toItems(args.items ?? parseArgs(message.content.input).items);
  }
  if (message.type === 'acp_tool_call') {
    const update = message.content?.update as { rawInput?: unknown; raw_input?: unknown } | undefined;
    return toItems(parseArgs(update?.rawInput ?? update?.raw_input).items);
  }
  return null;
}
