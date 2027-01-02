import type { ICreateConversationParams } from '@/common/adapter/ipcBridge';
import type { IMcpServer, TChatConversation } from '@/common/config/storage';
import { assistantRuntimeKey } from '@/common/types/agent/assistantTypes';
import { foldThreads } from '@/renderer/components/agentThread/agentThread';
import { toSessionMcpServer } from '@/renderer/hooks/mcp/catalog';
import { isCronChat } from '@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';
import type { ResolvedGuidAssistantDefaults } from '@renderer/pages/guid/utils/assistantDefaults';
import type { AssistantChoice } from '@renderer/pages/inbox/AssistantStart';

export type CronChatProject = { name: string; workspace: string };

/** The scheduled tasks page's own conversations, newest first (its 「历史」 list). */
export const cronConversations = (conversations: TChatConversation[]): TChatConversation[] =>
  // A conversation continued by another agent is one entry (its root), dated by its newest part.
  foldThreads(conversations)
    .filter(isCronChat)
    .toSorted((a, b) => (b.modified_at || b.created_at || 0) - (a.modified_at || a.created_at || 0));

/**
 * Hidden text of the first message: how this conversation manages tasks. The `cron` skill binds a task to the
 * conversation it is created in, at most one each; here one conversation manages all tasks, so every task is created
 * to run in conversations of its own.
 */
export function cronChatContext({
  choice,
  timeZone,
  projects,
  project,
}: {
  choice: AssistantChoice;
  timeZone: string;
  /** Projects a task can run in (private ones left out by the caller). */
  projects: CronChatProject[];
  /** The project picked for this conversation. */
  project?: CronChatProject;
}): string {
  const agentConfig = {
    name: choice.assistant.name,
    assistant_id: choice.assistant.id,
    // Auto picks a model for one message, not for a task: the task then runs on the assistant's default model.
    ...(choice.model && !choice.auto ? { model_id: choice.model } : {}),
    workspace: project?.workspace ?? '<project folder, or leave this key out>',
  };
  const example = {
    name: '<short name>',
    schedule: { kind: 'cron', expr: '0 9 * * MON-FRI', tz: timeZone, description: '<the schedule in words>' },
    message: '<complete instruction for the run>',
    conversation_id: '',
    created_by: 'agent',
    execution_mode: 'new_conversation',
    agent_config: agentConfig,
  };
  return [
    "This is the general conversation of Workbarn's Scheduled Tasks page. The user creates and manages scheduled tasks here, as many as they like; the task list is shown above this chat and updates by itself.",
    'Use "$WORKBARN_HELPER_BIN" config cron jobs list | get | create | update | delete | run (JSON on stdin; see the workbarn-config skill). Do NOT use `config cron current`, the `cron` skill or "conversation_id": "current": they tie a task to this conversation and allow only one.',
    'Create a task with this JSON:\n' + JSON.stringify(example, null, 2),
    `Other schedules: { "kind": "every", "every_ms": n } for a fixed interval, { "kind": "at", "at_ms": epoch milliseconds } for one run. Times the user names are in ${timeZone}, the time zone of this computer. Get epoch milliseconds with node -e "console.log(new Date('2027-03-01T10:00').getTime())" (no Z and no TZ variable: that is local time), never in your head.`,
    'Each run starts a new conversation that knows nothing of this one and works unattended with full permissions. So `message` must stand on its own: what to do, where, what the result looks like, and what must not be done. A run has only the connections its assistant has by default; if the task needs another one (a mailbox, for example), say so.',
    "The agent_config above is the agent the user picked here; use another assistant only when the user asks for it (`config assistants list` shows the ids). The user's agent for a task and the agent of this chat may differ.",
    project
      ? `The user picked the project "${project.name}" (${project.workspace}) for this conversation: tasks run in that folder unless the user says otherwise.`
      : 'No project is picked: when the user names a project, take its folder from the list below; a task without a project needs no workspace.',
    projects.length ? 'Projects:\n' + projects.map((row) => `- ${row.name}: ${row.workspace}`).join('\n') : undefined,
    'List the tasks before you change one. If what to do or when is missing, ask; otherwise create the task without asking again. Delete a task, or run one right now, only when the user asks for exactly that. Afterwards read the task back and tell the user, in their language, its name, schedule, next run time, project and agent. Never say a task exists when the command failed.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * The create request of a conversation started on the scheduled tasks page: the agent, model, effort and permission
 * picked there, with the assistant's default skills and connections as on the new-chat page.
 */
export function cronConversationRequest({
  choice,
  name,
  locale,
  workspace,
  defaults,
  servers,
}: {
  choice: AssistantChoice;
  name: string;
  locale: string;
  workspace?: string;
  defaults: ResolvedGuidAssistantDefaults;
  servers: IMcpServer[];
}): ICreateConversationParams {
  const attached = servers.filter((server) => defaults.mcpIds.includes(server.id));
  return {
    name,
    assistant: {
      id: choice.assistant.id,
      locale,
      conversation_overrides: {
        model: choice.model,
        thought_level: choice.thoughtLevel,
        skill_ids: defaults.skillIds,
        disabled_builtin_skill_ids: defaults.disabledBuiltinSkillIds,
        mcp_ids: attached.map((server) => server.id),
        ...(choice.mode ? { permission: choice.mode } : {}),
      },
    },
    extra: {
      workbarn_cron_chat: true,
      workspace: workspace ?? '',
      custom_workspace: Boolean(workspace),
      workbarn_engine: assistantRuntimeKey(choice.assistant),
      selected_mcp_server_ids: attached.filter((server) => server.builtin !== true).map((server) => server.id),
      selected_session_mcp_servers: attached.map(toSessionMcpServer),
      // Shown in the header when the agent does not report its model itself (Codex).
      ...(choice.model ? { current_model_id: choice.model } : {}),
      // Set by the start composer, e.g. Auto on and why it chose this agent.
      ...choice.extra,
    },
  };
}

/** What the page remembers on this computer: whether the chat is folded away, and the conversation it shows. */
export type CronChatState = { open: boolean; conversation: string | null };
const STATE_KEY = 'workbarn.cronChat';

export function readCronChat(): CronChatState {
  try {
    const parsed = JSON.parse(localStorage.getItem(STATE_KEY) ?? 'null') as Partial<CronChatState> | null;
    return {
      open: parsed?.open !== false,
      conversation: typeof parsed?.conversation === 'string' && parsed.conversation ? parsed.conversation : null,
    };
  } catch {
    return { open: true, conversation: null };
  }
}

export function writeCronChat(state: CronChatState): void {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(state));
  } catch {
    /* Storage unavailable: the chat is simply not remembered. */
  }
}
