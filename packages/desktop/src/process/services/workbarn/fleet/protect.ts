/**
 * The operator's protection list (rules.md §15.3): patterns such as
 * `C:\Users\*\OneDrive*` or `*.pst`. The Rust agent re-checks the same list
 * (signed into the op params) with its own matcher; both MUST return exactly
 * what `protect-examples.json` says (tests/unit/workbarn/fleet/protect.test.ts).
 *
 * Semantics (protect-examples.json `notes`):
 *  - case-insensitive; `/` is treated as `\`;
 *  - `*` matches any characters except `\`; `**` matches any characters including `\`;
 *  - a pattern without `\` matches the file or folder NAME of the path or of
 *    any of its parent folders;
 *  - a pattern with `\` matches the full path or any parent folder of it
 *    (so it protects the whole subtree).
 */

type Compiled = { nameOnly: boolean; body: string; full: RegExp; text: RegExp };

const cache = new Map<string, Compiled | null>();

/** `/` → `\`, without the `\\?\` long-path prefix and trailing separators. */
export function normalizeProtectPath(p: string): string {
  let n = p.trim().replaceAll('/', '\\');
  if (n.startsWith('\\\\?\\')) n = n.slice(4);
  while (n.length > 1 && n.endsWith('\\')) n = n.slice(0, -1);
  return n;
}

const escapeChar = (ch: string): string => (/[.+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch);

/** Regex body of a pattern, unanchored: `**` → `.*`, `*` → `[^\\]*`, the rest literal. */
export function patternBody(pattern: string): string {
  const p = normalizeProtectPath(pattern);
  let out = '';
  for (let i = 0; i < p.length; i += 1) {
    const ch = p[i];
    if (ch === '*') {
      if (p[i + 1] === '*') {
        out += '.*';
        i += 1;
      } else {
        out += '[^\\\\]*';
      }
    } else {
      out += escapeChar(ch);
    }
  }
  return out;
}

function compile(pattern: string): Compiled | null {
  if (cache.has(pattern)) return cache.get(pattern) ?? null;
  const p = normalizeProtectPath(pattern);
  let c: Compiled | null = null;
  if (p.length > 0) {
    const nameOnly = !p.includes('\\');
    const body = patternBody(p);
    c = {
      nameOnly,
      body,
      full: new RegExp(nameOnly ? `^${body}$` : `^${body}(?:\\\\.*)?$`, 'i'),
      // Text search inside a command: a name pattern must start at the
      // beginning, after a path separator, a quote or whitespace.
      text: new RegExp(nameOnly ? `(?:^|[\\\\'"\\s])${body}` : body, 'i'),
    };
  }
  if (cache.size > 2000) cache.clear();
  cache.set(pattern, c);
  return c;
}

/** True if `path` (or one of its parent folders) is covered by `pattern`. */
export function matchesProtectPattern(pattern: string, path: string): boolean {
  const c = compile(pattern);
  if (!c) return false;
  const n = normalizeProtectPath(path);
  if (c.nameOnly) {
    return n.split('\\').some((seg) => seg.length > 0 && c.full.test(seg));
  }
  return c.full.test(n);
}

/** The first pattern that protects `path`, or undefined. */
export function protectedBy(path: string, patterns: readonly string[]): string | undefined {
  return patterns.find((pat) => matchesProtectPattern(pat, path));
}

export function isOperatorProtected(path: string, patterns: readonly string[]): boolean {
  return protectedBy(path, patterns) !== undefined;
}

/** Text check for `cmd_run` (rules.md §15.3): does the command text mention a
 *  protected location? Not a sandbox — a crafted command can evade it, and then
 *  it still falls to tier 2 for the operator to read. */
export function textMentionsProtected(text: string, patterns: readonly string[]): string | undefined {
  if (!text) return undefined;
  const t = text.replaceAll('/', '\\');
  return patterns.find((pat) => compile(pat)?.text.test(t) === true);
}

/** Clean an operator-entered list: trimmed, no blanks, no duplicates
 *  (case-insensitive), no control characters, bounded size. */
export function sanitizePatterns(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const p = raw.trim();
    // eslint-disable-next-line no-control-regex
    if (!p || p.length > 400 || /[\u0000-\u001f]/.test(p)) continue;
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
    if (out.length >= 500) break;
  }
  return out;
}
