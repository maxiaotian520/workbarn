import { useCallback } from 'react';
import { CLI_EFFORTS, type CliDefaults } from '@/common/platformTypes';
import { assistantRuntimeKey, type Assistant } from '@/common/types/agent/assistantTypes';
import { useManagedAgentRuntimeCatalog } from '@/renderer/hooks/agent/useManagedAgents';
import {
  buildAgentRuntimeModelInfo,
  buildAgentRuntimeThoughtLevelOption,
} from '@/renderer/utils/model/agentRuntimeCatalog';
import { defaultEffort, defaultModel, nameDefaultModel } from '@renderer/pages/inbox/AssistantStart';

/**
 * The model and effort an agent taking over starts with: the same the start screen would show for it, so the header
 * names them.
 */
export default function useHandOffSettings(): (
  assistant: Assistant
) => Promise<{ model?: string; thoughtLevel?: string }> {
  const catalogs = useManagedAgentRuntimeCatalog();
  return useCallback(
    async (assistant: Assistant) => {
      const backend = assistantRuntimeKey(assistant);
      const defaults = window.workbarnAPI
        ? ((await window.workbarnAPI.request('cliDefaults').catch((): undefined => undefined)) as
            | CliDefaults
            | undefined)
        : undefined;
      const configured = defaults?.[backend as keyof CliDefaults];
      const catalog = catalogs.find((row) => row.id === assistant.agent_id);
      const model =
        defaultModel(nameDefaultModel(buildAgentRuntimeModelInfo(catalog)), configured?.model) ?? configured?.model;
      const levels = CLI_EFFORTS[backend as keyof typeof CLI_EFFORTS] as readonly string[] | undefined;
      const offered = buildAgentRuntimeThoughtLevelOption(catalog);
      const effort = offered || levels ? defaultEffort(offered, levels, configured?.effort) : '';
      return { model: model ?? undefined, thoughtLevel: effort || undefined };
    },
    [catalogs]
  );
}
