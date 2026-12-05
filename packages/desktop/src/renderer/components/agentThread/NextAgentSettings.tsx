import React from 'react';
import { Tooltip } from '@arco-design/web-react';
import type { Assistant } from '@/common/types/agent/assistantTypes';
import { useAgentRuntimeChoice } from '@renderer/pages/inbox/AssistantStart';
import GuidModelSelector from '@renderer/pages/guid/components/GuidModelSelector';

/** The model and effort the agent taking over starts with. */
export type HandOffSettings = { model?: string; thoughtLevel?: string };

/**
 * After another agent is picked, its model and effort, chosen before it answers (its conversation does not exist
 * yet). Shows the agent's defaults until the user picks; `onChange` gets both values whenever one is picked.
 */
export default function NextAgentSettings({
  assistant,
  value,
  onChange,
  hint,
  testId,
}: {
  assistant: Assistant;
  /** What the user picked so far (undefined: the defaults). */
  value: HandOffSettings | undefined;
  onChange: (settings: HandOffSettings) => void;
  /** Says the next message goes to this agent with the conversation so far. */
  hint: string;
  testId?: string;
}): React.ReactElement {
  const { modelInfo, thoughtLevel, configured } = useAgentRuntimeChoice(assistant, value?.thoughtLevel ?? '');
  const model = value?.model ?? null;
  const pick = (change: HandOffSettings): void =>
    onChange({
      model: change.model ?? model ?? modelInfo?.current_model_id ?? configured?.model ?? undefined,
      thoughtLevel: change.thoughtLevel ?? thoughtLevel?.currentValue ?? undefined,
    });
  return (
    <span className='flex items-center gap-6px min-w-0' data-testid={testId}>
      <span className='shrink-0'>
        <GuidModelSelector
          isGeminiMode={false}
          modelList={[]}
          current_model={undefined}
          setCurrentModel={async () => {}}
          currentAcpCachedModelInfo={modelInfo}
          selectedAcpModel={model}
          setSelectedAcpModel={(next) => {
            const id = typeof next === 'function' ? next(model) : next;
            if (id) pick({ model: id });
          }}
          thoughtLevelOption={thoughtLevel}
          onThoughtLevelSelect={(level) => pick({ thoughtLevel: level })}
        />
      </span>
      <Tooltip content={hint}>
        <span className='text-12px text-t-secondary truncate'>{hint}</span>
      </Tooltip>
    </span>
  );
}
