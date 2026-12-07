import path from 'node:path';
import type { CliEngine } from '@/common/platformTypes';
import { atomicWrite, readJson } from '../../memory/io';

/** What one CLI brand is good at, as the Auto agent's brain reads it. Editable by the user. */
export type AutoBrandProfile = {
  strengths: string[];
  weaknesses: string[];
  /** Relative cost of a typical answer (1 = cheapest brand). */
  relativeCost: number;
  canDrawImages: boolean;
  canUseBrowser: boolean;
  contextWindow: string;
  /** Model ids from cheap to strong; the brain maps easy work to the first tier and hard work to the last. */
  tiers: { light: string[]; standard: string[]; strong: string[] };
  /** Model used when the message asks for an image (empty: the brand's current or default model). */
  imageModel?: string;
};
export type AutoProfiles = { version: 1; note: string; brands: Record<CliEngine, AutoBrandProfile> };

export const AUTO_PROFILES_FILE = 'auto-profiles.json';

export const DEFAULT_AUTO_PROFILES: AutoProfiles = {
  version: 1,
  note: 'Brand strengths for the Auto agent. Edit freely; the brain reads this table before every routed message.',
  brands: {
    claude: {
      strengths: [
        'code: multi-file changes, refactors, debugging',
        'logic and long careful reasoning',
        'short replies that come with a code or logic task (follows the plain-Chinese writing rule)',
        'following project rules and memory',
      ],
      weaknesses: ['cannot draw or edit images'],
      relativeCost: 1.3,
      canDrawImages: false,
      canUseBrowser: true,
      contextWindow: '1M tokens on Opus, 200k on smaller models',
      tiers: { light: ['haiku'], standard: ['sonnet'], strong: ['opus'] },
    },
    codex: {
      strengths: [
        'drawing, generating and editing images (built-in image model)',
        'reading screenshots and pictures',
        'quick shell tasks and scripts',
        'dedicated writing: articles, reports, long documents, proposals, long emails, rewriting and polishing text (use gpt-6.1-sol)',
      ],
      weaknesses: [
        'weaker at very long multi-step reasoning in large codebases',
        'temporary rule: no gpt-6.2 model except gpt-6.2-astra; models older than 6.1 only for trivial work',
      ],
      relativeCost: 1,
      canDrawImages: true,
      canUseBrowser: true,
      contextWindow: '400k tokens',
      // Temporary Codex rule (2026-12-06): light models only for trivial work; 6.1 is the main model.
      tiers: {
        light: ['gpt-6-luna', 'gpt-5.6-luna'],
        standard: ['gpt-6.1-sol'],
        strong: ['gpt-6.1-sol', 'gpt-6.2-astra'],
      },
      imageModel: '',
    },
  },
};

const isProfile = (value: unknown): value is AutoBrandProfile => {
  const row = value as Partial<AutoBrandProfile> | null;
  return Boolean(row && typeof row === 'object' && Array.isArray(row.strengths) && row.tiers);
};

/**
 * The brand-strengths table in `<stateRoot>/routing/auto-profiles.json`. Created with the defaults when missing; a
 * damaged file (or a brand missing from it) falls back to the defaults without overwriting what the user wrote.
 */
export function loadAutoProfiles(directory: string): AutoProfiles {
  const file = path.join(directory, AUTO_PROFILES_FILE);
  let stored: Partial<AutoProfiles> | null = null;
  try {
    stored = readJson<Partial<AutoProfiles> | null>(file, null);
  } catch {
    return DEFAULT_AUTO_PROFILES;
  }
  if (!stored) {
    try {
      atomicWrite(file, DEFAULT_AUTO_PROFILES);
    } catch {
      /* Read-only data folder: the defaults still apply. */
    }
    return DEFAULT_AUTO_PROFILES;
  }
  const brands = (stored.brands ?? {}) as Partial<Record<CliEngine, unknown>>;
  return {
    version: 1,
    note: typeof stored.note === 'string' ? stored.note : DEFAULT_AUTO_PROFILES.note,
    brands: {
      claude: isProfile(brands.claude) ? brands.claude : DEFAULT_AUTO_PROFILES.brands.claude,
      codex: isProfile(brands.codex) ? brands.codex : DEFAULT_AUTO_PROFILES.brands.codex,
    },
  };
}
