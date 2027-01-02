import {
  AUTO_MAIN_BRANDS,
  DEFAULT_CODEX_EFFORT,
  type AutoBrand,
  type AutoMainBrand,
  type CliUsage,
  type CliUsageState,
} from '@/common/platformTypes';
import { codexMainModel } from './codexPolicy';

/** A follow-up this short counts as "carry on" when a busy agent is judged (parallelJudge). */
export const AUTO_FOLLOW_UP_MAX_CHARS = 12;
/**
 * Auto keeps the current agent only for a follow-up this short (or a word such as "继续"): anything longer may change
 * where the conversation goes (chat → research → code), so the brain judges it (user decision 2026-12-11).
 */
export const AUTO_KEEP_MAX_CHARS = 4;
/** A CLI that used this much of any usage window gets no new messages while the other brand has room. */
export const AUTO_QUOTA_PERCENT = 90;
/**
 * Phase 0 measured `claude -p` sonnet low at 1.85 s median, but a cold start of the CLI alone can take 3 s: with a 3 s
 * limit the brain timed out in real use and Auto kept the current agent. Anything slower than this keeps it.
 * A draft is usually judged while it is typed (`autoPrepare`), so the send rarely waits this long.
 */
export const AUTO_BRAIN_TIMEOUT_MS = 10_000;
export const AUTO_BRAIN_SETTINGS = { model: 'sonnet', effort: 'low' } as const;

const IMAGE_REQUEST = [
  // Chinese: draw / generate / edit a picture, logo, icon, poster…
  /(画|绘制|生成|做|设计|改|修|编辑|p)(一|个|张|幅|下|这)*(张|幅|个)?(图|图片|插图|插画|海报|logo|图标|头像|壁纸|照片)(?!表|纸)/i,
  /(图片|照片|图像|截图)(里|中|上)?的?.{0,12}(改|换|去掉|抠|修|调|编辑)/,
  /文生图|图生图|出图|画一/,
  // English
  /\b(draw|paint|sketch|illustrate)\s+(me\s+)?(a|an|some|this|my|the)\b/i,
  /\b(generate|create|make|design|render|edit|retouch)\b.{0,40}\b(image|picture|photo|illustration|logo|icon|poster|wallpaper|avatar|drawing)s?\b/i,
  /\b(image|picture|photo)\s+(generation|editing)\b/i,
];

/** The message asks to draw, generate or edit an image. */
export const wantsImage = (text: string): boolean => IMAGE_REQUEST.some((pattern) => pattern.test(text));

const FOLLOW_UPS = new Set([
  '继续',
  '接着',
  '接着来',
  '继续吧',
  '好',
  '好的',
  '好吧',
  '行',
  '可以',
  '嗯',
  '对',
  '是的',
  '谢谢',
  '为什么',
  '为啥',
  '然后呢',
  '还有吗',
  '再来',
  'ok',
  'okay',
  'yes',
  'no',
  'go',
  'go on',
  'continue',
  'next',
  'why',
  'thanks',
  'sure',
  'more',
]);

