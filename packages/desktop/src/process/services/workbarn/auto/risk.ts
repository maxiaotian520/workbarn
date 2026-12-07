import fs from 'node:fs';
import path from 'node:path';
import type { AutoRiskReason } from '@/common/platformTypes';

/**
 * Merge rules of Auto code tasks (design §4.5), as simple, documented heuristics over the changed paths and the
 * added lines. They decide two things:
 *
 * NEEDS THE USER (auto_merge refuses, the task waits for the user's confirmation):
 *  - business_data: data files (.db .sqlite .mdb .accdb .xlsx .xls .csv .parquet .dbf) or anything under a folder
 *    named data / business-data / ledger / accounting / billing / invoices / payroll / customers;
 *  - erp: a path naming an ERP (erp, sap, odoo, netsuite, quickbooks, xero, kingdee/金蝶, yonyou/用友, dynamics);
 *  - database_migration: a migrations / migrate / alembic / flyway / liquibase folder, or any .sql file;
 *  - folder_deleted: a folder whose files were deleted and that no longer exists.
 *
 * RISKY (another brand reviews before merging): everything above, plus
 *  - security: paths or added lines about auth, secrets, tokens, passwords, crypto, sessions, sanitizing, eval/exec;
 *  - permissions: paths or added lines about permissions, roles, ACL/RBAC, policies, privileges, sandboxing;
 *  - concurrency: paths or added lines about locks, mutexes, semaphores, threads, workers, queues, races, atomics;
 *  - large_change: more than LARGE_CHANGE_LINES changed lines;
 *  - untested: no test and no fallback check could run (added by worktrees.ts `mergeTask`, see `detectTests`).
 *
 * Lock files (package-lock.json, bun.lock, Cargo.lock, ...) never count as concurrency.
 */

/** One changed file from `git diff --numstat` / `--name-status`. */
export type ChangedFile = {
  path: string;
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U' | 'X';
  added: number;
  deleted: number;
};

export type NeedsUserReason = 'business_data' | 'erp' | 'database_migration' | 'folder_deleted';
export type RiskReason = AutoRiskReason;

export const LARGE_CHANGE_LINES = 300;

const DATA_FILE = /\.(db|sqlite3?|mdb|accdb|xlsx|xls|csv|parquet|dbf)$/i;
const DATA_FOLDER = /(^|\/)(data|business[-_]?data|ledger|accounting|billing|invoices?|payroll|customers?)\//i;
const ERP = /(^|[/_.-])(erp|sap|odoo|netsuite|quickbooks|xero|kingdee|yonyou|dynamics365?)([/_.-]|$)|金蝶|用友/i;
const MIGRATION = /(^|\/)(migrations?|migrate|alembic|flyway|liquibase)\/|\.sql$/i;
const LOCK_FILE =
  /(^|\/)(package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|cargo\.lock|poetry\.lock|go\.sum|composer\.lock|gemfile\.lock)$/i;

const SECURITY_PATH =
  /(auth|security|secret|token|password|credential|crypto|oauth|jwt|session|csrf|sanitiz|encrypt|keystore|vault)/i;
const PERMISSION_PATH = /(permission|rbac|acl|role|polic(y|ies)|privilege|sandbox|sudo|elevat)/i;
const CONCURRENCY_PATH =
  /(concurren|mutex|semaphore|thread|worker|queue|scheduler|race|atomic|(^|[/_.-])locks?([/_.-]|$))/i;

