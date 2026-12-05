/**
 * Tier classification (fleet/protocol/rules.md §9–10, §15, §16.1). `tierRules.json`
 * is a verbatim copy of fleet/protocol/tiers.json, which the Rust agent
 * compiles in; this module MUST classify exactly like `agent/src/tiers.rs`.
 * The shared fixture test (tests/unit/workbarn/fleet/tiers.test.ts) keeps
 * the two in lockstep and fails if the copy drifts from the original.
 *
 * Tiers: 0 auto, 1 one confirmation, 2 two-step confirmation (+ restore
 * point), 3 forbidden even with approval.
 */

import rules from './tierRules.json';
import { isOperatorProtected, textMentionsProtected } from './protect';
import type { AgentCapability, JsonValue, Kind, Tier } from '@/common/fleet/types';

type RawRule = { id: string; re: string; needsUndo?: boolean };
type Rule = { id: string; re: RegExp; needsUndo: boolean };

const compile = (list: RawRule[]): Rule[] =>
  list.map((r) => ({ id: r.id, re: new RegExp(r.re, 'i'), needsUndo: r.needsUndo === true }));

const KINDS = rules.kinds as Record<string, number>;
const PROTECTED = rules.protectedPrefixes.map((p) => p.toLowerCase());
const STARTUP = rules.startupMarkers.map((p) => p.toLowerCase());
/** The agent's own data folder (one of the protected prefixes). */
const AGENT_DATA = PROTECTED.filter((p) => p.includes('workbarn fleet agent'));
const FORBIDDEN = compile(rules.forbidden);
const ELEVATED = compile(rules.elevated);
const RECOVERABLE = compile(rules.recoverable);
const CLEANUP = rules.diskCleanup;
const CLEANUP_CATS = CLEANUP.categories as Record<string, number>;
const READONLY_FORBIDDEN: readonly string[] = rules.readonlyForbidden.substrings;

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** Kinds the host knows (tiers.json `kinds`). Anything else is refused. */
export function isKnownKind(kind: unknown): kind is Kind {
  return typeof kind === 'string' && has(KINDS, kind);
}

/** The operator's default protection list (tiers.json `defaultProtected`). */
export const DEFAULT_PROTECTED: readonly string[] = rules.defaultProtected;

/** Kinds whose params carry the host-injected `protectedPaths` (rules.md §15.3).
 *  fs_read and cmd_run too: agent 0.2.0 checks fs_read paths against the list
 *  (falling back to `defaultProtected` when it is missing) and checks cmd_run
 *  text word by word only when the list is present. */
export const PROTECTED_KINDS: ReadonlySet<Kind> = new Set<Kind>([
  'disk_scan',
  'disk_cleanup',
  'fs_create',
  'fs_write',
  'fs_delete',
  'fs_move',
  'fs_read',
  'cmd_run',
  // v0.6: commands as the employee / jobs get the text check like cmd_run;
  // file transfers are checked against the list on both sides.
  'user_run',
  'job_start',
  'file_pull',
  'file_push',
]);

/** v0.6 kinds and the agent capability each needs (messages.md §9). A device
 *  whose last hello / heartbeat did not list it gets `agent-too-old`.
 *  maint_window is host-only and needs nothing. */
const CAPABILITY_OF: Partial<Record<Kind, AgentCapability>> = {
  desk_start: 'desk',
  desk_stop: 'desk',
  desk_screen: 'desk',
  desk_input: 'desk',
  user_run: 'user_run',
  job_start: 'jobs',
  job_status: 'jobs',
  job_cancel: 'jobs',
  file_pull: 'files',
  file_push: 'files',
  browser_do: 'browser_do',
};

/** The agent capability a kind needs, or undefined for pre-v0.6 kinds. */
export function requiredCapability(kind: Kind): AgentCapability | undefined {
  return CAPABILITY_OF[kind];
}

/** Options the host passes that are not part of the signed params. */
export type ClassifyOptions = {
  /** Current operator protection list, for the `cmd_run` text check. */
  protectedPaths?: readonly string[];
};

export type Classified = { tier: Tier; rule: string };

const toTier = (n: number): Tier => Math.max(0, Math.min(3, Math.trunc(n))) as Tier;

/** Lowercase, backslashes, without the `\\?\` long-path prefix. */
export function normalizePath(p: string): string {
  const n = p.replaceAll('/', '\\').toLowerCase();
  return n.startsWith('\\\\?\\') ? n.slice(4) : n;
}

export function isProtectedPath(p: string): boolean {
  const n = normalizePath(p);
  return PROTECTED.some((pre) => n.startsWith(pre));
}

export function isStartupPath(p: string): boolean {
  const n = normalizePath(p);
  return STARTUP.some((m) => n.includes(m));
}

