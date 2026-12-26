import path from 'node:path';
import { AUTO_BRANDS, type AutoBrand, type AutoMainBrand, type CliEngine } from '@/common/platformTypes';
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
/**
 * One row of the scenario table: which brand, model and effort answers a kind of message. The brain matches the
 * message to the first fitting row; workers of a big job are given the same table.
 */
export type AutoScenario = {
  when: string;
  brand: AutoBrand;
  /** Model id, or empty for the brand's image model / current model. */
  model: string;
  effort: string;
  note?: string;
};
export type AutoProfiles = {
  version: 4;
  note: string;
  brands: Record<AutoBrand, AutoBrandProfile>;
  /** Scenario → brand, model, effort (user decision 2026-12-11). */
  scenarios: AutoScenario[];
};

export const AUTO_PROFILES_FILE = 'auto-profiles.json';

/** Gemini's everyday and strongest automatic model (the strength is part of the id; xhigh is never automatic). */
export const GEMINI_STANDARD_MODEL = 'gemini-4-neon-medium';
export const GEMINI_STRONG_MODEL = 'gemini-4-neon-high';

/**
 * What Gemini is given (user request 2026-12-24: work beside Claude and Codex). Measured here that day: it alone
 * heard the speech in a test video and got every event right; on a web look-up and a table reconciliation it was no
 * better than the others, so it takes those only as one more parallel worker. Coding benchmarks put it behind.
 */
export const GEMINI_SCENARIOS: AutoScenario[] = [
  {
    when: 'watching, transcribing, summarising or searching a video or audio recording',
    brand: 'antigravity',
    model: GEMINI_STRONG_MODEL,
    effort: '',
    note: 'when the recording only shows a bug to fix in code, the code rows apply',
  },
  {
    when: 'questions over very large material read in one go: more than about 300k tokens of documents, records or logs',
    brand: 'antigravity',
    model: GEMINI_STRONG_MODEL,
    effort: '',
  },
  {
    when: 'in a big job split into parallel parts: one of several independent research parts, or a second look at facts another agent found',
    brand: 'antigravity',
    model: GEMINI_STANDARD_MODEL,
    effort: '',
    note: 'never for parts that write code',
  },
];

/** Grok's models for Auto (the strength is part of the id). Higher ones gain nothing on the chores it is given. */
export const GROK_STANDARD_MODEL = 'grok-4.7-low-fast';
export const GROK_STRONG_MODEL = 'grok-4.7-medium-fast';

/**
 * What Grok is given (user decision 2026-12-24: many tiny unimportant chores, to spare the main agents' usage).
 * Measured here 2026-12-25 on made-up data: extracting 40 records, editing 12 files by five rules, eight counts over
 * 241 files, a web look-up and six subagents at once were all right, but two to three times slower than Sonnet. Users
 * report that it drops instructions, changes more than asked and says "done" too early, so whoever hands it a chore
 * checks the result.
 */
export const GROK_SCENARIOS: AutoScenario[] = [
  {
    when: 'handing out a batch of tiny, unimportant, independent chores in the background: extracting, sorting, tagging, renaming, converting or counting many small items (put the whole batch into ONE task: it splits it over its own subagents)',
    brand: 'cursor',
    model: GROK_STANDARD_MODEL,
    effort: '',
    note: 'only as a background worker; check the result; never when a mistake would matter',
  },
  {
    when: 'in the background: many small public web look-ups at once (versions, links, dates, prices), each with its source',
    brand: 'cursor',
    model: GROK_STANDARD_MODEL,
    effort: '',
    note: 'check the ones that matter',
  },
  {
    when: 'in the background: a first draft of a web page or small interface from a clear step-by-step description, or a throw-away second look for more ideas or possible bugs',
    brand: 'cursor',
    model: GROK_STRONG_MODEL,
    effort: '',
    note: 'a draft only: Claude or Codex finishes and checks it',
  },
];

/**
 * The scenario table the user approved on 2026-12-11. Haiku and the Codex luna models never answer the user (only
 * background classification and summaries); xhigh, max, ultracode and ultra are never chosen automatically.
 */
