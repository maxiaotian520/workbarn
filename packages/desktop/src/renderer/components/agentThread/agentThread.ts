import { ipcBridge } from '@/common';
import type { TMessage } from '@/common/chat/chatLib';
import { WORKBARN_CONTEXT_END, WORKBARN_CONTEXT_START } from '@/common/platformTypes';
import type { TChatConversation } from '@/common/config/storage';
import { assistantRuntimeKey, type Assistant } from '@/common/types/agent/assistantTypes';
import {
  addEditedTurn,
  buildTranscriptHint,
  isInEditedTurn,
  readEditedTurns,
} from '@/renderer/hooks/editResend/editedTurns';
import { messageText } from '@/renderer/hooks/editResend/useEditResend';
import { agentLabel } from '@renderer/pages/inbox/AssistantStart';

/** Earlier turns handed to an agent that takes over a conversation. */
export const HANDOFF_CHARS = 16000;
export const SWITCH_INTRO =
  'You are taking over this conversation from another AI agent; the user switched agents but it is the same ' +
  'conversation. Below is the conversation so far, for context only. Continue from it and answer my message above:';

/**
 * A conversation belongs to one agent in the backend. Switching agents continues it in a new backend conversation
 * (a "part"); every later part carries `workbarn_thread: <root id>`, and the root lists its later parts in
 * `workbarn_thread_parts`, in order. The user sees one conversation: one sidebar row, one timeline.
 */
export type ThreadExtra = { workbarn_thread?: string; workbarn_thread_parts?: string[] };

const threadExtra = (row: { extra?: unknown }): ThreadExtra => (row.extra ?? {}) as ThreadExtra;

/** A later part of a conversation continued by another agent (shown through its root, never on its own). */
export const isThreadContinuation = (row: { extra?: unknown }): boolean => Boolean(threadExtra(row).workbarn_thread);

/** The root conversation id of a part (itself for a root). */
export const threadRootOf = (row: { id: string; extra?: unknown }): string =>
  threadExtra(row).workbarn_thread || row.id;

/** All part ids of a root conversation, root first. */
export const threadPartIds = (root: { id: string; extra?: unknown }): string[] => {
  const later = threadExtra(root).workbarn_thread_parts;
  return [root.id, ...(Array.isArray(later) ? later.filter((id): id is string => typeof id === 'string') : [])];
};

/**
 * Sidebar order and visibility: later parts are hidden and their root is dated by its newest part, so a conversation
 * continued by another agent stays one row and moves up when the new agent answers.
 */
export function foldThreads<T extends { id: string; extra?: unknown; modified_at?: number; created_at?: number }>(
  rows: T[]
): T[] {
  const latest = new Map<string, number>();
  for (const row of rows) {
    if (!isThreadContinuation(row)) continue;
    const root = threadRootOf(row);
    latest.set(root, Math.max(latest.get(root) ?? 0, row.modified_at || row.created_at || 0));
  }
  return rows
    .filter((row) => !isThreadContinuation(row))
    .map((row) => {
      const newest = latest.get(row.id);
      return newest && newest > (row.modified_at || 0) ? { ...row, modified_at: newest } : row;
    });
}

/** The agents a conversation can switch to: the enabled CLI agents (ACP) that are installed. */
export const switchableAgents = (assistants: Assistant[]): Assistant[] =>
  assistants.filter(
    (row) =>
      row.source === 'generated' &&
      row.enabled &&
      // CLI agents (ACP) only: Workbarn CLI and gateways have no backend name of their own.
      Boolean(row.agent?.acp_backend) &&
      row.agent_status !== 'missing'
  );

/** One part of a conversation: a backend conversation and the agent that answered in it. */
export type Part = { id: string; name: string; backend: string; assistantId?: string; conversation: TChatConversation };

export const partOf = (conversation: TChatConversation): Part => {
  const backend =
    conversation.assistant?.backend || (conversation.extra as { backend?: string } | undefined)?.backend || 'claude';
  return {
    id: conversation.id,
    // A part answered by the built-in Cursor agent stored its old name: show the current one.
    name: (backend !== 'cursor' && conversation.assistant?.name) || agentLabel(backend),
    backend,
    assistantId: conversation.assistant?.id,
    conversation,
  };
};

