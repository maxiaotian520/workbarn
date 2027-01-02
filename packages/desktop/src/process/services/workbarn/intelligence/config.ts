import fs from 'node:fs';
import path from 'node:path';
import type { IntelStatusView } from '@/common/types/intelligence';

export type ModelRole = IntelStatusView['model'][number]['role'];

/** Settings of the module. `data/intelligence/config.json` overrides any of them; nothing personal is in the code. */
export type IntelConfig = {
  intervalMinutes: number;
  timeZone: string;
  /** Local time of the evening report in `timeZone`, HH:MM. */
  reportTime: string;
  /** The Gmail account that mails itself, or '' to keep everything on the page. */
  mailAccount: string;
  /** What concerns the user: read only by the analysis (which has no tools), never part of a web search. */
  profile: string;
  /** Stock symbols whose SEC filings are followed in full. */
  symbols: string[];
  disabledSources: string[];
  /** Days an ordinary event stays on the page; afterwards only a search or filter shows it. */
  keepDays: number;
  /** The same for important events, those that concern the user, and those that were mailed. */
  keepImportantDays: number;
  /** Model calls a day, per role. */
  limits: Record<ModelRole, number>;
};

export const DEFAULT_CONFIG: IntelConfig = {
  intervalMinutes: 20,
  timeZone: 'America/Los_Angeles',
  reportTime: '20:00',
  mailAccount: '',
  profile: '',
  symbols: [
    'AAPL',
    'ALGN',
    'AMD',
    'AMZN',
    'ARM',
    'AVGO',
    'COIN',
    'CRWD',
    'GOOGL',
    'HSIC',
    'INTC',
    'LMT',
    'META',
    'MRVL',
    'MSFT',
    'MU',
    'NOC',
    'NVDA',
    'NVST',
    'ORCL',
    'PANW',
    'PLTR',
    'QCOM',
    'RTX',
    'SMCI',
    'TSLA',
    'XRAY',
  ],
  disabledSources: [],
  keepDays: 30,
  keepImportantDays: 180,
  limits: { triage: 140, search: 16, analysis: 20, outlook: 60, report: 3 },
};

export const intelligenceDir = (root: string): string => path.join(root, 'data', 'intelligence');

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const strings = (value: unknown, fallback: string[]): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : fallback;

/** Defaults with the user's file on top; a missing, broken or out-of-range entry keeps its default. */
export function loadConfig(directory: string): IntelConfig {
  let own: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(directory, 'config.json'), 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) own = parsed as Record<string, unknown>;
  } catch {
    /* No file yet: the defaults apply. */
  }
  const text = (key: 'mailAccount' | 'profile'): string => (typeof own[key] === 'string' ? (own[key] as string) : '');
  const interval = Number(own.intervalMinutes);
  const limits = { ...DEFAULT_CONFIG.limits };
  const given = (own.limits ?? {}) as Record<string, unknown>;
  for (const role of Object.keys(limits) as ModelRole[]) {
    const value = given[role];
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 500) limits[role] = value;
  }
  const days = (key: 'keepDays' | 'keepImportantDays'): number => {
    const value = own[key];
    return typeof value === 'number' && Number.isInteger(value) && value >= 3 && value <= 3650
      ? value
      : DEFAULT_CONFIG[key];
  };
  const keepDays = days('keepDays');
  return {
    intervalMinutes: interval >= 5 && interval <= 180 ? interval : DEFAULT_CONFIG.intervalMinutes,
    timeZone: validZone(own.timeZone) ? own.timeZone : DEFAULT_CONFIG.timeZone,
    reportTime:
      typeof own.reportTime === 'string' && TIME.test(own.reportTime) ? own.reportTime : DEFAULT_CONFIG.reportTime,
    mailAccount: text('mailAccount').trim().toLowerCase(),
    profile: text('profile').slice(0, 4000),
    symbols: strings(own.symbols, DEFAULT_CONFIG.symbols).map((symbol) => symbol.trim().toUpperCase()),
    disabledSources: strings(own.disabledSources, []),
    keepDays,
    // What matters never leaves before what does not.
    keepImportantDays: Math.max(keepDays, days('keepImportantDays')),
    limits,
  };
}

function validZone(value: unknown): value is string {
  if (typeof value !== 'string' || !value) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
