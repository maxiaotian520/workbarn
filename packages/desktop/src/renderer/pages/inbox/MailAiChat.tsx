import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Message, Spin, Tooltip } from '@arco-design/web-react';
import { Send } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import useSWR, { useSWRConfig } from 'swr';
import { ipcBridge } from '@/common';
import type { TChatConversation } from '@/common/config/storage';
import type { InboxAccount, InboxMessageDetail } from '@/common/platformTypes';
import { partsToHandOver, TEMP_PART_KEY } from '@/common/chat/agentHandOff';
import type { ChatFileRef } from '@/common/types/chatFile';
import { assistantRuntimeKey, type Assistant } from '@/common/types/agent/assistantTypes';
import AcpModelSelector from '@/renderer/components/agent/AcpModelSelector';
import NextAgentSettings, { type HandOffSettings } from '@/renderer/components/agentThread/NextAgentSettings';
import AutoReasonTag from '@/renderer/components/agentThread/AutoReasonTag';
import {
  AUTO_AGENT_ID,
  adoptAutoDecision,
  autoSendOr,
  restartOf,
  type HandOffChoice,
} from '@/renderer/components/agentThread/autoAgent';
import { isThreadContinuation, threadPartIds } from '@/renderer/components/agentThread/agentThread';
import useThreadAuto from '@/renderer/components/agentThread/useThreadAuto';
import { messageText } from '@renderer/hooks/editResend/useEditResend';
import AcpChat from '@renderer/pages/conversation/platforms/acp/AcpChat';
import { useActiveLease } from '@renderer/pages/conversation/hooks/useActiveLease';
import { getConversationOrNull } from '@renderer/pages/conversation/utils/conversationCache';
import { buildMailPrompt, inboxContext, mailChatName, SEND_FENCE, type MailKind } from '@/common/chat/mailPrompt';
import { ensureBackendMcpCatalog, toSessionMcpServer } from '@/renderer/hooks/mcp/catalog';
import { TempChatContext } from '@renderer/pages/conversation/components/TempChatSwitch';
import useTempChat, { type TempChat } from '@renderer/pages/conversation/hooks/useTempChat';
import { StrongSearchRootContext } from '@renderer/pages/conversation/components/StrongSearchSwitch';
import AssistantStart, { resolveStartChoice, saveFirstMessage, type AssistantChoice } from './AssistantStart';
import {
  AgentSwitch,
  inboxBrowserServer,
  inboxConnections,
  ownerOf,
  partOf,
  threadPages,
  threadTranscript,
  ThreadTimeline,
  useHandOffSettings,
  type Part,
} from './InboxAssistant';
import { useInbox } from './useInbox';
import { fencedBlocks, latestReply, sendMailReply } from './mailSend';
import { ConversationOpenContext } from '@/renderer/hooks/context/ConversationOpenContext';
import styles from './Inbox.module.css';

export { buildMailPrompt, mailChatName, type MailKind };

/**
 * Message key → the conversations about it (kept on this computer). Each backend conversation belongs to one agent, so
 * switching agents continues in a new one: the value lists them in order (an earlier format stored one id).
 */
const CHATS_KEY = 'workbarn.inbox.chats';
/** Conversation id → the ```send blocks already acted on, so none is sent twice. */
const HANDLED_KEY = 'workbarn.inbox.sendHandled';
/** How often a running mail conversation is checked for a reply the user told the agent to send. */
const WATCH_MS = 3000;

const readMap = <T,>(key: string): Record<string, T> => {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, T>) : {};
  } catch {
    return {};
  }
};
const writeMap = <T,>(key: string, map: Record<string, T>): void => {
  try {
    localStorage.setItem(key, JSON.stringify(map));
  } catch {
    /* Storage unavailable: kept for this session only. */
  }
};
/** The conversations about one message, oldest first (empty: none yet). */
export const parseMailThread = (value: unknown): string[] => {
  if (typeof value === 'string') return value ? [value] : [];
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && Boolean(id)) : [];
};
export const readChat = (key: string): string[] => parseMailThread(readMap<unknown>(CHATS_KEY)[key]);
export const writeChat = (key: string, thread: string[]): void => {
  const chats = readMap<unknown>(CHATS_KEY);
  if (thread.length) chats[key] = thread;
  else delete chats[key];
  writeMap(CHATS_KEY, chats);
};