function strParam(params: JsonValue, key: string): string | undefined {
  if (params !== null && typeof params === 'object' && !Array.isArray(params)) {
    const v = params[key];
    if (typeof v === 'string') return v;
  }
  return undefined;
}

/** A string-array param: [] when absent, undefined when malformed. */
function strArrayParam(params: JsonValue, key: string): string[] | undefined {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return [];
  const v = params[key];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) return undefined;
  return v as string[];
}

/** The AI may only raise a tier (`minTier`), never lower it. */
export function minTier(params: JsonValue): Tier {
  if (params !== null && typeof params === 'object' && !Array.isArray(params)) {
    const v = params.minTier;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return toTier(v);
  }
  return 0;
}

/** forbidden → 3, operator-protected text → 3, elevated → 2, whole-command
 *  recoverable (with its undo when required) → 1, anything else → 2. Main,
 *  backup and undo are all checked. */
function classifyCommand(params: JsonValue, protectedPaths: readonly string[]): Classified {
  const main = (strParam(params, 'command') ?? '').trim();
  const undo = (strParam(params, 'undoCommand') ?? '').trim();
  const backup = (strParam(params, 'backupCommand') ?? '').trim();
  const all = [main, backup, undo].filter((c) => c.length > 0);

  for (const c of all) {
    const r = FORBIDDEN.find((x) => x.re.test(c));
    if (r) return { tier: 3, rule: r.id };
  }
  // Host-only text check against the operator's protection list (§15.3).
  if (protectedPaths.length > 0 && all.some((c) => textMentionsProtected(c, protectedPaths) !== undefined)) {
    return { tier: 3, rule: 'operator-protected' };
  }
  for (const c of all) {
    const r = ELEVATED.find((x) => x.re.test(c));
    if (r) return { tier: 2, rule: r.id };
  }
  // A newline is a statement separator in PowerShell: never "one action".
  if (!main.includes('\n') && !main.includes('\r')) {
    const r = RECOVERABLE.find((x) => x.re.test(main));
    if (r) {
      if (r.needsUndo && undo.length === 0) return { tier: 2, rule: `${r.id}-needs-undo` };
      return { tier: 1, rule: r.id };
    }
  }
  return { tier: 2, rule: 'unrecognized-command' };
}

/** v0.6 `user_run` (and `job_start` with `asUser`): runs with the employee's
 *  normal rights. forbidden → 3, operator-protected text → 3, elevated → 2,
 *  anything else → 1 (`user-command`). */
function classifyUserCommand(params: JsonValue, protectedPaths: readonly string[]): Classified {
  const command = (strParam(params, 'command') ?? '').trim();
  const forbidden = FORBIDDEN.find((x) => x.re.test(command));
  if (forbidden) return { tier: 3, rule: forbidden.id };
  if (protectedPaths.length > 0 && textMentionsProtected(command, protectedPaths) !== undefined) {
    return { tier: 3, rule: 'operator-protected' };
  }
  const elevated = ELEVATED.find((x) => x.re.test(command));
  if (elevated) return { tier: 2, rule: elevated.id };
  return { tier: 1, rule: 'user-command' };
}

function boolParam(params: JsonValue, key: string): boolean {
  return params !== null && typeof params === 'object' && !Array.isArray(params) && params[key] === true;
}

/** rules.md §16.1: PowerShell evaluates `(...)`, `{...}`, `$x`, `@(...)`,
 *  `[type]::M` etc. inside arguments, so a cmd_readonly carrying any
 *  `readonlyForbidden` substring is refused outright. The host check also
 *  shields agents older than 0.2.x that do not run it themselves. */
export function readonlyUnsafe(command: string): boolean {
  return READONLY_FORBIDDEN.some((s) => command.includes(s));
}

/** disk_cleanup (tiers.json `diskCleanup`): max(category tiers, filesTier if
 *  files); malformed params, unknown category, nothing selected, too many
 *  files, a file outside the user profiles or a protected file → 3. */
function classifyCleanup(params: JsonValue): Classified {
  const cats = strArrayParam(params, 'categories');
  const files = strArrayParam(params, 'files');
  const prot = strArrayParam(params, 'protectedPaths') ?? [];
  if (cats === undefined || files === undefined) return { tier: 3, rule: 'cleanup-invalid-params' };
  if (cats.length === 0 && files.length === 0) return { tier: 3, rule: 'cleanup-nothing-selected' };
  let tier = 0;
  let rule = 'disk_cleanup';
  for (const id of cats) {
    if (!has(CLEANUP_CATS, id)) return { tier: 3, rule: 'cleanup-unknown-category' };
    const t = CLEANUP_CATS[id];
    if (t > tier) {
      tier = t;
      rule = `cleanup-${id}`;
    }
  }
  if (files.length > CLEANUP.maxFiles) return { tier: 3, rule: 'cleanup-too-many-files' };
  const root = CLEANUP.usersRoot.toLowerCase();
  for (const f of files) {
    const n = normalizePath(f.trim());
    const rest = n.startsWith(root) ? n.slice(root.length) : '';
    // Must sit inside a profile folder (C:\Users\<profile>\...), with no `.`/`..` hops.
    if (!rest.includes('\\') || rest.split('\\').some((seg) => seg === '..' || seg === '.' || seg === '')) {
      return { tier: 3, rule: 'cleanup-file-outside-users' };
    }
    if (isProtectedPath(f)) return { tier: 3, rule: 'protected-path' };
    if (isOperatorProtected(f, prot)) return { tier: 3, rule: 'operator-protected' };
  }
  if (files.length > 0 && CLEANUP.filesTier > tier) {
    tier = CLEANUP.filesTier;
    rule = 'cleanup-files';
  }
  return { tier: toTier(tier), rule };
}

