import type { ICreateConversationParams } from '@/common/adapter/ipcBridge';
import type { IMcpServer, TChatConversation } from '@/common/config/storage';
import type { AppChatContext, InstalledApp } from '@/common/platformTypes';
import { assistantRuntimeKey } from '@/common/types/agent/assistantTypes';
import { buildEditedInput } from '@/renderer/hooks/editResend/editedTurns';
import { toSessionMcpServer } from '@/renderer/hooks/mcp/catalog';
import { foldThreads } from '@/renderer/components/agentThread/agentThread';
import { appDockOf } from '@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';
import type { AssistantChoice } from '@renderer/pages/inbox/AssistantStart';
import { conversationTitle } from '../Workbench/workbenchModel';

/** The installed app a conversation was started for in its 「项目对话」 dock. */
export const appOfConversation = (row: TChatConversation): string | undefined => appDockOf(row);

/** One app's dock conversations, newest first (its 「历史」 list). */
export function appConversations(conversations: TChatConversation[], appId: string): TChatConversation[] {
  // A conversation continued by another agent is one entry (its root), dated by its newest part.
  return foldThreads(conversations)
    .filter((row) => appOfConversation(row) === appId)
    .toSorted((a, b) => (b.modified_at || b.created_at || 0) - (a.modified_at || a.created_at || 0));
}

const nameKey = (name: string): string => name.trim().toLowerCase();

/**
 * The Workbarn MCP connections named in the app's chat settings. Disabled or unknown names are returned in
 * `missing`, so the dock can say which ones were not attached.
 */
export function appChatServers(names: string[], servers: IMcpServer[]): { servers: IMcpServer[]; missing: string[] } {
  const found: IMcpServer[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const server = servers.find((row) => nameKey(row.name) === nameKey(name) && row.enabled !== false);
    if (server && !found.includes(server)) found.push(server);
    else if (!server) missing.push(name);
  }
  return { servers: found, missing };
}

/**
 * The create request of a dock conversation: it works in the app's folder (so it gets the app project's memory), is
 * marked with the app id (it belongs to the app's dock alone: the main sidebar does not list it), and carries the
 * agent, model, effort, connections and permission mode chosen for it.
 */
export function appConversationRequest({
  app,
  choice,
  context,
  servers,
  yoloId,
  locale,
  fallbackName,
}: {
  app: InstalledApp;
  choice: AssistantChoice;
  context: AppChatContext;
  servers: IMcpServer[];
  /** The agent's own full-auto permission mode (`yolo_id` of its runtime catalog). */
  yoloId?: string;
  locale: string;
  fallbackName: string;
}): ICreateConversationParams {
  const ids = servers.map((server) => server.id);
  return {
    name: conversationTitle(choice.request) || fallbackName,
    assistant: {
      id: choice.assistant.id,
      locale,
      conversation_overrides: {
        model: choice.model,
        thought_level: choice.thoughtLevel,
        mcp_ids: ids,
        ...(choice.mode
          ? { permission: choice.mode }
          : context.permission === 'auto'
            ? { permission: yoloId || 'yolo' }
            : {}),
      },
    },
    extra: {
      workspace: app.workspace,
      workbarn_app: app.id,
      workbarn_engine: assistantRuntimeKey(choice.assistant),
      selected_mcp_server_ids: ids,
      selected_session_mcp_servers: servers.map(toSessionMcpServer),
      // Shown in the header when the agent does not report its model itself (Codex).
      ...(choice.model ? { current_model_id: choice.model } : {}),
      // Set by the start composer, e.g. Auto on and why it chose this agent.
      ...choice.extra,
    },
  };
}

/**
 * The first message: the user's words visible, the app context hidden (see `buildEditedInput`), followed by any
 * hidden note of the start composer (Auto's dispatcher note for a big job).
 */
export function appFirstMessage(request: string, context: AppChatContext, note?: string): string {
  const hidden = [context.context, note].filter(Boolean).join('\n\n');
  return hidden ? buildEditedInput(request, hidden) : request;
}

/** What the dock remembers per app on this computer: whether it is open, and the conversation it shows. */
export type AppDockState = { open: boolean; conversation: string | null };
const CLOSED: AppDockState = { open: false, conversation: null };
const dockKey = (appId: string): string => `workbarn.appDock.${appId}`;

export function readAppDock(appId: string): AppDockState {
  try {
    const parsed = JSON.parse(localStorage.getItem(dockKey(appId)) ?? 'null') as Partial<AppDockState> | null;
    if (!parsed || typeof parsed !== 'object') return CLOSED;
    return {
      open: parsed.open === true,
      conversation: typeof parsed.conversation === 'string' && parsed.conversation ? parsed.conversation : null,
    };
  } catch {
    return CLOSED;
  }
}

export function writeAppDock(appId: string, state: AppDockState): void {
  try {
    localStorage.setItem(dockKey(appId), JSON.stringify(state));
  } catch {
    /* Storage unavailable: the dock is simply not remembered. */
  }
}