/**
 * The conversation about a message, also when it was started or continued on the phone: that is only known from the
 * conversations themselves. What this computer remembers comes first.
 */
export function mailThread(
  key: string,
  remembered: string[],
  rows: Array<Pick<TChatConversation, 'id' | 'extra' | 'modified_at' | 'created_at'>>
): string[] {
  const about = (row: (typeof rows)[number]): boolean =>
    (row.extra as { workbarn_inbox?: string } | undefined)?.workbarn_inbox === key && !isThreadContinuation(row);
  const root = remembered.length
    ? rows.find((row) => row.id === remembered[0])
    : rows
        .filter(about)
        .toSorted((a, b) => (b.modified_at || b.created_at || 0) - (a.modified_at || a.created_at || 0))[0];
  return root ? [...new Set([...remembered, ...threadPartIds(root)])] : remembered;
}
/** Looks the conversation about a message up and remembers it here. */
export async function findChat(key: string): Promise<string[]> {
  const remembered = readChat(key);
  const page = await ipcBridge.database.getUserConversations.invoke({ limit: 10000 }).catch((): null => null);
  const thread = mailThread(key, remembered, page?.items ?? []);
  if (thread.length > remembered.length) writeChat(key, thread);
  return thread;
}

/**
 * The agents installed on this computer that can work on messages (Claude Code, Codex, Gemini, Qwen, each login of
 * them...): the app's own entries for its CLI agents, enabled and not missing.
 */
export const replyAgents = (assistants: Assistant[]): Assistant[] =>
  assistants.filter(
    (row) =>
      row.source === 'generated' &&
      row.enabled &&
      // CLI agents (ACP) only: Workbarn CLI and gateways have no backend name and no mail tools of their own.
      Boolean(row.agent?.acp_backend) &&
      row.agent_status !== 'missing'
  );

type AgentAnswer = { id: string; text: string };

/** The agent's text answers in a conversation, oldest first. */
export async function agentAnswers(conversationId: string): Promise<AgentAnswer[]> {
  const page = await ipcBridge.database.getConversationMessages.invoke({ conversation_id: conversationId, limit: 50 });
  return page.items
    .filter((row) => row.position === 'left' && row.type === 'text')
    .toSorted((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0))
    .map((row) => ({ id: String(row.id), text: messageText(row) ?? '' }))
    .filter((row) => row.text);
}

/** ```send blocks not acted on yet, each with a stable id (message id + position). */
export function newSendRequests(answers: AgentAnswer[], handled: string[]): Array<{ id: string; body: string }> {
  const done = new Set(handled);
  return answers.flatMap((answer) =>
    fencedBlocks(answer.text, SEND_FENCE)
      .map((body, index) => ({ id: `${answer.id}#${index}`, body }))
      .filter((request) => !done.has(request.id))
  );
}

/**
 * The ```send blocks in `answers` nobody acted on yet, marked as handled at once: whichever window sees a block first
 * (the Messages page or the desk assistant) is the only one that acts on it.
 */
export function claimSendRequests(conversationId: string, answers: AgentAnswer[]): Array<{ id: string; body: string }> {
  const handled = readMap<string[]>(HANDLED_KEY);
  const pending = newSendRequests(answers, handled[conversationId] ?? []);
  if (!pending.length) return pending;
  handled[conversationId] = [...(handled[conversationId] ?? []), ...pending.map((request) => request.id)];
  writeMap(HANDLED_KEY, handled);
  return pending;
}

/**
 * A new conversation about one message for `assistant`, with every message connection; returns its id. The caller
 * sends the first message (see `buildMailPrompt`).
 */
