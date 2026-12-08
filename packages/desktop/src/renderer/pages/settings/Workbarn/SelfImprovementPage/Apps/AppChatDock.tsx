import React, { useCallback, useContext, useMemo, useRef } from 'react';
import { Button, ConfigProvider, Message, Tooltip } from '@arco-design/web-react';
import { Close } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import useSWR, { useSWRConfig } from 'swr';
import { ipcBridge } from '@/common';
import type { AppChatContext, AppChatHandover, InstalledApp } from '@/common/platformTypes';
import { useManagedAgentRuntimeCatalog } from '@/renderer/hooks/agent/useManagedAgents';
import { toProjectMembers } from '@/renderer/components/workspace/projectMembers/projectTeam';
import { useAuth } from '@renderer/hooks/context/AuthContext';
import { startConversationTeam } from '@renderer/pages/team/groupChat/conversationTeam';
import { ensureBackendMcpCatalog } from '@/renderer/hooks/mcp/catalog';
import { emitter } from '@/renderer/utils/emitter';
import { saveFirstMessage } from '@renderer/pages/inbox/AssistantStart';
import EmbeddedChat, { type AssistantChoice } from '../EmbeddedChat';
import { platformRequest } from '../Workbench/workbenchModel';
import { appChatServers, appConversationRequest, appConversations, appFirstMessage } from './appChat';
import styles from './Apps.module.css';

/**
 * The app's 「项目对话」 panel: Workbarn's normal chat (start composer, `AcpChat`, 新对话, 历史) for conversations
 * about this app. They work in the app's folder with its project memory, its chat settings (connections, hidden
 * context, permission) and the agent and model chosen here. They belong to this app alone: the main sidebar does not
 * list them, and opening one elsewhere (a notification, search) brings it back here. 「添加成员」 turns one into a group
 * chat in place, as in the chat window; a conversation handed over to the app (e.g. from a chat panel the app used
 * to have) starts here the next time the panel opens. The start composer also offers "Auto" (Workbarn picks the
 * agent, model and effort of every message) and 「成员」 (two or more members start the conversation as a group chat).
 */
export default function AppChatDock({
  app,
  width,
  dragHandle,
  conversationId,
  onOpen,
  onClose,
}: {
  app: InstalledApp;
  width: number;
  dragHandle?: React.ReactNode;
  conversationId: string | null;
  onOpen: (id: string | null) => void;
  onClose: () => void;
}): React.ReactElement {
  const { t, i18n } = useTranslation();
  const catalogs = useManagedAgentRuntimeCatalog();
  const { mutate } = useSWRConfig();
  const { user } = useAuth();
  const panel = useRef<HTMLElement>(null);
  const config = useContext(ConfigProvider.ConfigContext);
  // The app is a native view drawn over the window: popups opened here stay inside the panel, never under the app.
  const popupContainer = useCallback((): HTMLElement => panel.current ?? document.body, []);
  // Teammates who join a conversation get the app's rules the first agent got with its first message.
  const { data: chatContext } = useSWR(['workbarn.appChatContext', app.id], () =>
    platformRequest<AppChatContext>('appChatContext', { id: app.id })
  );
  const handovers = useMemo(
    () => ({
      take: () => platformRequest<AppChatHandover[]>('appChatHandovers', { id: app.id }),
      done: (key: string) => platformRequest('appChatHandoverDone', { id: app.id, key }),
    }),
    [app.id]
  );

  const create = async (choice: AssistantChoice): Promise<string> => {
    const context = await platformRequest<AppChatContext>('appChatContext', { id: app.id });
    const { servers, missing } = appChatServers(
      context.mcp,
      context.mcp.length ? (await ensureBackendMcpCatalog()).userServers : []
    );
    if (missing.length) Message.warning(t('update.apps.chat.missingConnections', { names: missing.join(', ') }));
    if (context.missing.length)
      Message.warning(t('update.apps.chat.missingFiles', { files: context.missing.join(', ') }));
    const created = await ipcBridge.conversation.create.invoke(
      appConversationRequest({
        app,
        choice,
        context,
        servers,
        yoloId: catalogs.find((row) => row.id === choice.assistant.agent_id)?.yolo_id,
        locale: i18n.language,
        fallbackName: t('update.apps.chat.untitled', { name: app.name }),
      })
    );
    if (choice.team) {
      // A group chat from the start: the members join this conversation and the Leader gets the first message.
      const userId = user?.id ?? 'system_default_user';
      await startConversationTeam({
        conversation: created,
        userId,
        workspace: app.workspace,
        members: toProjectMembers(choice.team.members, choice.team.leaderSelectionId),
        message: choice.request,
        files: choice.files,
        context: context.context || undefined,
      });
      await mutate(`teams/${userId}`);
    } else saveFirstMessage(created.id, appFirstMessage(choice.request, context, choice.note), choice.files);
    // The shared conversation list knows about it (project of the window), though the sidebar does not show it.
    emitter.emit('chat.history.refresh');
    return created.id;
  };

  return (
    <aside ref={panel} className={styles.dock} style={{ width }} data-testid='app-chat-dock'>
      {dragHandle}
      <div className={styles.dockHeader}>
        <span className={styles.dockTitle}>{t('update.apps.chat.dock')}</span>
        <Tooltip content={t('update.apps.chat.hide')}>
          <Button
            size='mini'
            type='text'
            icon={<Close theme='outline' size='12' />}
            aria-label={t('update.apps.chat.hide')}
            onClick={onClose}
            data-testid='app-dock-close'
          />
        </Tooltip>
      </div>
      <ConfigProvider
        {...config}
        getPopupContainer={popupContainer}
        effectGlobalNotice={false}
        effectGlobalModal={false}
      >
        <div className={styles.dockBody}>
          <EmbeddedChat
            key={app.id}
            conversationId={conversationId}
            onOpen={onOpen}
            create={create}
            history={(all) => appConversations(all, app.id)}
            historyKey={`workbarn.appDock.history.${app.id}`}
            hint={t('update.apps.chat.startHint', { name: app.name })}
            placeholder={t('update.apps.chat.startPlaceholder')}
            // Before anything is picked, show the permission the app's registry entry asks for.
            defaultPermission={app.chat?.permission === 'auto' ? 'full' : 'agent'}
            testId='app-dock'
            teamChat={{ context: () => chatContext?.context || undefined }}
            handovers={handovers}
            withAuto
            withMembers
          />
        </div>
      </ConfigProvider>
    </aside>
  );
}
