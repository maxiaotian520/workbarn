import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Select } from '@arco-design/web-react';
import { Down, Up } from '@icon-park/react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { useSWRConfig } from 'swr';
import { ipcBridge } from '@/common';
import { resolveLocaleKey } from '@/common/utils';
import { toProjectMembers } from '@/renderer/components/workspace/projectMembers/projectTeam';
import { useSidebarProjects } from '@/renderer/components/workspace/useSidebarProjects';
import { buildEditedInput } from '@/renderer/hooks/editResend/editedTurns';
import { ensureBackendMcpCatalog } from '@/renderer/hooks/mcp/catalog';
import { emitter } from '@/renderer/utils/emitter';
import { useAuth } from '@renderer/hooks/context/AuthContext';
import { getCurrentCronTimeZone } from '@renderer/pages/cron/cronUtils';
import { resolveGuidAssistantDefaults } from '@renderer/pages/guid/utils/assistantDefaults';
import { saveFirstMessage } from '@renderer/pages/inbox/AssistantStart';
import EmbeddedChat, { type AssistantChoice } from '@renderer/pages/settings/Workbarn/SelfImprovementPage/EmbeddedChat';
import { conversationTitle } from '@renderer/pages/settings/Workbarn/SelfImprovementPage/Workbench/workbenchModel';
import { startConversationTeam } from '@renderer/pages/team/groupChat/conversationTeam';
import { cronChatContext, cronConversationRequest, cronConversations, type CronChatState } from './cronChat';
import styles from './CronChat.module.css';

/**
 * The general conversation of the scheduled tasks page, under the task list: Workbarn's normal chat (agent, model,
 * effort, Auto, members, attachments, voice, history) in which the user creates and manages tasks by saying so. One
 * conversation can create any number of tasks; each task runs in conversations of its own (see `cronChatContext`).
 * These conversations live here, not in the sidebar.
 */
export default function CronChat({
  state,
  onChange,
  focusKey,
}: {
  state: CronChatState;
  onChange: (state: CronChatState) => void;
  /** Changes whenever the input should take the cursor (「通过对话创建」). */
  focusKey: number;
}): React.ReactElement {
  const { t, i18n } = useTranslation();
  const { mutate } = useSWRConfig();
  const { user } = useAuth();
  const panel = useRef<HTMLElement>(null);
  const projects = useSidebarProjects();
  const [workspace, setWorkspace] = useState<string | undefined>(undefined);
  const project = projects.find((row) => row.workspace === workspace);
  const options = useMemo(() => projects.map((row) => ({ label: row.displayName, value: row.workspace })), [projects]);

  useEffect(() => {
    if (!focusKey) return undefined;
    // The input appears with the agent list, which may still be loading: look for it briefly.
    let tries = 0;
    const timer = setInterval(() => {
      const field = panel.current?.querySelector('textarea');
      field?.focus();
      if (field || ++tries > 20) clearInterval(timer);
    }, 50);
    return () => clearInterval(timer);
  }, [focusKey]);

  const create = async (choice: AssistantChoice): Promise<string> => {
    const locale = resolveLocaleKey(i18n.language);
    const [detail, catalog] = await Promise.all([
      ipcBridge.assistants.get.invoke({ id: choice.assistant.id, locale }),
      ensureBackendMcpCatalog(),
    ]);
    const context = [
      cronChatContext({
        choice,
        timeZone: getCurrentCronTimeZone(),
        // A private project stays out of other conversations unless the user picks it here.
        projects: projects
          .filter((row) => !row.private)
          .map((row) => ({ name: row.displayName, workspace: row.workspace })),
        project: project && { name: project.displayName, workspace: project.workspace },
      }),
      choice.note,
    ]
      .filter(Boolean)
      .join('\n\n');
    const created = await ipcBridge.conversation.create.invoke(
      cronConversationRequest({
        choice,
        name: conversationTitle(choice.request) || t('cron.page.chat.title'),
        locale,
        workspace: project?.workspace,
        defaults: resolveGuidAssistantDefaults(detail),
        servers: catalog.allServers,
      })
    );
    if (choice.team) {
      // A group chat from the start: the members join this conversation and the Leader gets the first message.
      const userId = user?.id ?? 'system_default_user';
      await startConversationTeam({
        conversation: created,
        userId,
        workspace: project?.workspace ?? '',
        members: toProjectMembers(choice.team.members, choice.team.leaderSelectionId),
        message: choice.request,
        files: choice.files,
        context,
      });
      await mutate(`teams/${userId}`);
    } else saveFirstMessage(created.id, buildEditedInput(choice.request, context), choice.files);
    emitter.emit('chat.history.refresh');
    return created.id;
  };

  return (
    <section
      ref={panel}
      className={classNames(styles.panel, state.open && (state.conversation ? styles.talking : styles.start))}
      data-testid='cron-chat-panel'
    >
      <div className={styles.inner}>
        <div className={styles.head}>
          <span className={styles.title}>{t('cron.page.chat.title')}</span>
          <Button
            size='mini'
            type='text'
            icon={state.open ? <Down theme='outline' size='14' /> : <Up theme='outline' size='14' />}
            onClick={() => onChange({ ...state, open: !state.open })}
            data-testid='cron-chat-toggle'
          >
            {t(state.open ? 'cron.page.chat.collapse' : 'cron.page.chat.expand')}
          </Button>
        </div>
        {state.open && (
          <div className={styles.body}>
            <EmbeddedChat
              conversationId={state.conversation}
              onOpen={(conversation) => onChange({ open: true, conversation })}
              create={create}
              history={cronConversations}
              historyKey='workbarn.cronChat.history'
              hint={t('cron.page.chat.hint')}
              placeholder={t('cron.page.chat.placeholder')}
              testId='cron-chat'
              teamChat={{}}
              startExtra={
                <Select
                  size='small'
                  className='w-150px'
                  allowClear
                  showSearch
                  placeholder={t('cron.page.chat.project')}
                  value={project?.workspace}
                  onChange={(value?: string) => setWorkspace(value)}
                  options={options}
                  filterOption={(input, option) =>
                    String((option as React.ReactElement<{ children?: React.ReactNode }>).props.children)
                      .toLowerCase()
                      .includes(input.toLowerCase())
                  }
                  data-testid='cron-chat-project'
                />
              }
              withAuto
              withMembers
            />
          </div>
        )}
      </div>
    </section>
  );
}