export const DEFAULT_AUTO_SCENARIOS: AutoScenario[] = [
  { when: 'chat, simple questions, progress questions, reminders', brand: 'claude', model: 'sonnet', effort: 'low' },
  {
    when: 'looking things up, read-only checks, recurring checks and monitoring',
    brand: 'claude',
    model: 'sonnet',
    effort: 'medium',
    note: 'high only when sources conflict',
  },
  {
    // Weekly maintenance 2026-12-14: a daily recap kept running on Opus at about 650k tokens a run.
    when: 'scheduled reviews and recaps: daily or weekly retrospectives, summarising new messages or records into lessons',
    brand: 'claude',
    model: 'sonnet',
    effort: 'medium',
    note: 'go up only when the records contradict each other',
  },
  { when: 'small code change: one file, a clear small bug', brand: 'claude', model: 'sonnet', effort: 'medium' },
  {
    // gpt-6.3-astra (2026-12-11): the strongest Codex model; medium matches 6.2-astra at max (user request 2026-12-12).
    when: 'migrating or upgrading code across many files (framework, library or language versions), long terminal-heavy build/test/fix loops',
    brand: 'codex',
    model: 'gpt-6.3-astra',
    effort: 'medium',
    note: 'high after a failed attempt',
  },
  { when: 'multi-file change, refactor, hard bug', brand: 'claude', model: 'opus', effort: 'high' },
  {
    when: 'architecture design, high-risk change (data, security, permissions, install or release)',
    brand: 'claude',
    model: 'fable',
    effort: 'high',
  },
  { when: 'dispatcher of a big job split into parallel parts', brand: 'claude', model: 'opus', effort: 'high' },
  { when: 'drawing, editing or reading images and screenshots', brand: 'codex', model: '', effort: '' },
  {
    when: 'dedicated writing: articles, reports, long emails, rewriting and polishing; revising, extending or translating long documents and PDFs; test checklists, handover notes, analysis reports',
    brand: 'codex',
    model: 'gpt-6.1-sol',
    effort: 'medium',
    note: 'high for an important long text',
  },
  { when: 'quick scripts and small command-line jobs', brand: 'codex', model: 'gpt-6.1-sol', effort: 'low' },
  {
    when: 'the hardest work that suits Codex',
    brand: 'codex',
    model: 'gpt-6.3-astra',
    effort: 'high',
    note: 'not for high-risk changes, which stay on Claude fable',
  },
  ...GEMINI_SCENARIOS,
  ...GROK_SCENARIOS,
];

/** Models that never answer the user in Auto (background classification and summaries only). */
export const AUTO_NEVER_ANSWER_MODELS = ['haiku', 'gpt-6-luna', 'gpt-5.6-luna'];
/**
 * Efforts Auto never chooses by itself; the user can still pick them by hand. `persistent` is gpt-6.3-astra's
 * long-running mode (a single task may run for many hours).
 */
export const AUTO_NEVER_EFFORTS = ['xhigh', 'max', 'ultracode', 'ultra', 'persistent'];

/** The scenario table as short text lines, for prompts and tool descriptions. */
export function scenarioText(scenarios: AutoScenario[] = DEFAULT_AUTO_SCENARIOS): string {
  return scenarios
    .map(
      (row) =>
        `- ${row.when} → ${row.brand} ${row.model || '(image model)'}${row.effort ? ` ${row.effort}` : ''}` +
        (row.note ? ` (${row.note})` : '')
    )
    .join('\n');
}

