import type { UpdateFeature, UpdateSettings } from '@/common/platformTypes';

/** Reject incomplete approval instead of treating missing information as a safe addition. */
export function validateSelection(features: UpdateFeature[], ids: string[]): UpdateFeature[] {
  if (!ids.length || new Set(ids).size !== ids.length) throw new Error('Select distinct features first.');
  const selected = ids.map((id) => {
    const feature = features.find((item) => item.id === id);
    if (!feature || feature.decision !== 'accept' || !feature.analysed || feature.kind === 'unknown')
      throw new Error('Every selected feature must have an analysed, accepted plan.');
    if ((feature.kind === 'replacement' || feature.replaces.length) && !feature.replacementApproved)
      throw new Error('Each replacement requires explicit approval.');
    if (!feature.tests.length || !feature.plan.trim())
      throw new Error('Missing integration plan or acceptance checks.');
    return feature;
  });
  return selected;
}

export function validateSettings(value: UpdateSettings): UpdateSettings {
  if (
    !Number.isInteger(value.weekday) ||
    value.weekday < 0 ||
    value.weekday > 6 ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.time) ||
    value.timezone !== 'America/Los_Angeles' ||
    !['codex', 'claude'].includes(value.engine) ||
    typeof value.enabled !== 'boolean' ||
    typeof value.analyseAutomatically !== 'boolean' ||
    (value.codexModel !== undefined &&
      (typeof value.codexModel !== 'string' || !/^[A-Za-z0-9._-]{0,100}$/.test(value.codexModel)))
  )
    throw new Error('Invalid weekly schedule.');
  return value;
}

function localParts(date: Date, timezone: string): Record<string, number> {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(
    parts.filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)])
  );
}

/** Resolve a Los Angeles wall-clock schedule across daylight-saving transitions. */
export function nextWeeklyRun(now: Date, settings: UpdateSettings): string {
  validateSettings(settings);
  const local = localParts(now, settings.timezone);
  const [hour, minute] = settings.time.split(':').map(Number);
  const localDay = new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay();
  const delta = (settings.weekday - localDay + 7) % 7;
  let pseudo = Date.UTC(local.year, local.month - 1, local.day + delta, hour, minute);
  const resolve = (target: number): number => {
    let result = target;
    for (let index = 0; index < 4; index++) {
      const part = localParts(new Date(result), settings.timezone);
      const offset = Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second) - result;
      result = target - offset;
    }
    return result;
  };
  let result = resolve(pseudo);
  if (result <= now.getTime()) {
    pseudo += 7 * 86400000;
    result = resolve(pseudo);
  }
  return new Date(result).toISOString();
}

/** Validate model output; model prose can never grant approval or change an existing decision. */
export function applyAnalysis(features: UpdateFeature[], output: unknown): UpdateFeature[] {
  if (!output || typeof output !== 'object' || !Array.isArray((output as { features?: unknown }).features))
    throw new Error('Analysis did not return a feature array.');
  const rows = (output as { features: Record<string, unknown>[] }).features;
  const seen = new Set<string>();
  const next = features.map((feature) => ({ ...feature }));
  for (const row of rows) {
    if (typeof row.id !== 'string' || seen.has(row.id)) throw new Error('Analysis contains duplicate or invalid IDs.');
    seen.add(row.id);
    const target = next.find((feature) => feature.id === row.id);
    if (!target) throw new Error('Analysis refers to an unknown feature.');
    if (!['addition', 'performance', 'fix', 'replacement', 'unknown'].includes(String(row.kind)))
      throw new Error('Unknown feature category.');
    const strings = (value: unknown): string[] =>
      Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : [];
    target.kind = row.kind as UpdateFeature['kind'];
    target.replaces = strings(row.replaces);
    target.risks = strings(row.risks);
    target.tests = strings(row.tests);
    target.plan = typeof row.plan === 'string' ? row.plan : '';
    target.detail = typeof row.detail === 'string' ? row.detail : target.detail;
    target.analysed = true;
    if (target.replaces.length) target.kind = 'replacement';
    target.replacementApproved = false;
    if (target.kind === 'replacement' && target.decision === 'accept') target.decision = 'pending';
  }
  return next;
}