export async function createMailConversation({
  messageKey,
  name,
  locale,
  assistant,
  accounts,
  options,
}: {
  messageKey: string;
  name: string;
  locale: string;
  assistant: Assistant;
  accounts: InboxAccount[];
  options: { model?: string; thoughtLevel?: string; mode?: string; root?: string; extra?: Record<string, unknown> };
}): Promise<string> {
  // The same reach as the Messages assistant: every mailbox, Teams and WhatsApp connection (each keeps its own
  // protection: sending asks in a Windows dialog, destructive tools stay blocked). Shared memory is added by the
  // main process for every conversation.
  const { userServers, builtinServers = [] } = await ensureBackendMcpCatalog();
  const servers = inboxConnections(accounts, userServers);
  const ids = servers.map((server) => server.id);
  // The built-in browser shown on the Messages page, so the agent does not open an outside window.
  const browser = inboxBrowserServer(userServers, builtinServers);
  const created = await ipcBridge.conversation.create.invoke({
    name,
    assistant: {
      id: assistant.id,
      locale,
      conversation_overrides: {
        mcp_ids: [...ids, ...browser.map((server) => server.id)],
        model: options.model,
        thought_level: options.thoughtLevel,
        ...(options.mode ? { permission: options.mode } : {}),
      },
    },
    // `workbarn_inbox` keeps it out of the sidebar list; no workspace is given, so no project is registered.
    extra: {
      workbarn_inbox: messageKey,
      ...(options.root ? { workbarn_thread: options.root } : {}),
      workbarn_engine: assistantRuntimeKey(assistant),
      selected_mcp_server_ids: ids,
      selected_session_mcp_servers: [...servers, ...browser].map(toSessionMcpServer),
      ...(options.model ? { current_model_id: options.model } : {}),
      ...options.extra,
    },
  });
  return created.id;
}

/** How long after a send the open message is read again, so the reply shows up (the mailbox may lag a little). */
const REREAD_MS = [0, 4000, 12000];

/**
 * Sends one reply through the mailbox and reports the outcome. `byUser`: the user's own click (typed text, or the
 * draft they were shown) sends directly; a reply the agent handed over asks in the Windows dialog first. After a send
 * the open message is read again so the reply appears in it.
 */
function useMailSender(messageKey: string): {
  sending: boolean;
  send: (body: string, byUser?: boolean) => Promise<boolean>;
} {
  const { t } = useTranslation();
  const { mutate } = useSWRConfig();
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const send = useCallback(
    async (body: string, byUser = false): Promise<boolean> => {
      if (busy.current) return false;
      busy.current = true;
      setSending(true);
      const waiting = Message.loading({
        content: t(byUser ? 'update.inbox.sendingNow' : 'update.inbox.confirmInWindows'),
        duration: 0,
      });
      try {
        const outcome = await sendMailReply(messageKey, body, byUser);
        if (outcome.sent) {
          Message.success(t('update.inbox.sent'));
          for (const delay of REREAD_MS)
            setTimeout(() => void mutate(['inbox.read', messageKey]).catch((): undefined => undefined), delay);
        } else Message.warning(t('update.inbox.notSent', { reason: outcome.message }));
        return outcome.sent;
      } catch (error) {
        Message.error(
          t('update.inbox.draftFailed', { reason: error instanceof Error ? error.message : String(error) })
        );
        return false;
      } finally {
        waiting();
        busy.current = false;
        setSending(false);
      }
    },
    [messageKey, t]
  );
  return { sending, send };
}

