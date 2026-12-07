import React from 'react';
import { Select, Tooltip } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { assistantRuntimeKey, type Assistant } from '@/common/types/agent/assistantTypes';
import { agentLabel } from '@renderer/pages/inbox/AssistantStart';
import { AUTO_AGENT_ID } from './autoAgent';

/**
 * The agent switcher: the conversation stays; the chosen agent answers from the next message on. Its first entry is
 * "Auto" (`AUTO_AGENT_ID`): Workbarn then picks the agent, model and effort of every message.
 */
export default function AgentSwitch({
  agents,
  value,
  onChange,
  tooltip,
  className,
  testId = 'agent-switch',
  withAuto = true,
}: {
  agents: Assistant[];
  /** The chosen agent's id, or `AUTO_AGENT_ID`. */
  value: string | undefined;
  onChange: (assistantId: string) => void;
  tooltip: string;
  className?: string;
  testId?: string;
  withAuto?: boolean;
}): React.ReactElement {
  const { t } = useTranslation();
  const options = agents.map((row) => ({ label: row.name || agentLabel(assistantRuntimeKey(row)), value: row.id }));
  return (
    <Tooltip content={value === AUTO_AGENT_ID ? t('conversation.auto.tooltip') : tooltip}>
      <Select
        size='small'
        className={className ?? 'w-140px flex-none'}
        value={value}
        onChange={onChange}
        options={withAuto ? [{ label: t('conversation.auto.option'), value: AUTO_AGENT_ID }, ...options] : options}
        data-testid={testId}
      />
    </Tooltip>
  );
}