/** The agent a part belongs to: the one recorded on it, else the one with its backend. */
export const ownerOf = (agents: Assistant[], part: Part): Assistant | undefined =>
  agents.find((row) => row.id === part.assistantId) ?? agents.find((row) => assistantRuntimeKey(row) === part.backend);

/**
 * The turns the user still sees, oldest first: messages of turns replaced by "edit and re-run" are left out (see
 * `editedTurns`), and with `before` only messages older than it are kept. `pages[i]` holds the messages of `partIds[i]`.
 */
export function visibleTurns(
  pages: TMessage[][],
  partIds: string[] = [],
  before?: number
): Array<{ role: 'user' | 'assistant'; text: string }> {
  return pages
    .flatMap((page, index) => {
      const hidden = readEditedTurns(partIds[index]);
      return page.filter(
        (row) =>
          !(hidden.length && isInEditedTurn(row.created_at, hidden)) &&
          (before === undefined || (row.created_at ?? 0) < before)
      );
    })
    .toSorted((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0))
    .flatMap((row) => {
      const text = messageText(row);
      return text ? [{ role: row.position === 'right' ? ('user' as const) : ('assistant' as const), text }] : [];
    });
}

/** The earlier turns of a conversation, oldest first, for the agent that takes over. */
export function threadTranscript(pages: TMessage[][], partIds: string[] = []): string {
  return buildTranscriptHint(visibleTurns(pages, partIds), HANDOFF_CHARS, SWITCH_INTRO);
}

export const EDIT_RERUN_INTRO =
  'The user edited one of their earlier messages in this conversation and re-sent it: the message above REPLACES it, ' +
  'and everything said after the original was discarded. Below is the conversation BEFORE the edited message, for ' +
  'context only. Answer the edited message as if the discarded turns never happened; if files were changed during ' +
  'them, check the current state before relying on it:';

/** Hides, in the conversation's parts, the message at `cutoff` in part `partId` and everything said after it. */
export function hideFrom(partIds: string[], partId: string, cutoff: number): void {
  const at = partIds.indexOf(partId);
  if (at < 0) return;
  partIds.slice(at).forEach((id, offset) =>
    // Nothing is said in these parts any more: the conversation continues in a new part.
    addEditedTurn(id, { from: offset === 0 ? cutoff : 0, until: Number.MAX_SAFE_INTEGER })
  );
}

/** Later parts whose agent already answered a message carrying the handed-over context (checked once per part). */
const settledParts = new Set<string>();

const rawTextOf = (row: TMessage): string =>
  row.type === 'text' && typeof row.content.content === 'string' ? row.content.content : '';

/**
 * The hidden block of a stored message that carries the handed-over conversation: from its appended start marker to
 * the end marker that closes it (the one followed by the next appended block or the end, since quoted text inside can
 * repeat the markers). Undefined when the message carries none.
 */
export function handOffBlockOf(text: string): string | undefined {
  // An agent switch and an "edit and re-run" both start their part with the earlier conversation.
  const intro = [SWITCH_INTRO, EDIT_RERUN_INTRO]
    .map((marker) => text.indexOf(marker))
    .filter((at) => at >= 0)
    .reduce((first, at) => Math.min(first, at), Number.MAX_SAFE_INTEGER);
  if (intro === Number.MAX_SAFE_INTEGER) return undefined;
  const opener = '\n\n' + WORKBARN_CONTEXT_START + '\n';
  const start = text.lastIndexOf(opener, intro);
  if (start < 0) return undefined;
  let end = text.indexOf(WORKBARN_CONTEXT_END, intro);
  const first = end;
  while (end >= 0) {
    const rest = text.slice(end + WORKBARN_CONTEXT_END.length).trimStart();
    if (!rest || rest.startsWith(WORKBARN_CONTEXT_START) || rest.startsWith('[')) break;
    end = text.indexOf(WORKBARN_CONTEXT_END, end + 1);
  }
  if (end < 0) end = first;
  return end < 0 ? undefined : text.slice(start + opener.length, end).replace(/\n$/, '');
}