/** A short follow-up such as "继续", "好的", "ok" or "why?": the agent that has the context answers it. */
export function isFollowUp(text: string, maxChars: number = AUTO_FOLLOW_UP_MAX_CHARS): boolean {
  const clean = text
    .trim()
    .toLowerCase()
    .replace(/[\s.,!?;:'"`~。，！？；：、…]+$/u, '')
    .trim();
  if (!clean) return true;
  return FOLLOW_UPS.has(clean) || [...clean].length <= maxChars;
}

/** A progress question is at most this long; anything longer carries more of a task than "is it done?". */
export const AUTO_PROGRESS_MAX_CHARS = 30;
/** What may remain beside the question: a short subject such as a project name. */
const AUTO_PROGRESS_REST_MAX_CHARS = 10;

const PROGRESS_QUESTION = [
  // Chinese: is it done / finished / ready? how far along? what is the status?
  /(做|弄|改|搞|修|装|跑|写|编译|安装)(完|好)了?(吗|没|么|没有|嘛)/,
  /(完成|做完|好|结束|装好|跑完)了(吗|没|么|没有|嘛)/,
  /(进度|进展|状态)(怎么样|如何|呢|到哪|是什么|多少)/,
  /到哪(一步|了)|怎么样了|还要多久/,
  // English
  /\b(is it|is this|are you|is that) (done|finished|ready|complete)\b/i,
  /\b(any )?(status|progress)( update)?\s*\??$/i,
  /\bhow far along\b|\bhow is it going\b/i,
];

/**
 * "做完了吗?", "进度怎么样", "is it done?": the answer only reads records and reports, so it needs the standard model at
 * low effort, whatever the conversation did before (weekly maintenance 2026-12-06).
 */
export function isProgressCheck(text: string): boolean {
  const clean = text.trim();
  if (!clean || [...clean].length > AUTO_PROGRESS_MAX_CHARS) return false;
  // Besides the question itself only a short subject may remain ("Workbarn 做完了吗"), not another task.
  return PROGRESS_QUESTION.some((pattern) => {
    if (!pattern.test(clean)) return false;
    const rest = clean.replace(pattern, '').replace(/[\s.,!?;:'"`~。，！？；：、…呢啊呀]+/gu, '');
    return [...rest].length <= AUTO_PROGRESS_REST_MAX_CHARS;
  });
}

/**
 * The light setting for a progress question: Claude's standard model (sonnet) at low effort; Codex's main model at
 * its default high effort (user decision 2027-01-01). Gemini takes its lightest offered model. A value the session does not offer is skipped when it is applied, so the current
 * one stays.
 */
export function progressSettings(
  brand: AutoMainBrand,
  catalog: Array<{ value: string; efforts?: string[] }>
): { model?: string; effort?: string } {
  if (brand === 'antigravity') return { model: catalog[0]?.value };
  const offered = catalog.map((choice) => choice.value);
  const model = brand === 'claude' ? 'sonnet' : codexMainModel(offered);
  const efforts = (model ? catalog.find((choice) => choice.value === model)?.efforts : undefined) ?? [];
  const effort = brand === 'claude' ? 'low' : DEFAULT_CODEX_EFFORT;
  return { model, effort: !efforts.length || efforts.includes(effort) ? effort : undefined };
}

/** The usage card of a brand (its normal login). */
export const brandUsage = (usage: CliUsageState | null | undefined, brand: AutoBrand): CliUsage | undefined =>
  brand === 'antigravity' ? usage?.gemini : usage?.[brand];

/**
 * The highest share of any usage window of one login, or undefined when unknown (not signed in, never read). The
 * Gemini login also reports the limits of the other makers' models it resells (`window`); those say nothing about
 * Gemini.
 */
export function loginUsedPercent(card: CliUsage | undefined, gemini = card?.engine === 'gemini'): number | undefined {
  const windows = (card?.windows ?? []).filter((window) => !gemini || window.kind !== 'window');
  if (!windows.length) return undefined;
  return Math.max(...windows.map((window) => window.usedPercent));
}

/**
 * How much of a brand is used up: a brand with several logins (two Claude Code accounts) is only as full as its
 * emptiest one, because the next login takes over from a full one. Undefined when unknown, also when a signed-in extra
 * login has not been read yet.
 */
export function usedPercent(usage: CliUsageState | null | undefined, brand: AutoBrand): number | undefined {
  const main = loginUsedPercent(brandUsage(usage, brand), brand === 'antigravity');
  const extra = (usage?.accounts ?? []).filter((row) => row.engine === brand && row.usage.loggedIn);
  if (!extra.length) return main;
  const all = extra.map((row) => loginUsedPercent(row.usage));
  // A main login that is signed out does not count: the extra ones carry the brand.
  if (brandUsage(usage, brand)?.loggedIn !== false) all.push(main);
  return all.some((used) => used === undefined) ? undefined : Math.min(...(all as number[]));
}

/**
 * Whether Gemini can take work: signed in through the Antigravity CLI. The old Gemini CLI, read when that one is not
 * installed, shows no limits here (`limitsInteractiveOnly`) and is not an agent Auto uses.
 */
export const geminiReady = (usage: CliUsageState | null | undefined): boolean =>
  usage?.gemini?.loggedIn === true && !usage.gemini.limitsInteractiveOnly;

/** Who takes over from a brand that is out of usage, best first. Gemini comes last: it is the weakest at code. */
const STAND_INS: Record<AutoMainBrand, readonly AutoMainBrand[]> = {
  claude: ['codex', 'antigravity'],
  codex: ['claude', 'antigravity'],
  antigravity: ['claude', 'codex'],
};

/** The first stand-in of `brand` that has room (unknown usage counts as room), or undefined. */
export const standInFor = (brand: AutoMainBrand, usage: CliUsageState | null | undefined): AutoMainBrand | undefined =>
  STAND_INS[brand].find((other) => {
    if (other === 'antigravity' && !geminiReady(usage)) return false;
    const used = usedPercent(usage, other);
    return used === undefined || used < AUTO_QUOTA_PERCENT;
  });

/** The brand of a conversation's agent, when it is one that answers the user's messages in Auto. */
export const asBrand = (backend: string): AutoMainBrand | undefined =>
  AUTO_MAIN_BRANDS.find((brand) => brand === backend);

/**
 * The dispatcher of a big job (mode "parallel"): Claude's strongest model (Opus) when offered, high effort when the
 * model offers it. Codex uses its main model (`codexPolicy.ts`).
 */
export function dispatcherSettings(
  brand: Exclude<AutoMainBrand, 'antigravity'>,
  catalog: Array<{ value: string; efforts?: string[] }>
): { model?: string; effort?: string } {
  const offered = catalog.map((choice) => choice.value);
  const model =
    brand === 'claude'
      ? catalog.find((choice) => choice.value === 'opus')?.value
      : offered.length
        ? codexMainModel(offered)
        : undefined;
  const efforts = (model ? catalog.find((choice) => choice.value === model)?.efforts : undefined) ?? [];
  return { model, effort: !efforts.length || efforts.includes('high') ? 'high' : undefined };
}
