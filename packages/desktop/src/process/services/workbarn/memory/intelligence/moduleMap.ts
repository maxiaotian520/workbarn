/**
 * The Workbarn map (data/knowledge/map.md): the user's master design of the platform. It lists every module, what
 * it holds and how to look inside, never the contents themselves. Its quick section rides with every conversation's
 * full memory block; the details are read on demand. Agents keep it current with the `map_update` tool.
 *
 * File layout (headings are fixed, the text under them is free):
 *   ## 速查        one bullet per module: `- **name**：summary`
 *   ## 模块详情    one `### name` section per module
 *   ## 更新记录    one dated bullet per change, newest last
 */

export const MAP_FILE = 'map.md';
/** Longest quick section a map may have; it is attached to every conversation, so it must stay a glance. */
export const MAP_QUICK_MAX = 2400;
const QUICK = '## 速查';
const DETAILS = '## 模块详情';
const LOG = '## 更新记录';
const LOG_KEPT = 200;
const SUMMARY_MAX = 220;
const DETAILS_MAX = 4000;

const TEMPLATE = [
  '# Workbarn 地图（总设计图）',
  '',
  '> 死规定（用户 2026-11-18 定）：这张地图是 Workbarn 的总设计图。任何对话里，只要新增、修改或删除了模块或功能，收尾前必须更新这里（用 map_update 工具，或直接改本文件），并在「更新记录」加一行。没更新地图的改动不算完成。',
  '',
  QUICK,
  '',
  DETAILS,
  '',
  LOG,
  '',
].join('\n');

export type MapUpdate = {
  module: string;
  /** One line for the quick section: what the module is and how to look inside. */
  summary?: string;
  /** The module's section in the details: design, where its data and source are, rules. */
  details?: string;
  /** What changed, for the update log. */
  note?: string;
  /** Removes the module from the quick section and the details. */
  remove?: boolean;
};

type Parts = { head: string[]; quick: string[]; details: string[]; log: string[] };

function parse(text: string): Parts {
  const parts: Parts = { head: [], quick: [], details: [], log: [] };
  let target: keyof Parts = 'head';
  for (const line of (text.trim() ? text : TEMPLATE).replaceAll('\r\n', '\n').split('\n')) {
    const heading = line.trim();
    if (heading === QUICK) target = 'quick';
    else if (heading === DETAILS) target = 'details';
    else if (heading === LOG) target = 'log';
    else parts[target].push(line);
  }
  return parts;
}

const trimmed = (lines: string[]): string[] => {
  const result = [...lines];
  while (result.length && !result[0].trim()) result.shift();
  while (result.length && !result.at(-1)?.trim()) result.pop();
  return result;
};

function render(parts: Parts): string {
  return (
    [
      ...trimmed(parts.head),
      '',
      QUICK,
      '',
      ...trimmed(parts.quick),
      '',
      DETAILS,
      '',
      ...trimmed(parts.details),
      '',
      LOG,
      '',
      ...trimmed(parts.log),
    ].join('\n') + '\n'
  );
}

const bulletOf = (line: string): string | undefined => line.match(/^- \*\*(.+?)\*\*/)?.[1].trim();

/** The quick section of a map, as attached to a conversation; clipped when someone let it grow past `limit`. */
export function mapQuick(text: string, limit = MAP_QUICK_MAX): string {
  if (!text.trim()) return '';
  const quick = trimmed(parse(text).quick).join('\n');
  return quick.length > limit ? quick.slice(0, limit - 1) + '…' : quick;
}

/** One module's details section (heading included), or an empty string. */
export function mapSection(text: string, module: string): string {
  const lines = parse(text).details;
  const start = lines.findIndex((line) => line.trim() === '### ' + module.trim());
  if (start < 0) return '';
  const next = lines.findIndex((line, index) => index > start && /^###? /.test(line));
  return trimmed(lines.slice(start, next < 0 ? undefined : next)).join('\n');
}

/** Module names of the quick section, in order. */
export function mapModules(text: string): string[] {
  return parse(text)
    .quick.map(bulletOf)
    .filter((name): name is string => Boolean(name));
}

/**
 * Adds, changes or removes one module and logs the change. Returns the new file text. Throws on an invalid name or
 * when the quick section would outgrow MAP_QUICK_MAX (the caller shortens its summary).
 */
export function mapUpsert(text: string, update: MapUpdate, date: string): string {
  const module = String(update.module || '').trim();
  if (!module || module.length > 40 || /[\n\r*#`]/.test(module))
    throw new Error('Invalid module name (1–40 characters).');
  const summary = String(update.summary || '')
    .replaceAll(/\s*[\r\n]+\s*/g, ' ')
    .trim();
  const details = String(update.details || '')
    .replaceAll('\r\n', '\n')
    .trim();
  const note = String(update.note || '')
    .replaceAll(/\s*[\r\n]+\s*/g, ' ')
    .trim()
    .slice(0, 300);
  if (summary.length > SUMMARY_MAX) throw new Error(`Summary too long (${summary.length} > ${SUMMARY_MAX}).`);
  if (details.length > DETAILS_MAX) throw new Error(`Details too long (${details.length} > ${DETAILS_MAX}).`);
  if (!update.remove && !summary && !details) throw new Error('Give a summary, details, or both.');
  if (/^#{1,3} /m.test(details)) throw new Error('Details must not contain headings of level 1–3.');
  const parts = parse(text);
  const known = parts.quick.findIndex((line) => bulletOf(line) === module);
  const start = parts.details.findIndex((line) => line.trim() === '### ' + module);
  const end = start < 0 ? -1 : parts.details.findIndex((line, index) => index > start && /^###? /.test(line));
  if (update.remove) {
    if (known < 0 && start < 0) throw new Error('That module is not on the map.');
    if (known >= 0) parts.quick.splice(known, 1);
    if (start >= 0) parts.details.splice(start, (end < 0 ? parts.details.length : end) - start);
  } else {
    if (known < 0 && !summary) throw new Error('A new module needs a summary for the quick section.');
    if (summary) {
      const bullet = `- **${module}**：${summary}`;
      if (known >= 0) parts.quick[known] = bullet;
      else parts.quick = [...trimmed(parts.quick), bullet];
    }
    if (details) {
      const section = ['### ' + module, ...details.split('\n'), ''];
      if (start >= 0) parts.details.splice(start, (end < 0 ? parts.details.length : end) - start, ...section);
      else parts.details = [...trimmed(parts.details), '', ...section];
    }
    const size = trimmed(parts.quick).join('\n').length;
    if (size > MAP_QUICK_MAX)
      throw new Error(`The quick section would be ${size} characters (limit ${MAP_QUICK_MAX}); shorten the summary.`);
  }
  const action = update.remove ? '删除' : known < 0 && start < 0 ? '新增' : '更新';
  parts.log = [...trimmed(parts.log), `- ${date} ${module}（${action}）${note ? '：' + note : ''}`].slice(-LOG_KEPT);
  return render(parts);
}
