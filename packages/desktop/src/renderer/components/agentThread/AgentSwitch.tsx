import React from 'react';
import { Select, Tooltip } from '@arco-design/web-react';
import { assistantRuntimeKey, type Assistant } from '@/common/types/agent/assistantTypes';
import { agentLabel } from '@renderer/pages/inbox/AssistantStart';

/** The agent switcher: the conversation stays; the chosen agent answers from the next message on. */
export default function AgentSwitch({
  agents,
  value,
  onChange,
  tooltip,
  className,
  testId = 'agent-switch',
}: {
  agents: Assistant[];
  value: string | undefined;
  onChange: (assistantId: string) => void;
  tooltip: string;
  className?: string;
  testId?: string;
}): React.ReactElement {
  return (
    <Tooltip content={tooltip}>
      <Select
        size='small'
        className={className ?? 'w-140px flex-none'}
        value={value}
        onChange={onChange}
        options={agents.map((row) => ({ label: row.name || agentLabel(assistantRuntimeKey(row)), value: row.id }))}
        data-testid={testId}
      />
    </Tooltip>
  );
}
