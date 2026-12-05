import React, { useMemo } from 'react';
import { Select, Tooltip } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { CLI_EFFORTS, type ExecutionSelection } from '@/common/platformTypes';
import { useCodexCliModels } from '@/renderer/hooks/agent/useCliModels';
import { useManagedAgentRuntimeCatalog } from '@/renderer/hooks/agent/useManagedAgents';
import {
  buildAgentRuntimeModelInfo,
  buildAgentRuntimeThoughtLevelOption,
} from '@/renderer/utils/model/agentRuntimeCatalog';

type Props = { engine: 'claude' | 'codex'; value: ExecutionSelection; onChange: (value: ExecutionSelection) => void };
export default function ExecutionControls({ engine, value, onChange }: Props): React.ReactElement {
  const { t } = useTranslation();
  const agents = useManagedAgentRuntimeCatalog();
  const codexModels = useCodexCliModels();
  const agent =
    agents.find((row) => row.backend === engine && row.agent_source === 'builtin') ||
    agents.find((row) => row.backend === engine);
  const models = useMemo(() => {
    const known = buildAgentRuntimeModelInfo(agent)?.available_models || [];
    // Codex always offers every CLI-listed model; Claude falls back to its aliases only without a catalog.
    const items =
      engine === 'codex'
        ? [...known, ...codexModels]
        : known.length
          ? known
          : ['sonnet', 'opus', 'haiku'].map((id) => ({ id, label: id }));
    const merged = new Map<string, { id: string; label: string }>();
    for (const row of [...items, ...(value.model ? [{ id: value.model, label: value.model }] : [])]) {
      if (row.id && !merged.has(row.id)) merged.set(row.id, { id: row.id, label: row.label });
    }
    return [...merged.values()];
  }, [agent, engine, value.model, codexModels]);
  const knownEfforts = buildAgentRuntimeThoughtLevelOption(agent)?.options || [];
  let rawModels: unknown;
  try {
    rawModels =
      typeof agent?.available_models === 'string' ? JSON.parse(agent.available_models) : agent?.available_models;
  } catch {
    rawModels = undefined;
  }
  const rows = (rawModels as { available_models?: unknown } | null)?.available_models;
  const live = Array.isArray(rows)
    ? (rows.find((row: { id?: string }) => row?.id === value.model) as { reasoning_efforts?: string[] } | undefined)
    : undefined;
  const listed = engine === 'codex' ? codexModels.find((row) => row.id === value.model) : undefined;
  const specific = live?.reasoning_efforts ? live : listed ? { reasoning_efforts: [...listed.efforts] } : live;
  const efforts = specific
    ? (specific.reasoning_efforts || [])
        .filter((level) => (CLI_EFFORTS[engine] as readonly string[]).includes(level))
        .map((level) => ({ value: level, label: level }))
    : knownEfforts.length
      ? knownEfforts.filter((row) => (CLI_EFFORTS[engine] as readonly string[]).includes(row.value))
      : CLI_EFFORTS[engine].map((level) => ({ value: level, label: level }));
  return (
    <>
      <Tooltip content={t('update.workbarn.executionHint')}>
        <Select
          aria-label={t('common.model')}
          data-testid='improvement-model'
          className='w-240px max-w-full'
          showSearch
          allowCreate
          value={value.model || ''}
          onChange={(model: string) => onChange({ model: model || undefined, effort: undefined })}
        >
          <Select.Option value=''>{t('common.defaultModel')}</Select.Option>
          {models.map((row) => (
            <Select.Option key={row.id} value={row.id}>
              {row.label}
            </Select.Option>
          ))}
        </Select>
      </Tooltip>
      <Select
        aria-label={t('update.workbarn.effort')}
        data-testid='improvement-effort'
        className='w-180px max-w-full'
        value={value.effort || ''}
        onChange={(effort: string) => onChange({ ...value, effort: effort || undefined })}
      >
        <Select.Option value=''>{t('update.workbarn.effortDefault')}</Select.Option>
        {efforts.map((row) => (
          <Select.Option key={row.value} value={row.value}>
            {row.label}
          </Select.Option>
        ))}
      </Select>
    </>
  );
}
