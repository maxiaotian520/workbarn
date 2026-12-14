import type { RoutingComplexity } from '@/common/platformTypes';

/**
 * Temporary Codex model rule (user, 2026-12-06; review it in the weekly maintenance):
 * - gpt-6.2 models are blocked except gpt-6.2-astra (6.2 tested poorly);
 * - gpt-6.1 is the main model; complex work uses gpt-6.1-*, gpt-6.2-astra or gpt-6.3-astra (added 2026-12-12: the
 *   strongest Codex model, medium by default, never low);
 * - models older than 6.1 (gpt-6-*, gpt-5.*) are allowed only for trivial work.
 * Applies to every automatic choice (Auto, the allocation brain, Auto workers, defaults); a model the user picks by
 * hand in a conversation is left alone.
 */
export const CODEX_MAIN_MODEL = 'gpt-6.1-sol';
export const CODEX_ALLOWED_62 = 'gpt-6.2-astra';

export const CODEX_POLICY_TEXT =
  'Codex model rule (temporary): never choose a gpt-6.2 model except gpt-6.2-astra. gpt-6.1-sol (or gpt-6.1-terra) is the main Codex model; gpt-6.3-astra (medium, or high; never low) for code migrations across many files, long build/test/fix loops and the hardest work, gpt-6.2-astra only when 6.3 is not offered. Codex models older than 6.1 (gpt-6-*, gpt-5.*) only for trivial work.';

/** `gpt-6.1-sol` → 6.1, `gpt-6-luna` → 6, anything else → undefined. */
export function codexVersion(id: string): number | undefined {
  const match = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/i.exec(id.trim());
  if (!match) return undefined;
  return Number(match[1]) + (match[2] ? Number(match[2]) / 10 : 0);
}

/** A gpt-6.2 model other than gpt-6.2-astra. */
export const isCodexBlocked = (id: string): boolean => codexVersion(id) === 6.2 && id.trim() !== CODEX_ALLOWED_62;

/** Older than 6.1: only for trivial work. */
export const isCodexLegacy = (id: string): boolean => {
  const version = codexVersion(id);
  return version !== undefined && version < 6.1;
};

/** The Codex choices a router may offer: blocked models removed. */
export function codexChoices<T extends { value: string }>(models: T[]): T[] {
  return models.filter((model) => !isCodexBlocked(model.value));
}

/** The main model when offered, else the first offered model that is neither blocked nor legacy. */
export function codexMainModel(offered: string[]): string | undefined {
  if (!offered.length || offered.includes(CODEX_MAIN_MODEL)) return CODEX_MAIN_MODEL;
  return offered.find((id) => !isCodexBlocked(id) && !isCodexLegacy(id));
}

/**
 * The Codex model to run with after an automatic choice. `chosen` empty means "keep `current`"; a blocked model, or a
 * legacy one for anything but trivial work, becomes the main model. Unknown model names pass through unchanged.
 */
export function enforceCodexModel(
  chosen: string | undefined,
  complexity: RoutingComplexity | undefined,
  offered: string[],
  current?: string
): string | undefined {
  const effective = chosen || current;
  if (!effective) return chosen;
  const tooOld = isCodexLegacy(effective) && complexity !== 'trivial';
  if (!isCodexBlocked(effective) && !tooOld) return chosen;
  return codexMainModel(offered) ?? chosen;
}