/** Path-like params of an fs_* op covered by the operator list signed into params. */
function operatorProtectedHit(params: JsonValue, keys: string[]): boolean {
  const prot = strArrayParam(params, 'protectedPaths') ?? [];
  if (prot.length === 0) return false;
  return keys.map((k) => strParam(params, k)).some((p) => p !== undefined && isOperatorProtected(p, prot));
}

export function classify(kind: Kind, params: JsonValue, opts: ClassifyOptions = {}): Classified {
  const base = toTier(KINDS[kind] ?? 2);
  let c: Classified;
  switch (kind) {
    case 'fs_create': {
      const p = strParam(params, 'path');
      if (p !== undefined && isProtectedPath(p)) c = { tier: 3, rule: 'protected-path' };
      else if (operatorProtectedHit(params, ['path'])) c = { tier: 3, rule: 'operator-protected' };
      else if (p !== undefined && isStartupPath(p)) c = { tier: 1, rule: 'startup-folder' };
      else c = { tier: base, rule: kind };
      break;
    }
    case 'fs_write':
    case 'fs_delete':
    case 'fs_move': {
      const hits = ['path', 'to'].map((k) => strParam(params, k)).some((p) => p !== undefined && isProtectedPath(p));
      if (hits) c = { tier: 3, rule: 'protected-path' };
      else if (operatorProtectedHit(params, ['path', 'to'])) c = { tier: 3, rule: 'operator-protected' };
      else c = { tier: base, rule: 'existing-file' };
      break;
    }
    case 'fs_read':
      // The agent refuses to read a protected file; refuse it up front too.
      c = operatorProtectedHit(params, ['path']) ? { tier: 3, rule: 'operator-protected' } : { tier: base, rule: kind };
      break;
    case 'cmd_run':
      c = classifyCommand(params, opts.protectedPaths ?? strArrayParam(params, 'protectedPaths') ?? []);
      break;
    case 'disk_cleanup':
      c = classifyCleanup(params);
      break;
    case 'user_run':
      c = classifyUserCommand(params, opts.protectedPaths ?? strArrayParam(params, 'protectedPaths') ?? []);
      break;
    case 'job_start': {
      const prot = opts.protectedPaths ?? strArrayParam(params, 'protectedPaths') ?? [];
      c = boolParam(params, 'asUser') ? classifyUserCommand(params, prot) : classifyCommand(params, prot);
      break;
    }
    case 'file_push': {
      const p = strParam(params, 'path');
      if (p !== undefined && isProtectedPath(p)) c = { tier: 3, rule: 'protected-path' };
      else if (operatorProtectedHit(params, ['path'])) c = { tier: 3, rule: 'operator-protected' };
      else if (p !== undefined && isStartupPath(p)) c = { tier: 1, rule: 'startup-folder' };
      else if (boolParam(params, 'overwrite')) c = { tier: 1, rule: 'overwrite' };
      else c = { tier: base, rule: kind };
      break;
    }
    case 'file_pull': {
      // Like fs_read: protection list / the agent's own data → 3 (the agent
      // refuses them too); sensitive:true → 1 with the employee notice.
      const p = strParam(params, 'path');
      const n = p === undefined ? '' : normalizePath(p);
      if (p !== undefined && AGENT_DATA.some((pre) => n.startsWith(pre))) c = { tier: 3, rule: 'protected-path' };
      else if (operatorProtectedHit(params, ['path'])) c = { tier: 3, rule: 'operator-protected' };
      else if (boolParam(params, 'sensitive')) c = { tier: 1, rule: 'sensitive-read' };
      else c = { tier: base, rule: kind };
      break;
    }
    case 'cmd_readonly':
      c = readonlyUnsafe(strParam(params, 'command') ?? '')
        ? { tier: 3, rule: 'readonly-unsafe-syntax' }
        : { tier: base, rule: kind };
      break;
    default:
      c = { tier: base, rule: kind };
  }
  const floor = minTier(params);
  return c.tier < 3 && floor > c.tier ? { tier: floor, rule: 'min-tier' } : c;
}