const SECURITY_LINE =
  /\b(password|passwd|secret|api[_-]?key|private[_-]?key|access[_-]?token|bearer|encrypt|decrypt|createCipher|createHash|jwt|oauth|csrf|innerHTML|dangerouslySetInnerHTML|eval\(|new Function\(|child_process|exec\(|execSync\(|shell:\s*true)/i;
const PERMISSION_LINE =
  /\b(permission|chmod|chown|setuid|privilege|isAdmin|is_admin|role[s]?\b|rbac|acl\b|allowlist|denylist|sudo|runas)/i;
const CONCURRENCY_LINE =
  /\b(Mutex|Semaphore|Atomics?\.|AtomicU?(Int|Bool|Usize)|RwLock|Arc<|std::thread|tokio::spawn|thread::spawn|new Worker\(|worker_threads|SharedArrayBuffer|navigator\.locks|\.lock\(\)|synchronized|threading\.|asyncio\.Lock|goroutine|go func\()/;

const normal = (file: string): string => file.replace(/\\/g, '/');

/**
 * Sorts a change into the reasons above. `exists` tells whether a folder of the changed tree still exists (for
 * deleted folders); `addedLines` are the diff's added lines (keyword checks).
 */
export function classifyChanges(
  files: ChangedFile[],
  addedLines: string[],
  exists: (folder: string) => boolean
): { needsUser: NeedsUserReason[]; risky: RiskReason[]; changedLines: number } {
  const needsUser = new Set<NeedsUserReason>();
  const risky = new Set<RiskReason>();
  let changedLines = 0;
  for (const file of files) {
    const name = normal(file.path);
    changedLines += file.added + file.deleted;
    if (
      DATA_FILE.test(name) ||
      (DATA_FOLDER.test(name) && !/\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|cs|md)$/i.test(name))
    )
      needsUser.add('business_data');
    if (ERP.test(name)) needsUser.add('erp');
    if (MIGRATION.test(name)) needsUser.add('database_migration');
    if (file.status === 'D') {
      const folder = path.posix.dirname(name);
      if (folder !== '.' && !exists(folder)) needsUser.add('folder_deleted');
    }
    if (LOCK_FILE.test(name)) continue;
    if (SECURITY_PATH.test(name)) risky.add('security');
    if (PERMISSION_PATH.test(name)) risky.add('permissions');
    if (CONCURRENCY_PATH.test(name)) risky.add('concurrency');
  }
  for (const line of addedLines) {
    if (SECURITY_LINE.test(line)) risky.add('security');
    if (PERMISSION_LINE.test(line)) risky.add('permissions');
    if (CONCURRENCY_LINE.test(line)) risky.add('concurrency');
  }
  if (changedLines > LARGE_CHANGE_LINES) risky.add('large_change');
  for (const reason of needsUser) risky.add(reason);
  return { needsUser: [...needsUser], risky: [...risky], changedLines };
}

/** Parses `git diff --numstat -z`-free output (`added\tdeleted\tpath` lines; binary files count as 0). */
export function parseNumstat(text: string): Map<string, { added: number; deleted: number }> {
  const out = new Map<string, { added: number; deleted: number }>();
  for (const line of text.split(/\r?\n/)) {
    const [added, deleted, ...rest] = line.split('\t');
    if (!rest.length) continue;
    // Renames show as `old => new` or `dir/{old => new}`; the new name counts.
    const file = rest
      .join('\t')
      .replace(/\{[^}]*=> ([^}]*)\}/, '$1')
      .replace(/^.* => /, '');
    out.set(normal(file), { added: Number(added) || 0, deleted: Number(deleted) || 0 });
  }
  return out;
}

/** Parses `git diff --name-status` output together with its numstat. */
export function parseChanges(nameStatus: string, numstat: string): ChangedFile[] {
  const counts = parseNumstat(numstat);
  const files: ChangedFile[] = [];
  for (const line of nameStatus.split(/\r?\n/)) {
    const [code, ...names] = line.split('\t');
    if (!code || !names.length) continue;
    const status = code[0] as ChangedFile['status'];
    const file = normal(names[names.length - 1]);
    files.push({ path: file, status, ...(counts.get(file) ?? { added: 0, deleted: 0 }) });
  }
  return files;
}

/** The added lines of a unified diff (without the leading `+`). */
export const addedLinesOf = (diff: string): string[] =>
  diff
    .split(/\r?\n/)
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .map((line) => line.slice(1));

/** How a project runs its tests (`tests`) or, without tests, a fallback check (`check`); `null` when none was found. */
export type TestCommand = { command: string; args: string[]; label: string; kind?: 'tests' | 'check' };

const NPM_DEFAULT_TEST = /no test specified/i;
/** package.json scripts tried, in this order, when the project has no tests. */
const CHECK_SCRIPTS = ['typecheck', 'lint', 'build'];
/** Folders never searched for Python files. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.workbarn',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  'dist',
  'build',
]);
const PYTHON_SCAN_LIMIT = 5000;

type PackageManager = 'bun' | 'pnpm' | 'yarn' | 'npm';

/** A script runner for the project's package manager: bun.lock / bun.lockb, pnpm-lock.yaml, yarn.lock, else npm. */
function packageManager(dir: string, read: (file: string) => string | null): PackageManager {
  const has = (file: string): boolean => read(path.join(dir, file)) !== null;
  if (has('bun.lock') || has('bun.lockb')) return 'bun';
  if (has('pnpm-lock.yaml')) return 'pnpm';
  if (has('yarn.lock')) return 'yarn';
  return 'npm';
}

const command = (words: string[], kind: 'tests' | 'check'): TestCommand => ({
  command: words[0],
  args: words.slice(1),
  label: words.join(' '),
  kind,
});

const runScript = (manager: PackageManager, script: string, kind: 'tests' | 'check'): TestCommand =>
  command(
    manager === 'npm' && script === 'test'
      ? ['npm', 'test']
      : manager === 'pnpm' && script === 'test'
        ? ['pnpm', 'test']
        : manager === 'yarn'
          ? ['yarn', script]
          : [manager, 'run', script],
    kind
  );

const TSC: Record<PackageManager, string[]> = {
  bun: ['bunx', 'tsc', '--noEmit'],
  pnpm: ['pnpm', 'exec', 'tsc', '--noEmit'],
  yarn: ['yarn', 'tsc', '--noEmit'],
  npm: ['npx', 'tsc', '--noEmit'],
};

/**
 * Test detection, first match wins. Real tests:
 *  1. package.json with a real `test` script → `bun run test` (bun.lock / bun.lockb), `pnpm test` (pnpm-lock.yaml),
 *     `yarn test` (yarn.lock), else `npm test`;
 *  2. Cargo.toml → `cargo test`;
 *  3. go.mod → `go test ./...`;
 *  4. pytest.ini, or pyproject.toml / setup.cfg / tox.ini mentioning pytest → `python -m pytest -q`.
 * Without tests, a fallback check (`kind: 'check'`) proves at least that the change builds:
 *  5. package.json script `typecheck`, then `lint`, then `build` (same package-manager choice);
 *  6. tsconfig.json with TypeScript installed in node_modules → `tsc --noEmit` (bunx / pnpm exec / yarn / npx);
 *  7. Python files → `python -m compileall -q .`.
 * none → null (auto_merge then treats the change as risky, reason `untested`, and has another brand review it).
 */
export function detectTests(
  dir: string,
  read: (file: string) => string | null = readText,
  hasPython: (dir: string) => boolean = containsPython
): TestCommand | null {
  const pkg = read(path.join(dir, 'package.json'));
  let scripts: Record<string, unknown> = {};
  if (pkg) {
    try {
      scripts = (JSON.parse(pkg) as { scripts?: Record<string, unknown> }).scripts ?? {};
    } catch {
      scripts = {};
    }
  }
  const script = (name: string): string => (typeof scripts[name] === 'string' ? (scripts[name] as string).trim() : '');
  const manager = packageManager(dir, read);
  if (script('test') && !NPM_DEFAULT_TEST.test(script('test'))) return runScript(manager, 'test', 'tests');
  if (read(path.join(dir, 'Cargo.toml')) !== null) return command(['cargo', 'test'], 'tests');
  if (read(path.join(dir, 'go.mod')) !== null) return command(['go', 'test', './...'], 'tests');
  const pytest =
    read(path.join(dir, 'pytest.ini')) !== null ||
    ['pyproject.toml', 'setup.cfg', 'tox.ini'].some((file) => /pytest/i.test(read(path.join(dir, file)) ?? ''));
  if (pytest) return command(['python', '-m', 'pytest', '-q'], 'tests');
  const check = CHECK_SCRIPTS.find((name) => script(name));
  if (pkg && check) return runScript(manager, check, 'check');
  if (
    read(path.join(dir, 'tsconfig.json')) !== null &&
    read(path.join(dir, 'node_modules', 'typescript', 'package.json')) !== null
  )
    return command(TSC[manager], 'check');
  if (hasPython(dir)) return command(['python', '-m', 'compileall', '-q', '.'], 'check');
  return null;
}

/** Whether the project has Python files (dependency, build and VCS folders skipped; stops after 5000 entries). */
export function containsPython(dir: string): boolean {
  const queue = [dir];
  let seen = 0;
  while (queue.length && seen < PYTHON_SCAN_LIMIT) {
    const current = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      if (entry.isFile() && entry.name.endsWith('.py')) return true;
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) queue.push(path.join(current, entry.name));
    }
  }
  return false;
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}
