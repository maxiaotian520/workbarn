import fs from 'node:fs';
import path from 'node:path';
import { CLI_EFFORTS, type CliEngine } from '@/common/platformTypes';
import { cliEnvironment, runCommand } from '../../processTools';
import { CliUpdateService, cliPath } from '../../updates/CliUpdateService';
import { loadAutoProfiles, profilesFor } from '../../updates/routing/autoProfiles';
import { AUTO_BRAIN_SETTINGS } from '../../updates/routing/autoRules';
import {
  AUTO_BRAIN_SCHEMA,
  AUTO_BRAIN_SYSTEM_PROMPT,
  brainArgs,
  brainInput,
  brainOutput,
  validateAutoBrainResult,
  type BrainCandidate,
  type BrainRequest,
} from '../../updates/routing/brain';

export type ReplayChoice = { brand: string; model?: string; effort?: string; reason: string };

/**
 * The candidates of the re-test: Claude and Codex with the models their CLIs report. Gemini is left out, as its sign-in
 * is not known here and the old messages were answered without it.
 */
export function autoCandidates(stateRoot: string): BrainCandidate[] {
  const targets = new CliUpdateService(stateRoot).read().targets;
  return (['claude', 'codex'] as CliEngine[]).map((brand) => {
    const allowed = CLI_EFFORTS[brand] as readonly string[];
    return {
      brand,
      models: targets[brand].models
        .filter((model) => model.id !== 'default')
        .map((model) => ({
          value: model.id,
          label: model.label,
          efforts: model.efforts.filter((effort) => allowed.includes(effort)),
        })),
      efforts: [...CLI_EFFORTS[brand]],
    };
  });
}

/**
 * Asks the current Auto brain what it would choose for an old message, without recording a decision (a dry run for
 * the monthly re-test). Slower than live routing on purpose: a 60 s limit instead of 3 s.
 */
export async function replayAuto(stateRoot: string, text: string, current: string): Promise<ReplayChoice> {
  const directory = path.join(stateRoot, 'routing');
  const cache = path.join(directory, 'cache');
  fs.mkdirSync(path.join(cache, 'temp'), { recursive: true });
  const request: BrainRequest = {
    kind: 'auto',
    engine: current,
    task: text,
    models: [],
    efforts: [],
    current: {},
    candidates: autoCandidates(stateRoot),
    profiles: profilesFor(loadAutoProfiles(directory), ['claude', 'codex']).brands,
  };
  const raw = await runCommand(
    cliPath('claude'),
    brainArgs(AUTO_BRAIN_SETTINGS, AUTO_BRAIN_SYSTEM_PROMPT, AUTO_BRAIN_SCHEMA),
    cache,
    {
      input: brainInput(request),
      timeout: 60_000,
      env: {
        ...cliEnvironment(cache),
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_TMPDIR: path.join(cache, 'temp'),
      },
    }
  );
  const result = validateAutoBrainResult(brainOutput(raw), request);
  return { brand: result.brand, model: result.model, effort: result.effort, reason: result.reason };
}
