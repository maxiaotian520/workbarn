import useSWR from 'swr';
import { CODEX_CLI_MODELS, type CliModel, type CliUpdateState } from '@/common/platformTypes';

export const CLI_UPDATE_SWR_KEY = 'workbarn.cliStatus';

const FALLBACK_CODEX_MODELS: readonly CliModel[] = CODEX_CLI_MODELS.map((row) => ({
  ...row,
  efforts: [...row.efforts],
}));

/** Workbarn's daily CLI check state; undefined outside the Workbarn desktop build. */
export function useCliUpdateState(): CliUpdateState | undefined {
  const { data } = useSWR(CLI_UPDATE_SWR_KEY, async () =>
    window.workbarnAPI ? ((await window.workbarnAPI.request('cliStatus')) as CliUpdateState) : undefined
  );
  return data;
}

/** Models reported by the installed Codex CLI, falling back to the bundled list before the first check. */
export function useCodexCliModels(): readonly CliModel[] {
  const models = useCliUpdateState()?.targets.codex.models;
  return models?.length ? models : FALLBACK_CODEX_MODELS;
}