function MailChatSurface({
  parts,
  agents,
  chosen,
  onChoose,
  onHandOff,
  messageKey,
  nextSettings,
  onNextSettings,
  auto,
  autoSend,
  prepareAuto,
  temp,
  onRestart,
}: {
  parts: Part[];
  agents: Assistant[];
  /** The agent for the next message: the last part's own, or another one the user picked. */
  chosen: Assistant | undefined;
  onChoose: (assistantId: string) => void;
  /** Continues the conversation with `chosen`, starting with `input`. */
  onHandOff: (assistant: Assistant, input: string) => Promise<void>;
  messageKey: string;
  /** Model and effort picked for the next agent (undefined: its defaults). */
  nextSettings: HandOffSettings | undefined;
  onNextSettings: (settings: HandOffSettings) => void;
  /** Auto picks the agent of every message (see `useThreadAuto`). */
  auto: boolean;
  autoSend: (payload: { input: string; files: ChatFileRef[] }) => Promise<boolean | string>;
  /** The send box draft changed: Auto prepares its decision in the background. */
  prepareAuto?: (draft: string) => void;
  /** 「临时聊天」 of this conversation. */
  temp: TempChat;
  /** Set after it was switched: the next message goes on with the same agent in a new part. */
  onRestart?: (payload: { input: string; files: ChatFileRef[] }) => Promise<void>;
}): React.ReactElement {
  const { t } = useTranslation();
  const last = parts[parts.length - 1];
  const conversation = last.conversation;
  useActiveLease({ type: 'conversation', id: conversation.id });
  const extra = conversation.extra as { current_model_id?: string; workspace?: string };
  const backend = last.backend;
  const lastOwner = ownerOf(agents, last);
  const next = !auto && chosen && chosen.id !== lastOwner?.id ? chosen : undefined;
  const { sending, send } = useMailSender(messageKey);
  const root = parts[0].conversation;
  const strongSearchSlot = useMemo(() => ({ root, testId: 'inbox-ai-strong-search' }), [root]);
  const { on: tempOn, setOn: setTempOn } = temp;
  const tempChatSlot = useMemo(
    () => (lastOwner ? { on: tempOn, setOn: setTempOn, testId: 'inbox-ai-temp-chat' } : null),
    [lastOwner, tempOn, setTempOn]
  );

  // The agent hands over a reply to send in a ```send block once the user tells it to; act on each block once.
  useEffect(() => {
    let stopped = false;
    let first = true;
    const check = async (): Promise<void> => {
      const answers = await agentAnswers(conversation.id).catch((): AgentAnswer[] => []);
      if (stopped) return;
      const pending = claimSendRequests(conversation.id, answers);
      if (!pending.length) return;
      // Blocks already there when the conversation is opened again were handled (or declined) back then.
      if (first) return;
      const latest = pending.at(-1);
      if (latest) await send(latest.body);
    };
    void check().finally(() => {
      first = false;
    });
    const timer = setInterval(() => void check(), WATCH_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [conversation.id, send]);

  const sendLatestDraft = async (): Promise<void> => {
    const reply = latestReply((await agentAnswers(conversation.id)).map((row) => row.text));
    if (!reply) {
      Message.info(t('update.inbox.noAiReply'));
      return;
    }
    await send(reply, true);
  };

  return (
    <div className={styles.aiChat} data-testid='inbox-ai-chat'>
      <div className={styles.aiChatHeader}>
        {agents.length > 0 ? (
          <>
            <AgentSwitch agents={agents} value={auto ? AUTO_AGENT_ID : (chosen ?? lastOwner)?.id} onChange={onChoose} />
            <AutoReasonTag parts={parts} active={auto} testId='inbox-ai-auto-tag' />
          </>
        ) : (
          <span className={styles.agentName} data-testid='inbox-ai-name'>
            {last.name}
          </span>
        )}
        {next ? (
          <NextAgentSettings
            key={next.id}
            assistant={next}
            value={nextSettings}
            onChange={onNextSettings}
            hint={t('update.inbox.nextAgent', { name: next.name })}
            testId='inbox-ai-next'
          />
        ) : (
          <AcpModelSelector
            conversation_id={conversation.id}
            backend={backend}
            initialModelId={extra.current_model_id}
          />
        )}
        <Tooltip content={t('update.inbox.sendDraftHint')}>
          {/* Right-aligned, also when it wraps to a line of its own. */}
          <Button
            className='ml-auto'
            size='small'
            icon={<Send theme='outline' size='12' />}
            loading={sending}
            onClick={() => void sendLatestDraft()}
            data-testid='inbox-send-ai-draft'
          >
            {t('update.inbox.sendAiDraft')}
          </Button>
        </Tooltip>
      </div>
      <div className={styles.aiChatBody}>
        {/* 「强力搜索」 and 「临时聊天」 sit in the send box, as in the chat window. */}
        <StrongSearchRootContext.Provider value={strongSearchSlot}>
          <TempChatContext.Provider value={tempChatSlot}>
            <AcpChat
              key={conversation.id}
              conversation_id={conversation.id}
              workspace={extra.workspace}
              backend={backend}
              messageSlot={parts.length > 1 ? <ThreadTimeline parts={parts} /> : undefined}
              teamSendMessage={next ? ({ input }) => onHandOff(next, input) : auto ? undefined : onRestart}
              beforeSend={auto ? autoSend : undefined}
              onDraftChange={auto ? prepareAuto : undefined}
              sendBoxExtra={(input, clear) => (
                <Tooltip content={t('update.inbox.sendTypedHint')}>
                  <Button
                    size='mini'
                    type='secondary'
                    icon={<Send theme='outline' size='12' />}
                    disabled={!input.trim() || sending}
                    onClick={() => void send(input.trim(), true).then((sent) => sent && clear())}
                    data-testid='inbox-send-typed'
                  >
                    {t('update.inbox.sendTyped')}
                  </Button>
                </Tooltip>
              )}
            />
          </TempChatContext.Provider>
        </StrongSearchRootContext.Provider>
      </div>
    </div>
  );
}

/**
 * The mail assistant for one message: a conversation like any chat (model picker, history, voice input), kept out of
 * the sidebar. The user asks for summaries and drafts, tells it to send, or sends their own text; sending always goes
 * through Workbarn and the mailbox's Windows confirmation. The agent itself has no mail tools.
 */
export default function MailAiChat({
  detail,
  kind = 'email',
}: {
  detail: InboxMessageDetail;
  kind?: MailKind;
}): React.ReactElement {
  const { t, i18n } = useTranslation();
  const [thread, setThread] = useState<string[]>(() => readChat(detail.key));
  /** The agent the user picked for the next message (undefined: the last part's own). */
  const [agentId, setAgentId] = useState<string | undefined>();
  /** Model and effort picked for that agent; another agent starts from its own defaults. */
  const [nextSettings, setNextSettings] = useState<HandOffSettings | undefined>(undefined);
  const chooseAgent = (id: string | undefined): void => {
    setAgentId(id);
    setNextSettings(undefined);
  };
  const { data: assistants } = useSWR('assistants.list', () => ipcBridge.assistants.list.invoke());
  const agents = useMemo(() => replyAgents(assistants ?? []), [assistants]);
  const [starting, setStarting] = useState(false);
  // Every connected source, so the agent can look beyond this one message.
  const { data: inbox } = useInbox();
  const accounts = inbox?.accounts ?? [];
  const inboxMessages = inbox?.messages ?? [];

  useEffect(() => {
    let left = false;
    const known = readChat(detail.key);
    setThread(known);
    chooseAgent(undefined);
    void findChat(detail.key).then((found) => {
      if (!left && found.length > known.length) setThread(found);
    });
    return () => {
      left = true;
    };
  }, [detail.key]);
  const {
    data: parts,
    isLoading,
    mutate: reloadParts,
  } = useSWR(thread.length ? ['inbox.chat', ...thread] : null, async () => {
    const found = await Promise.all(thread.map((id) => getConversationOrNull(id)));
    // Deleted elsewhere: what is left still reads in order; without its first part it starts over.
    if (!found[0]) {
      writeChat(detail.key, []);
      setThread([]);
      return [];
    }
    return found.filter((row): row is TChatConversation => Boolean(row)).map(partOf);
  });
  const setChat = (next: string[]): void => {
    writeChat(detail.key, next);
    setThread(next);
  };

  const { send } = useMailSender(detail.key);
  const handOffSettings = useHandOffSettings();
  const temp = useTempChat(parts?.[0]?.conversation);

  /** A new conversation about this message for `assistant`, with every message connection, opened with `input`. */
  const createPart = async (
    assistant: Assistant,
    input: string,
    options: {
      model?: string;
      thoughtLevel?: string;
      mode?: string;
      files?: ChatFileRef[];
      root?: string;
      extra?: Record<string, unknown>;
    }
  ): Promise<string> => {
    const id = await createMailConversation({
      messageKey: detail.key,
      name: mailChatName(t('update.inbox.chatName'), detail),
      locale: i18n.language,
      assistant,
      accounts,
      options,
    });
    saveFirstMessage(id, input, options.files);
    return id;
  };

  /** The chosen agent takes over: it gets the message and the conversation so far (hidden) with the user's message. */
  const handOff = async (assistant: Assistant, input: string, auto?: HandOffChoice): Promise<void> => {
    if (!parts?.length) return;
    const handed = partsToHandOver(parts, temp.on, (part) => part.conversation);
    const said = handed.length ? threadTranscript(await threadPages(handed)) : '';
    const { model, thoughtLevel } = auto?.settings ?? nextSettings ?? (await handOffSettings(assistant));
    const access = [inboxContext(accounts, inboxMessages), said].filter(Boolean).join('\n\n');
    const id = await createPart(assistant, buildMailPrompt(detail, input, kind, access), {
      model,
      thoughtLevel,
      root: parts[0].id,
      mode: auto?.mode,
      files: auto?.files,
      extra: { ...(temp.on ? { [TEMP_PART_KEY]: true } : {}), ...auto?.extra },
    });
    setChat([...thread, id]);
    // Kept with the conversation too, so it is the same one on the phone.
    await ipcBridge.conversation.update
      .invoke({
        id: parts[0].id,
        updates: { extra: { workbarn_thread_parts: [...thread.slice(1), id] } },
        merge_extra: true,
      } as Parameters<typeof ipcBridge.conversation.update.invoke>[0])
      .catch((): undefined => undefined);
    chooseAgent(undefined);
  };
  // Auto (picked in the switcher): before each message, the agent, model and effort that suit it.
  const autoThread = useThreadAuto({
    root: parts?.[0]?.conversation,
    parts: parts?.length ? parts : undefined,
    agents,
    handOff: (target, { input, files, settings, extra }) => handOff(target, input, { files, settings, extra }),
    onNoted: () => void reloadParts(),
  });
  const restart = restartOf(parts, agents, temp.on, handOff);
  const pickAgent = (id: string): void => {
    if (id === AUTO_AGENT_ID) {
      if (!autoThread.auto) autoThread.setAuto(true);
      chooseAgent(undefined);
      return;
    }
    // A concrete agent turns Auto off.
    if (autoThread.auto) autoThread.setAuto(false);
    chooseAgent(id);
  };

  const start = async (picked: AssistantChoice): Promise<void> => {
    setStarting(true);
    try {
      // "Auto": the agent, model and effort Auto picks for the first message; the conversation stays on Auto.
      const { choice, decisionId } = await resolveStartChoice(picked, agents);
      const { assistant, request: text, model, thoughtLevel, mode, files, extra, note } = choice;
      const access = [inboxContext(accounts, inboxMessages), note].filter(Boolean).join('\n\n');
      const prompt = buildMailPrompt(detail, text, kind, access);
      const id = await createPart(assistant, prompt, { model, thoughtLevel, mode, files, extra });
      if (decisionId) void adoptAutoDecision(decisionId, id);
      setChat([id]);
      chooseAgent(undefined);
    } catch (error) {
      Message.error(t('update.inbox.aiFailed', { reason: error instanceof Error ? error.message : String(error) }));
    } finally {
      setStarting(false);
    }
  };

  if (thread.length && (isLoading || parts === undefined)) return <Spin className='w-full py-24px' />;
  if (parts?.length)
    return (
      // A re-run of an edited message or a fork opens here, not on the main conversation page.
      <ConversationOpenContext.Provider value={(id) => setChat([id])}>
        <MailChatSurface
          parts={parts}
          agents={agents}
          chosen={agents.find((row) => row.id === agentId)}
          onChoose={pickAgent}
          onHandOff={handOff}
          messageKey={detail.key}
          nextSettings={nextSettings}
          onNextSettings={setNextSettings}
          auto={autoThread.auto}
          autoSend={autoSendOr(autoThread.autoSend, restart)}
          prepareAuto={autoThread.prepareAuto}
          temp={temp}
          onRestart={restart}
        />
      </ConversationOpenContext.Provider>
    );

  return (
    <AssistantStart
      agents={agents}
      draftKey={`inbox.mail.${detail.key}`}
      withAuto
      hint={t('update.inbox.aiHint')}
      quick={[t('update.inbox.quickSummary'), t('update.inbox.quickDraft')]}
      placeholder={t('update.inbox.aiRequestPlaceholder')}
      starting={starting}
      onStart={(choice) => void start(choice)}
      onDirectSend={(text) => send(text, true)}
    />
  );
}