export const DEFAULT_AUTO_PROFILES: AutoProfiles = {
  version: 4,
  note: 'Brand strengths and the scenario table for the Auto agent. Edit freely; the brain reads this file before every routed message.',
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
      tiers: { light: ['haiku'], standard: ['sonnet'], strong: ['opus', 'fable'] },
    },
    codex: {
      strengths: [
        'drawing, generating and editing images (built-in image model)',
        'reading screenshots and pictures',
        'quick shell tasks and scripts',
        'dedicated writing: articles, reports, long documents, proposals, long emails, rewriting and polishing text (use gpt-6.1-sol)',
        'gpt-6.3-astra (the strongest Codex model, fast): long agentic coding, code migration and upgrades across many files, terminal-heavy build/test/fix loops; medium by default, high for the hardest; never low (weaker than 6.2 at low)',
      ],
      weaknesses: [
        'weaker at very long multi-step reasoning in large codebases (gpt-6.1); gpt-6.3-astra closes most of this gap',
        'gpt-6.3-astra more often acts beyond what was asked: keep high-risk changes (data, security, permissions, install or release) on Claude fable',
        'temporary rule: no gpt-6.2 model except gpt-6.2-astra; gpt-6.3-astra is allowed and preferred for strong work; models older than 6.1 only for trivial work',
      ],
      relativeCost: 1,
      canDrawImages: true,
      canUseBrowser: true,
      contextWindow: '400k tokens',
      // Temporary Codex rule (2026-12-06): light models only for trivial work; 6.1 is the main model.
      tiers: {
        light: ['gpt-6-luna', 'gpt-5.6-luna'],
        standard: ['gpt-6.1-sol', 'gpt-6.1-terra'],
        strong: ['gpt-6.3-astra', 'gpt-6.2-astra'],
      },
      imageModel: '',
    },
    antigravity: {
      strengths: [
        'Google Gemini 4 Neon: watches video with its sound and listens to audio directly (events, times, speech)',
        'very long inputs: keeps track of links across several hundred thousand tokens',
        'fact questions: seldom states something wrong, says so when it does not know',
        'an independent third agent for parallel research, and the stand-in when Claude and Codex are out of usage',
      ],
      weaknesses: [
        'writing code, code migrations and terminal work: clearly behind Claude Opus and gpt-6.3-astra',
        'slow to start (about 20 s before the first word at medium): not for chat, quick questions or progress questions',
        'its own knowledge ends in March 2026: it must search for anything newer',
      ],
      relativeCost: 1.5,
      // It can draw through its own image sub-agent, but image work stays with Codex.
      canDrawImages: true,
      canUseBrowser: true,
      contextWindow: '1M tokens',
      tiers: {
        light: ['gemini-4-neon-low'],
        standard: [GEMINI_STANDARD_MODEL],
        strong: [GEMINI_STRONG_MODEL],
      },
    },
    cursor: {
      strengths: [
        'Grok 4.7: many tiny independent chores at once (it splits a batch over up to eight subagents of its own)',
        'quick public web look-ups with sources',
        'following a clear step-by-step plan another model wrote; first drafts of web pages',
        'uses its own subscription: spares the usage of Claude, Codex and Gemini',
      ],
      weaknesses: [
        'drops instructions, changes more than asked, says "done" too early: its results must be checked',
        'slower than Sonnet on the same chore: only for background work nobody waits for',
        'never the main worker: no project code, no important or risky work, no private data',
      ],
      relativeCost: 0.5,
      canDrawImages: false,
      canUseBrowser: false,
      contextWindow: '256k tokens',
      tiers: { light: [GROK_STANDARD_MODEL], standard: [GROK_STANDARD_MODEL], strong: [GROK_STRONG_MODEL] },
    },
  },
  scenarios: DEFAULT_AUTO_SCENARIOS,
};

const isProfile = (value: unknown): value is AutoBrandProfile => {
  const row = value as Partial<AutoBrandProfile> | null;
  return Boolean(row && typeof row === 'object' && Array.isArray(row.strengths) && row.tiers);
};

const isScenario = (value: unknown): value is AutoScenario => {
  const row = value as Partial<AutoScenario> | null;
  return Boolean(
    row &&
    typeof row === 'object' &&
    typeof row.when === 'string' &&
    AUTO_BRANDS.includes(row.brand as AutoBrand) &&
    typeof row.model === 'string' &&
    typeof row.effort === 'string'
  );
};

/** Model tiers of the version 1 defaults: a file still holding them gets the new tiers (Fable, Codex terra). */
const V1_TIERS: Record<CliEngine, AutoBrandProfile['tiers']> = {
  claude: { light: ['haiku'], standard: ['sonnet'], strong: ['opus'] },
  codex: { light: ['gpt-6-luna', 'gpt-5.6-luna'], standard: ['gpt-6.1-sol'], strong: ['gpt-6.1-sol', 'gpt-6.2-astra'] },
};

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The brand-strengths and scenario table in `<stateRoot>/routing/auto-profiles.json`. Created with the defaults when
 * missing; a damaged file (or a brand missing from it) falls back to the defaults without overwriting what the user
 * wrote. An older file is upgraded once: version 1 gets the scenario table and the new default model tiers; brands
 * added since (version 3 Gemini, version 4 Grok) get their strengths and their scenario rows, after the user's own;
 * everything the user edited stays.
 */
