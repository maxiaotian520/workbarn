import React, { useMemo, useState } from 'react';
import { Message, Select } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';
import { ipcBridge } from '@/common';
import type { ImprovementCategory, ImprovementInfo } from '@/common/platformTypes';
import { assistantRuntimeKey } from '@/common/types/agent/assistantTypes';
import { buildEditedInput } from '@/renderer/hooks/editResend/editedTurns';
import { useManagedAgentRuntimeCatalog } from '@/renderer/hooks/agent/useManagedAgents';
import AssistantStart, { saveFirstMessage, type AssistantChoice } from '@renderer/pages/inbox/AssistantStart';
import { replyAgents } from '@renderer/pages/inbox/MailAiChat';
import AddCategoryButton from './AddCategoryButton';
import { categoryLabel, conversationTitle, improvementContext, platformRequest } from './workbenchModel';
import styles from './Workbench.module.css';

/**
 * A new improvement conversation: agent, model and effort as in the outside chat, plus the directory category. It runs
 * in the platform root with the agent's full-permission mode; a source checkpoint is taken before the first message.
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
  const [starting, setStarting] = useState(false);
  const category = categories.find((row) => row.id === categoryId) ?? categories[0];

  const start = async ({
    assistant,
    request,
    model,
    thoughtLevel,
    mode,
    files,
    extra,
  }: AssistantChoice): Promise<void> => {
    if (!info || !category) {
      Message.error(t('update.workbench.notReady'));
      return;
    }
    setStarting(true);
    try {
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
          // Set by the start composer, e.g. 「强力搜索」 on.
          ...extra,
        },
      });
      try {
        await platformRequest('improvementCheckpoint', { conversationId: created.id, categoryId: category.id });
      } catch (cause) {
        Message.warning(t('update.workbench.checkpointFailed', { reason: (cause as Error).message }));
      }
      const label = categoryLabel(category, t);
      saveFirstMessage(created.id, buildEditedInput(request, improvementContext(info, label)), files);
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
      onStart={(choice) => void start(choice)}
    />
  );
}