/**
 * The handed-over conversation to send again with the next message of a later part, when its agent has not answered
 * any message that carried it. That happens when the first turn is stopped, fails, or the agent process restarts
 * before the CLI records the prompt: the new agent's session then never saw the conversation so far, and a plain
 * "continue" would reach an agent with no memory of it. Read back from the stored first message, so it survives
 * restarts; once the agent has answered with it, its own session holds it and nothing is added again.
 */
export async function pendingHandOffContext(
  conversation: { id: string; extra?: unknown } | null | undefined
): Promise<string | undefined> {
  if (!conversation || !isThreadContinuation(conversation) || settledParts.has(conversation.id)) return undefined;
  const page = await ipcBridge.database.getConversationMessages.invoke({
    conversation_id: conversation.id,
    limit: 200,
  });
  const rows = page.items.toSorted((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
  const users = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => row.position === 'right' && row.type === 'text');
  let block: string | undefined;
  const unanswered: string[] = [];
  // The messages that carry it come first (the part's first message, then each one it was sent again with), so the
  // scan ends at the first message without it. Read one by one: each is a request for that message.
  for (let at = 0; at < users.length; at++) {
    const { row, index } = users[at];
    // oxlint-disable-next-line no-await-in-loop
    const carried = handOffBlockOf(rawTextOf(row)) ?? handOffBlockOf(await storedTextOf(conversation.id, row));
    if (!carried) break;
    block ??= carried;
    const until = at + 1 < users.length ? users[at + 1].index : rows.length;
    const answered = rows
      .slice(index + 1, until)
      .some((reply) => reply.position === 'left' && Boolean(messageText(reply)));
    if (answered) {
      settledParts.add(conversation.id);
      return undefined;
    }
    const asked = messageText(row);
    if (asked) unanswered.push(asked);
  }
  // No message carried it (or the start is older than the page): this part's session has its own history.
  if (!block) {
    settledParts.add(conversation.id);
    return undefined;
  }
  // The request that came with it was never answered either: without it, a following "continue" says nothing.
  return unanswered.length
    ? `${block}\n\n${UNANSWERED_INTRO}\n${unanswered.map((asked) => `User: ${asked}`).join('\n\n')}`
    : block;
}

/** Said before earlier requests that got no reply, sent along with the next message. */
export const NO_REPLY_INTRO =
  'My earlier message(s) below got no reply: the reply was stopped or failed, or the agent restarted (for example ' +
  'after a model change) before it saw them, so you may not have them. They are context; my message above comes ' +
  'first and may replace them:';
/** Newest messages checked for requests without a reply (a stopped turn can leave many tool steps behind it). */
const NO_REPLY_PAGE = 200;
/** At most this many unanswered requests are sent again, newest kept. */
const NO_REPLY_MAX = 5;

/**
 * The user's latest requests in a conversation that never got a reply, as context for the next message. Stopping a
 * reply restarts the agent process, and changing the model can too; when that happens before the CLI records the
 * prompt, the agent's own session never sees it, and a following "continue" reaches an agent that does not know what
 * was asked. Workbarn keeps every message, so it sends them again. Counts back from the newest message to the
 * agent's latest visible reply (a failed reply is no reply); undefined when there is none or every request got a reply.
 */
export async function requestsWithoutReply(conversationId: string): Promise<string | undefined> {
  const page = await ipcBridge.database.getConversationMessages.invoke({
    conversation_id: conversationId,
    limit: NO_REPLY_PAGE,
  });
  const rows = page.items.toSorted((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
  const asked: string[] = [];
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    const text = messageText(row);
    if (!text) continue;
    if (row.position === 'left' && row.status !== 'error') break;
    if (row.position === 'right') asked.unshift(text);
  }
  asked.splice(0, Math.max(0, asked.length - NO_REPLY_MAX));
  if (!asked.length) return undefined;
  let size = 0;
  const kept = asked
    .toReversed()
    .filter((text) => (size += text.length) <= HANDOFF_CHARS)
    .toReversed();
  return kept.length ? `${NO_REPLY_INTRO}\n${kept.map((text) => `User: ${text}`).join('\n\n')}` : undefined;
}

/** Said after the handed-over block when it is sent again, before the requests the agent never answered. */
export const UNANSWERED_INTRO =
  'The message(s) this context first came with were never answered (the reply was stopped or failed). They were:';

/**
 * A message as it was sent, hidden blocks included. Message lists reach the desktop renderer with Workbarn's hidden
 * blocks removed (httpBridge cleans every `/messages` page); a single message (`/messages/<id>`) is not cleaned.
 */
async function storedTextOf(conversationId: string, row: TMessage): Promise<string> {
  const message = await ipcBridge.database.getConversationMessage.invoke({
    conversation_id: conversationId,
    message_id: row.id,
  });
  return message ? rawTextOf(message) : '';
}

/** Every earlier turn of a conversation's parts, for the agent that takes over. */
export async function threadPages(parts: Part[]): Promise<TMessage[][]> {
  return Promise.all(
    parts.map(async (part) => {
      const page = await ipcBridge.database.getConversationMessages.invoke({ conversation_id: part.id, limit: 200 });
      return page.items;
    })
  );
}

/** The conversation's own place, copied to the next part: its folder and where in Workbarn it belongs. */
const CARRIED_KEYS = new Set(['workspace', 'is_temporary_workspace', 'custom_workspace']);
/** Workbarn keys that describe one backend conversation, not the conversation the user sees. */
const PER_PART_KEYS = new Set([
  'workbarn_engine',
  'workbarn_thread',
  'workbarn_thread_parts',
  'workbarn_team_id',
  'workbarn_import',
  // Auto is a setting of the conversation (its root); the reason belongs to the part Auto chose.
  'workbarn_auto',
  'workbarn_auto_reason',
  'workbarn_auto_rule',
  // 「强力搜索」 is a setting of the conversation (its root); parts follow it through `workbarn_thread`.
  'workbarn_strong_search',
]);
/** Workbarn's own memory server is attached by Workbarn to every new part; it is not carried. */
const MEMORY_SERVER = 'workbarn_project_memory';

/**
 * What the next part is created with: the conversation's folder and Workbarn page (Messages, improvement
 * workbench, app dock, Code mode…), the same MCP connections, linked to the root, for the new agent. Everything tied
 * to the previous agent (session, model, mode, team slot, skills snapshot) stays behind.
 */
export function continuationOf(
  previous: Record<string, unknown> | undefined,
  rootId: string,
  assistant: Assistant,
  model?: string
): { extra: Record<string, unknown>; mcpIds: string[] } {
  const source = previous ?? {};
  const kept = Object.fromEntries(
    Object.entries(source).filter(
      ([key]) => CARRIED_KEYS.has(key) || (key.startsWith('workbarn_') && !PER_PART_KEYS.has(key))
    )
  );
  const mcpIds = Array.isArray(source.mcp_server_ids)
    ? source.mcp_server_ids.filter((id): id is string => typeof id === 'string')
    : [];
  const sessionServers = Array.isArray(source.session_mcp_servers)
    ? source.session_mcp_servers.filter((row) => (row as { name?: unknown } | null)?.name !== MEMORY_SERVER)
    : [];
  return {
    mcpIds,
    extra: {
      ...kept,
      workbarn_thread: rootId,
      workbarn_engine: assistantRuntimeKey(assistant),
      ...(mcpIds.length ? { selected_mcp_server_ids: mcpIds } : {}),
      ...(sessionServers.length ? { selected_session_mcp_servers: sessionServers } : {}),
      // Shown in the header when the agent does not report its model itself (Codex).
      ...(model ? { current_model_id: model } : {}),
    },
  };
}

/**
 * The permission the next agent starts with: full auto stays full auto (each agent names it differently, its
 * `yolo_id`); anything else starts with the new agent's own default.
 */
export function carriedPermission(
  previousMode: string | undefined,
  previousYolo: string | undefined,
  nextYolo: string | undefined
): string | undefined {
  return previousMode && previousYolo && previousMode === previousYolo && nextYolo ? nextYolo : undefined;
}
