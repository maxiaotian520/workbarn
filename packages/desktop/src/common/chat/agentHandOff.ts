/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { WORKBARN_CONTEXT_END, WORKBARN_CONTEXT_START } from '@/common/platformTypes';

/*
 * How a conversation goes on with another agent, shared by the chat (renderer) and the phone entrance (main process).
 */

/** Earlier turns handed to an agent that takes over a conversation. */
export const HANDOFF_CHARS = 16000;
export const SWITCH_INTRO =
  'You are taking over this conversation from another AI agent; the user switched agents but it is the same ' +
  'conversation. Below is the conversation so far, for context only. Continue from it and answer my message above:';

/**
 * The visible text plus a hidden block for the CLI. The block uses the project-memory markers,
 * so the chat shows only `text` while the agent still receives the instructions.
 */
export const buildEditedInput = (text: string, hidden: string): string =>
  `${text}\n\n${WORKBARN_CONTEXT_START}\n${hidden}\n${WORKBARN_CONTEXT_END}`;

const RERUN_INTRO =
  'The user is re-running an edited request in a new conversation. Below is the earlier part of the ORIGINAL conversation, ' +
  'before the edited message, for context only (later turns were discarded):';

/** Earlier turns, newest kept when over the limit, as context for a fresh conversation. */
export function buildTranscriptHint(
  turns: Array<{ role: 'user' | 'assistant'; text: string }>,
  limit = 16000,
  intro = RERUN_INTRO
): string {
  const lines: string[] = [];
  let size = 0;
  for (let index = turns.length - 1; index >= 0; index--) {
    const line = `${turns[index].role === 'user' ? 'User' : 'Assistant'}: ${turns[index].text.trim()}`;
    if (size + line.length > limit) break;
    lines.unshift(line);
    size += line.length;
  }
  return intro + '\n' + (lines.join('\n\n') || '(no earlier messages)');
}

/**
 * Hidden note sent with a message Auto judged a big job: the agent answering it acts as dispatcher with the auto_*
 * tools (phase 2). Without those tools it simply does the job itself.
 */
export const AUTO_DISPATCH_NOTE =
  'Workbarn Auto: this request is a big job. If the auto_dispatch tools are available, act as the dispatcher: split ' +
  'it into independent parts (parts that depend on each other go, in order, to the same worker); send each part ' +
  'with auto_dispatch, choosing brand, model and effort from the scenario table in the auto_dispatch description ' +
  '(Claude Code for code and reasoning, Codex for images and writing, Gemini for video, audio, very long material and ' +
  'independent research parts; brand cursor, Grok, only for tiny unimportant chores in one batch), and a fallbackBrand; follow them with auto_wait / ' +
  'auto_status; check every result with auto_result, merge code parts with auto_merge (send the cross-brand review ' +
  'it asks for; ask the user when it needs the user); then answer the user with one summary. Do not change files ' +
  'yourself. If the tools are not available, do the job yourself.';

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
export function continueWith(
  previous: Record<string, unknown> | undefined,
  rootId: string,
  engine: string,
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
      workbarn_engine: engine,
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