export function loadAutoProfiles(directory: string): AutoProfiles {
  const file = path.join(directory, AUTO_PROFILES_FILE);
  let stored: Partial<Omit<AutoProfiles, 'version'>> & { version?: number } = {};
  try {
    const read = readJson<typeof stored | null>(file, null);
    if (!read) {
      try {
        atomicWrite(file, DEFAULT_AUTO_PROFILES);
      } catch {
        /* Read-only data folder: the defaults still apply. */
      }
      return DEFAULT_AUTO_PROFILES;
    }
    stored = read;
  } catch {
    return DEFAULT_AUTO_PROFILES;
  }
  const upgrade = stored.version !== 4;
  const fromV1 = upgrade && stored.version !== 2 && stored.version !== 3;
  const fromBeforeGemini = upgrade && stored.version !== 3;
  const brands = (stored.brands ?? {}) as Partial<Record<AutoBrand, unknown>>;
  const brand = (engine: AutoBrand): AutoBrandProfile => {
    const row = brands[engine];
    if (!isProfile(row)) return DEFAULT_AUTO_PROFILES.brands[engine];
    return fromV1 && (engine === 'claude' || engine === 'codex') && sameJson(row.tiers, V1_TIERS[engine])
      ? { ...row, tiers: DEFAULT_AUTO_PROFILES.brands[engine].tiers }
      : row;
  };
  const kept = Array.isArray(stored.scenarios) ? stored.scenarios.filter(isScenario) : [];
  const added = (brandId: AutoBrand, rows: AutoScenario[]): AutoScenario[] =>
    kept.length && !kept.some((row) => row.brand === brandId) ? rows : [];
  const scenarios = [
    ...kept,
    ...(fromBeforeGemini ? added('antigravity', GEMINI_SCENARIOS) : []),
    ...(upgrade ? added('cursor', GROK_SCENARIOS) : []),
  ];
  const profiles: AutoProfiles = {
    version: 4,
    note: upgrade || typeof stored.note !== 'string' ? DEFAULT_AUTO_PROFILES.note : stored.note,
    brands: {
      claude: brand('claude'),
      codex: brand('codex'),
      antigravity: brand('antigravity'),
      cursor: brand('cursor'),
    },
    scenarios: scenarios.length ? scenarios : DEFAULT_AUTO_SCENARIOS,
  };
  if (upgrade) {
    try {
      atomicWrite(file, profiles);
    } catch {
      /* Read-only data folder: the upgraded table still applies. */
    }
  }
  return profiles;
}

/** The table for the brands on offer now: rows and strengths of the others would only mislead the brain. */
export function profilesFor(
  profiles: AutoProfiles,
  offered: AutoMainBrand[]
): Pick<AutoProfiles, 'scenarios'> & {
  brands: Partial<Record<AutoBrand, AutoBrandProfile>>;
} {
  return {
    brands: Object.fromEntries(offered.map((brand) => [brand, profiles.brands[brand]])),
    scenarios: profiles.scenarios.filter((row) => offered.some((brand) => brand === row.brand)),
  };
}

/** The Grok model a chore runs on: the asked one when it is one Auto uses, else the everyday one. */
export const grokModel = (asked: string): string =>
  asked.trim() === GROK_STRONG_MODEL ? GROK_STRONG_MODEL : GROK_STANDARD_MODEL;

/** The Gemini models Auto offers: the ones of its strengths table (the CLI reports no catalog to Workbarn's updater). */
export const geminiModels = (profiles: AutoProfiles): string[] => {
  const { light, standard, strong } = profiles.brands.antigravity.tiers;
  return [...new Set([...(light ?? []), ...(standard ?? []), ...(strong ?? [])])];
};
