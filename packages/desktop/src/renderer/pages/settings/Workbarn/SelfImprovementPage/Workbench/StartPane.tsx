import React, { useMemo, useState } from 'react';
import { Message, Select } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import useSWR, { useSWRConfig } from 'swr';
import { ipcBridge } from '@/common';
import type { ImprovementCategory, ImprovementInfo } from '@/common/platformTypes';
import { assistantRuntimeKey } from '@/common/types/agent/assistantTypes';
import { buildEditedInput } from '@/renderer/hooks/editResend/editedTurns';
import { useManagedAgentRuntimeCatalog } from '@/renderer/hooks/agent/useManagedAgents';
import { adoptAutoDecision } from '@/renderer/components/agentThread/autoAgent';
import { toProjectMembers } from '@/renderer/components/workspace/projectMembers/projectTeam';
import { useAuth } from '@renderer/hooks/context/AuthContext';
import AssistantStart, {
  resolveStartChoice,
  saveFirstMessage,
  type AssistantChoice,
} from '@renderer/pages/inbox/AssistantStart';
import { replyAgents } from '@renderer/pages/inbox/MailAiChat';
import { startConversationTeam } from '@renderer/pages/team/groupChat/conversationTeam';
import AddCategoryButton from './AddCategoryButton';
import { categoryLabel, conversationTitle, improvementContext, platformRequest } from './workbenchModel';
import styles from './Workbench.module.css';

/**
 * A new improvement conversation: agent, model and effort as in the outside chat, plus the directory category. It runs
 * in the platform root with the agent's full-permission mode; a source checkpoint is taken before the first message.
 * As on the new-chat page it also offers "Auto" (Workbarn picks the agent, model and effort of every message) and
 * 「成员」 (two or more members start it as a group chat, shown in place).
 */
export default function StartPane({
  info,
  categories,
  categoryId,
  onCategoryChange,
  onAddCategory,
  initialRequest,
  onCreated,
}: {
  info: ImprovementInfo | undefined;
  categories: ImprovementCategory[];
  categoryId: string;
  onCategoryChange: (id: string) => void;
  onAddCategory: (name: string) => Promise<ImprovementCategory>;
  initialRequest?: string;
  onCreated: (conversationId: string) => void;
}): React.ReactElement {
  const { t, i18n } = useTranslation();
  const { data: assistants } = useSWR('assistants.list', () => ipcBridge.assistants.list.invoke());
  const agents = useMemo(() => replyAgents(assistants ?? []), [assistants]);
  const catalogs = useManagedAgentRuntimeCatalog();
  const { user } = useAuth();
  const { mutate } = useSWRConfig();
  const [starting, setStarting] = useState(false);
  const category = categories.find((row) => row.id === categoryId) ?? categories[0];

  const start = async (picked: AssistantChoice): Promise<void> => {
    if (!info || !category) {
      Message.error(t('update.workbench.notReady'));
      return;
    }
    setStarting(true);
    try {
      const { choice, decisionId } = await resolveStartChoice(picked, agents);
      const { assistant, request, model, thoughtLevel, mode, files, extra, note, team } = choice;
      // Full permissions by default, like a terminal session (the agent's own auto-approve mode); the picker can change it.
      const permission = mode || catalogs.find((row) => row.id === assistant.agent_id)?.yolo_id || 'yolo';
      const created = await ipcBridge.conversation.create.invoke({
        name: conversationTitle(request) || t('update.workbench.newChat'),
        assistant: {
          id: assistant.id,
          locale: i18n.language,
          conversation_overrides: { model, thought_level: thoughtLevel, permission },
        },
        extra: {
          workspace: info.root,
          workbarn_improvement: category.id,
          workbarn_engine: assistantRuntimeKey(assistant),
          ...(model ? { current_model_id: model } : {}),
          // Set by the start composer, e.g. 「强力搜索」 on, or Auto on and why it chose this agent.
          ...extra,
        },
      });
      try {
        await platformRequest('improvementCheckpoint', { conversationId: created.id, categoryId: category.id });
      } catch (cause) {
        Message.warning(t('update.workbench.checkpointFailed', { reason: (cause as Error).message }));
      }
      if (decisionId) void adoptAutoDecision(decisionId, created.id);
      const context = improvementContext(info, categoryLabel(category, t));
      if (team) {
        // A group chat from the start: the members join this conversation and the Leader gets the first message.
        const userId = user?.id ?? 'system_default_user';
        await startConversationTeam({
          conversation: created,
          userId,
          workspace: info.root,
          members: toProjectMembers(team.members, team.leaderSelectionId),
          message: request,
          files,
          context,
        });
        await mutate(`teams/${userId}`);
      } else {
        const hidden = [context, note].filter(Boolean).join('\n\n');
        saveFirstMessage(created.id, buildEditedInput(request, hidden), files);
      }
      onCreated(created.id);
    } catch (cause) {
      Message.error(t('update.workbench.startFailed', { reason: (cause as Error).message }));
    } finally {
      setStarting(false);
    }
  };

  const categoryControls = (
    <span className={styles.categoryPicker}>
      <Select
        size='small'
        className={styles.categorySelect}
        value={category?.id}
        onChange={onCategoryChange}
        options={categories.map((row) => ({ label: categoryLabel(row, t), value: row.id }))}
        placeholder={t('update.workbench.category')}
        data-testid='workbench-start-category'
      />
      <AddCategoryButton
        categories={categories}
        onAdd={onAddCategory}
        onAdded={(added) => onCategoryChange(added.id)}
        testId='workbench-start-add-category'
      />
    </span>
  );

  return (
    <AssistantStart
      agents={agents}
      draftKey='workbench.start'
      headerExtra={categoryControls}
      hint={t('update.workbench.startHint')}
      quick={[]}
      placeholder={t('update.workbench.startPlaceholder')}
      starting={starting}
      initialRequest={initialRequest}
      defaultPermission='full'
      withAuto
      withMembers
      onStart={(choice) => void start(choice)}
    />
  );
}
