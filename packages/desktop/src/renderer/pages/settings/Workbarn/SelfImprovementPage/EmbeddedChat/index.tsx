import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Message } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';
import { ipcBridge } from '@/common';
import type { TChatConversation } from '@/common/config/storage';
import type { AppChatHandover } from '@/common/platformTypes';
import { assistantRuntimeKey } from '@/common/types/agent/assistantTypes';
import { adoptAutoDecision, autoStartChoice } from '@/renderer/components/agentThread/autoAgent';
import AssistantStart, { type AssistantChoice } from '@renderer/pages/inbox/AssistantStart';
import { replyAgents } from '@renderer/pages/inbox/MailAiChat';
import { ConversationOpenContext } from '@/renderer/hooks/context/ConversationOpenContext';
import ChatHistoryMenu from './ChatHistoryMenu';
import EmbeddedConversation, { type EmbeddedConversationProps } from './EmbeddedConversation';

export { default as EmbeddedConversation, embeddedConversationKey } from './EmbeddedConversation';
export type { AssistantChoice };

export type EmbeddedChatProps = {
  /** The open conversation; null shows the start composer. The parent keeps it (e.g. remembered per app). */
  conversationId: string | null;
  onOpen: (id: string | null) => void;
  /** Creates the conversation for the first message (with any hidden context) and returns its id. */
  create: (choice: AssistantChoice) => Promise<string>;
  /** This chat's own conversations among all of the user's, newest first. */
  history: (all: TChatConversation[]) => TChatConversation[];
  /** SWR key of the history list (one per chat, e.g. per app). */
  historyKey: string;
  hint: string;
  placeholder: string;
  /** The permission shown before one is picked: the agent's own default, or its full-auto mode. */
  defaultPermission?: 'agent' | 'full';
  /** Root test id: `<testId>-chat`, `<testId>-history`, `<testId>-new`... */
  testId: string;
  /** Lets a conversation gain teammates (「添加成员」) and continue here as a group chat (see `EmbeddedConversation`). */
  teamChat?: EmbeddedConversationProps['teamChat'];
  /**
   * Conversations handed over to this chat from elsewhere. When the chat shows, each is started like one typed here
   * (its request is the first message) with the agent it names, and then reported done; the last one is opened.
   */
  handovers?: { take: () => Promise<AppChatHandover[]>; done: (key: string) => Promise<unknown> };
  /**
   * The start composer offers "Auto" first in its agent list: Auto picks the agent, model and effort of the first
   * message before the conversation is created, and of every later one (the conversation is an Auto conversation).
   */
  withAuto?: boolean;
  /** The start composer offers 「成员」: `create` gets the picked members (`choice.team`) and starts a group chat. */
  withMembers?: boolean;
  /** Shown in the start composer's header before 「历史」 (e.g. a project picker). */
  startExtra?: React.ReactNode;
};

/**
 * Workbarn's normal chat inside a page: a start composer (agent, model and effort, defaults from the CLI settings),
 * then the conversation in the same `AcpChat` as the chat window, with 「新对话」 and a 「历史」 list of this chat's
 * earlier conversations. Opening one from the history continues it. The template for every chat added to a page.
 */
export default function EmbeddedChat({
  conversationId,
  onOpen,
  create,
  history,
  historyKey,
  hint,
  placeholder,
  defaultPermission,
  testId,
  teamChat,
  handovers,
  withAuto,
  withMembers,
  startExtra,
}: EmbeddedChatProps): React.ReactElement {
  const { t } = useTranslation();
  const { data: assistants } = useSWR('assistants.list', () => ipcBridge.assistants.list.invoke());
  const agents = useMemo(() => replyAgents(assistants ?? []), [assistants]);
  const { data: rows, mutate: reloadHistory } = useSWR(historyKey, async () =>
    history((await ipcBridge.database.getUserConversations.invoke({ limit: 10000 }))?.items ?? [])
  );
  const [starting, setStarting] = useState(false);

  const start = async (choice: AssistantChoice): Promise<void> => {
    setStarting(true);
    try {
      if (choice.auto) {
        const picked = await autoStartChoice({
          agents,
          assistant: choice.assistant,
          text: choice.request,
          files: choice.files,
        });
        const id = await create({
          ...choice,
          assistant: picked.assistant,
          model: picked.model,
          thoughtLevel: picked.thoughtLevel,
          mode: undefined,
          extra: { ...choice.extra, ...picked.extra },
          note: picked.note,
        });
        void adoptAutoDecision(picked.decisionId, id);
        onOpen(id);
      } else onOpen(await create(choice));
      void reloadHistory();
    } catch (cause) {
      Message.error(t('update.embeddedChat.startFailed', { reason: (cause as Error).message }));
    } finally {
      setStarting(false);
    }
  };

  // Handed-over conversations start once per time the chat shows, as soon as the agents are known.
  const handedOver = useRef(false);
  useEffect(() => {
    if (!handovers || handedOver.current || !agents.length) return;
    handedOver.current = true;
    void (async () => {
      let opened: string | undefined;
      for (const item of (await handovers.take()) ?? []) {
        const named = agents.find((agent) => assistantRuntimeKey(agent) === item.engine);
        const assistant = named ?? agents[0];
        // A model or effort only means something to the agent it was chosen for.
        const settings = named ? { model: item.model, thoughtLevel: item.effort } : {};
        // One after the other: each is a conversation of its own, and the last one is the one shown.
        // oxlint-disable-next-line no-await-in-loop
        opened = await create({ assistant, request: item.request, files: [], ...settings });
        // oxlint-disable-next-line no-await-in-loop
        await handovers.done(item.key);
      }
      if (!opened) return;
      onOpen(opened);
      void reloadHistory();
    })().catch((cause: unknown) =>
      Message.error(t('update.embeddedChat.startFailed', { reason: (cause as Error).message }))
    );
  }, [handovers, agents, create, onOpen, reloadHistory, t]);

  const historyMenu = (
    <ChatHistoryMenu
      rows={rows ?? []}
      currentId={conversationId}
      label={t('update.embeddedChat.history')}
      hint={t('update.embeddedChat.historyHint')}
      emptyLabel={t('update.embeddedChat.historyEmpty')}
      testId={`${testId}-history`}
      onOpen={onOpen}
      onShow={() => void reloadHistory()}
    />
  );

  if (conversationId)
    return (
      <ConversationOpenContext.Provider value={onOpen}>
        <EmbeddedConversation
          id={conversationId}
          testId={`${testId}-chat`}
          newLabel={t('update.embeddedChat.newChat')}
          missingLabel={t('update.embeddedChat.missing')}
          onNew={() => onOpen(null)}
          actions={() => historyMenu}
          teamChat={teamChat}
        />
      </ConversationOpenContext.Provider>
    );
  return (
    <AssistantStart
      agents={agents}
      draftKey={`embedded.${testId}`}
      headerExtra={
        <>
          {startExtra}
          {historyMenu}
        </>
      }
      hint={hint}
      quick={[]}
      placeholder={placeholder}
      defaultPermission={defaultPermission}
      withAuto={withAuto}
      withMembers={withMembers}
      starting={starting}
      onStart={(choice) => void start(choice)}
    />
  );
}
