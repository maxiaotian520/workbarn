/**
 * Turns what the engine found into the short text an agent reads: element lines, snapshots and their differences,
 * "what changed" reports, long text in pages. Pure functions — no browser needed.
 */

import type {
  ActResult,
  DialogInfo,
  ElementInfo,
  NetworkEntry,
  PageChange,
  PageDigest,
  Snapshot,
  StepResult,
} from './types';

const quote = (text: string): string => JSON.stringify(text);

/** Shortens text for one-line summaries. */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, Math.max(1, max - 1))}…` : flat;
}

/** One element as one line, e.g. `[e4] textbox "Email" = "a@b.c" (required)`. A secret field never shows a value. */
export function elementLine(item: ElementInfo): string {
  const secret = !!item.secret;
  let line = `[${item.ref}] ${secret ? 'password field' : item.role}`;
  if (item.name) line += ` ${quote(item.name)}`;
  if (item.role === 'text' && item.text && item.text !== item.name) line += ` ${quote(item.text)}`;
  if (!secret && item.value !== undefined && item.value !== '') line += ` = ${quote(item.value)}`;
  if (item.href) line += ` → ${item.href}`;
  const flags: string[] = [];
  if (secret) flags.push(item.filled ? 'filled' : 'empty');
  if (item.checked === true) flags.push('checked');
  else if (item.checked === false) flags.push('not checked');
  else if (item.checked === 'mixed') flags.push('partly checked');
  if (item.selected) flags.push('selected');
  if (item.expanded === true) flags.push('expanded');
  else if (item.expanded === false) flags.push('collapsed');
  if (item.disabled) flags.push('disabled');
  if (item.readonly) flags.push('read-only');
  if (item.required) flags.push('required');
  if (item.focused) flags.push('focused');
  if (item.offscreen) flags.push('off screen');
  if (flags.length) line += ` (${flags.join(', ')})`;
  if (item.options?.length) line += ` options: ${item.options.join(' | ')}`;
  if (item.context) line += ` — in ${item.context}`;
  return line;
}

export function snapshotItems(snapshot: Snapshot): Map<string, string> {
  const items = new Map<string, string>();
  for (const frame of snapshot.frames) for (const item of frame.items) items.set(item.ref, elementLine(item));
  return items;
}

export function snapshotText(snapshot: Snapshot): string {
  const lines = [`Page: ${snapshot.title || '(no title)'}`, `URL: ${snapshot.url}`];
  let count = 0;
  for (const frame of snapshot.frames) {
    if (frame.key) lines.push('', `Frame ${frame.key} (${frame.url}):`);
    else lines.push('');
    for (const item of frame.items) lines.push(`${frame.key ? '  ' : ''}${elementLine(item)}`);
    count += frame.items.length;
    if (frame.truncated)
      lines.push(`  … ${frame.truncated} more elements not listed; use browser_find or a selector/ref scope.`);
  }
  if (!count) lines.push('(no elements that can be clicked or filled)');
  return lines.join('\n');
}

export type ItemDelta = { added: string[]; removed: string[]; changed: string[]; unchanged: number };

export function diffItems(before: Map<string, string>, after: Map<string, string>): ItemDelta {
  const delta: ItemDelta = { added: [], removed: [], changed: [], unchanged: 0 };
  for (const [ref, line] of after) {
    const old = before.get(ref);
    if (old === undefined) delta.added.push(line);
    else if (old !== line) delta.changed.push(line);
    else delta.unchanged += 1;
  }
  for (const [ref, line] of before) if (!after.has(ref)) delta.removed.push(line);
  return delta;
}

const capped = (lines: string[], max: number, mark: string): string[] => {
  const out = lines.slice(0, max).map((line) => `  ${mark} ${line}`);
  if (lines.length > max) out.push(`  … and ${lines.length - max} more`);
  return out;
};

export function deltaText(snapshot: Snapshot, delta: ItemDelta): string {
  const lines = [`Page: ${snapshot.title || '(no title)'}`, `URL: ${snapshot.url}`];
  if (!delta.added.length && !delta.removed.length && !delta.changed.length) {
    lines.push(`No change since the last snapshot (${delta.unchanged} elements, refs still valid).`);
  } else {
    lines.push(`Changes since the last snapshot (${delta.unchanged} elements unchanged, their refs still valid):`);
    if (delta.added.length) lines.push('New:', ...capped(delta.added, 150, '+'));
    if (delta.changed.length) lines.push('Changed:', ...capped(delta.changed, 100, '~'));
    if (delta.removed.length) lines.push('Gone:', ...capped(delta.removed, 60, '-'));
  }
  lines.push('(Pass full=true for the complete list.)');
  return lines.join('\n');
}

/** Lines of `after` that `before` did not have, and the other way round, in page order. */
export function diffLines(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const old = new Set(before);
  const now = new Set(after);
  return { added: after.filter((line) => !old.has(line)), removed: before.filter((line) => !now.has(line)) };
}

export function diffDigest(before: PageDigest, after: PageDigest, dialogs: DialogInfo[]): PageChange {
  const navigated = before.documentId !== after.documentId;
  const text = diffLines(before.lines, after.lines);
  const items = diffItems(before.items, after.items);
  return {
    navigated,
    url: after.url,
    title: after.title,
    urlChanged: before.url !== after.url,
    titleChanged: before.title !== after.title,
    addedText: text.added,
    removedText: navigated ? [] : text.removed,
    addedItems: items.added,
    removedItems: navigated ? [] : items.removed,
    changedItems: items.changed,
    dialogs,
  };
}

export function changeText(change: PageChange): string {
  const lines: string[] = [];
  if (change.closed) return 'The tab closed itself. Call browser_tabs to see which tab is current now.';
  if (change.navigated) lines.push(`The page changed to: ${change.title || '(no title)'} — ${change.url}`);
  else {
    if (change.urlChanged) lines.push(`URL is now: ${change.url}`);
    if (change.titleChanged) lines.push(`Title is now: ${change.title}`);
  }
  for (const dialog of change.dialogs)
    lines.push(`Dialog (${dialog.type}) ${quote(clip(dialog.message, 200))} — ${dialog.handled} automatically.`);
  if (change.addedText.length)
    lines.push(change.navigated ? 'Text on the new page:' : 'New text:', ...capped(change.addedText, 15, '+'));
  if (change.removedText.length) lines.push('Text gone:', ...capped(change.removedText, 10, '-'));
  if (change.addedItems.length)
    lines.push(change.navigated ? 'Elements on the new page:' : 'New elements:', ...capped(change.addedItems, 30, '+'));
  if (change.changedItems.length) lines.push('Changed elements:', ...capped(change.changedItems, 20, '~'));
  if (change.removedItems.length) lines.push('Elements gone:', ...capped(change.removedItems, 15, '-'));
  if (!lines.length) lines.push('No visible change on the page.');
  return lines.join('\n');
}

export function stepLine(step: StepResult): string {
  const head = `${step.index + 1}. ${step.action} ${step.target}`.trimEnd();
  if (!step.ok) {
    const lines = [`${head} — FAILED: ${step.error ?? 'unknown error'}`];
    if (step.candidates?.length)
      lines.push('   Closest elements:', ...step.candidates.map((item) => `   ${elementLine(item)}`));
    return lines.join('\n');
  }
  const how = step.method === 'js' ? ' (script-level, the page takes no real input right now)' : '';
  return `${head} — ok${how}${step.note ? `; ${step.note}` : ''}`;
}

export function actText(result: ActResult, total: number): string {
  const lines = result.steps.map(stepLine);
  if (!result.ok && result.steps.length < total)
    lines.push(`Stopped: ${total - result.steps.length} later step(s) were not run.`);
  lines.push('', 'What changed:', changeText(result.change));
  return lines.join('\n');
}

/** A window of a long text plus a note on how to get the rest. */
export function page(text: string, offset: number, max: number, tool: string): string {
  const start = Math.min(Math.max(0, offset), text.length);
  const end = Math.min(text.length, start + max);
  const part = text.slice(start, end);
  if (start === 0 && end === text.length) return part;
  const more = end < text.length ? ` Call ${tool} again with offset=${end} for the next part.` : ' This is the end.';
  return `${part}\n\n[Showing characters ${start}–${end} of ${text.length}.${more}]`;
}

const bytes = (size?: number): string => {
  if (size === undefined) return '-';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} kB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
};

export function networkLine(entry: NetworkEntry): string {
  const status = entry.failed
    ? `failed (${entry.failed})`
    : entry.status === undefined
      ? 'pending'
      : String(entry.status);
  const kind = entry.mimeType ? `${entry.type} ${entry.mimeType}` : entry.type;
  return `${entry.id} ${entry.method} ${status} ${kind} ${bytes(entry.size)} ${clip(entry.url, 300)}`;
}

/** JSON is returned as it came (re-indented only when small); other text as is. */
export function bodyText(text: string, mimeType: string | undefined): string {
  if (/json/i.test(mimeType ?? '') && text.length < 200_000) {
    try {
      return JSON.stringify(JSON.parse(text), null, 1);
    } catch {
      return text;
    }
  }
  return text;
}

/**
 * Makes a typed address loadable. Agents may open web pages only; the user may also open local files.
 * Returns `null` for anything else (javascript:, chrome:, …).
 */
export function normalizeUrl(input: string, actor: 'agent' | 'user' = 'agent'): string | null {
  const text = input.trim();
  if (!text) return null;
  if (/^about:blank$/i.test(text)) return 'about:blank';
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text)?.[1]?.toLowerCase();
  const hostPort = /^[^/\s:]+:\d+(\/|$)/.test(text);
  if (scheme && !hostPort) {
    if (scheme === 'http' || scheme === 'https') return safeUrl(text);
    if (scheme === 'file' && actor === 'user') return safeUrl(text);
    return null;
  }
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(text);
  return safeUrl(`${local ? 'http' : 'https'}://${text}`);
}

function safeUrl(text: string): string | null {
  try {
    return new URL(text).toString();
  } catch {
    return null;
  }
}

/** `*` wildcard pattern (or plain substring) against a URL. */
export function urlMatches(pattern: string, url: string): boolean {
  if (!pattern.includes('*')) return url.includes(pattern);
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`).test(url);
}
