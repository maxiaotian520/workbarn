// Removes what build validation leaves behind (scripts/workbarn/validate-native-chat.mjs): its throw-away app profile
// under reports/native-chat-auto-<time>, and the Claude Code / Codex sessions it started there — session files,
// their entries in each CLI's own index (Codex state database, Claude project list and prompt history) and per-session
// side files. Only things whose working folder lies inside a validation profile are touched; real conversations never
// are. Usage:
//   node scripts/workbarn/clean-test-traces.mjs --all [--dry-run]     every validation profile and its sessions
//   node scripts/workbarn/clean-test-traces.mjs --profile <dir>        one profile (validate-native-chat does this)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MARK = 'native-chat-auto-';

const exists = (file) => {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
};
const unique = (list) => [...new Set(list.filter(Boolean).map((item) => path.resolve(item)))];

function claudeHomes() {
  const accounts = path.join(root, 'data', 'platform', 'accounts');
  return unique([
    path.join(os.homedir(), '.claude'),
    path.join(root, 'data', 'cli-home', 'claude'),
    process.env.CLAUDE_CONFIG_DIR,
    ...(exists(accounts) ? fs.readdirSync(accounts).map((name) => path.join(accounts, name)) : []),
  ]).filter(exists);
}
function codexHomes() {
  return unique([
    path.join(os.homedir(), '.codex'),
    path.join(root, 'data', 'cli-home', 'codex'),
    process.env.CODEX_HOME,
  ]).filter(exists);
}
// `~/.claude.json` sits next to the default folder; a CLAUDE_CONFIG_DIR keeps its own `.claude.json` inside.
const claudeIndexFiles = (home) =>
  [path.join(home, '.claude.json'), path.resolve(home, '..', '.claude.json')].filter(
    (file, index) => exists(file) && (index === 0 || path.basename(home) === '.claude')
  );

/** Whether a working folder belongs to the validation profiles in `tokens`. */
const matches = (value, tokens) => typeof value === 'string' && tokens.some((token) => value.includes(token));

export function cleanTestTraces({ tokens, profiles = [], dryRun = false, log = console.log }) {
  const done = { profiles: 0, claudeSessions: 0, claudeIndex: 0, codexSessions: 0, codexIndex: 0 };
  const remove = (target) => {
    // A CLI or the test app that just exited may still hold a file for a moment.
    if (!dryRun) fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  };

  for (const home of claudeHomes()) {
    // Session folders are named after the working folder with separators replaced, e.g. "...-reports-native-chat-auto-…".
    const projects = path.join(home, 'projects');
    const sessionIds = [];
    if (exists(projects))
      for (const name of fs.readdirSync(projects)) {
        if (!matches(name, tokens)) continue;
        const folder = path.join(projects, name);
        for (const file of fs.readdirSync(folder)) if (file.endsWith('.jsonl')) sessionIds.push(file.slice(0, -6));
        done.claudeSessions += fs.readdirSync(folder).filter((file) => file.endsWith('.jsonl')).length;
        remove(folder);
      }
    for (const id of sessionIds) {
      remove(path.join(home, 'file-history', id));
      remove(path.join(home, 'session-env', id));
      const todos = path.join(home, 'todos');
      if (exists(todos))
        for (const file of fs.readdirSync(todos)) if (file.startsWith(id)) remove(path.join(todos, file));
    }
    const history = path.join(home, 'history.jsonl');
    if (exists(history)) {
      const lines = fs.readFileSync(history, 'utf8').split('\n');
      const kept = lines.filter((line) => {
        try {
          return !matches(JSON.parse(line).project, tokens);
        } catch {
          return true;
        }
      });
      if (kept.length !== lines.length) {
        done.claudeIndex += lines.length - kept.length;
        if (!dryRun) fs.writeFileSync(history, kept.join('\n'));
      }
    }
    for (const file of claudeIndexFiles(home)) {
      try {
        const config = JSON.parse(fs.readFileSync(file, 'utf8'));
        const keys = Object.keys(config.projects ?? {}).filter((key) => matches(key, tokens));
        if (!keys.length) continue;
        for (const key of keys) delete config.projects[key];
        done.claudeIndex += keys.length;
        if (!dryRun) {
          fs.writeFileSync(file + '.tmp-clean', JSON.stringify(config, null, 2));
          fs.renameSync(file + '.tmp-clean', file);
        }
      } catch (error) {
        log(`skip ${file}: ${error.message}`);
      }
    }
  }

  for (const home of codexHomes()) {
    const rollouts = new Set();
    const database = path.join(home, 'state_5.sqlite');
    if (exists(database))
      try {
        const { DatabaseSync } = globalThis.process.getBuiltinModule('node:sqlite');
        const db = new DatabaseSync(database);
        try {
          db.exec('PRAGMA busy_timeout=5000');
          const threads = db
            .prepare('SELECT id, cwd, rollout_path FROM threads')
            .all()
            .filter((row) => matches(row.cwd, tokens));
          for (const row of threads) if (row.rollout_path) rollouts.add(path.resolve(row.rollout_path));
          done.codexIndex += threads.length;
          if (!dryRun && threads.length) {
            db.exec('BEGIN');
            for (const { id } of threads) {
              for (const table of ['thread_dynamic_tools', 'thread_attachments', 'thread_read_receipts'])
                db.prepare(`DELETE FROM ${table} WHERE thread_id=?`).run(id);
              db.prepare('DELETE FROM thread_spawn_edges WHERE parent_thread_id=? OR child_thread_id=?').run(id, id);
              db.prepare('DELETE FROM threads WHERE id=?').run(id);
            }
            const roots = db
              .prepare('SELECT project_id, path FROM project_roots')
              .all()
              .filter((row) => matches(row.path, tokens));
            for (const row of roots)
              db.prepare('DELETE FROM project_roots WHERE project_id=? AND path=?').run(row.project_id, row.path);
            db.exec('COMMIT');
          }
        } finally {
          db.close();
        }
      } catch (error) {
        log(`skip ${database}: ${error.message}`);
      }
    // Session files not in the index: their first line (session_meta) names the working folder.
    const sessions = path.join(home, 'sessions');
    const walk = (folder) => {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const full = path.join(folder, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.jsonl') && !rollouts.has(full)) {
          const descriptor = fs.openSync(full, 'r');
          const buffer = Buffer.alloc(8192);
          const read = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
          fs.closeSync(descriptor);
          try {
            const first = JSON.parse(buffer.toString('utf8', 0, read).split('\n')[0]);
            if (first.type === 'session_meta' && matches(first.payload?.cwd, tokens)) rollouts.add(full);
          } catch {
            /* Not a session file, or a first line longer than the buffer: leave it. */
          }
        }
      }
    };
    if (exists(sessions)) walk(sessions);
    for (const file of rollouts)
      if (exists(file)) {
        done.codexSessions += 1;
        remove(file);
      }
  }

  for (const profile of profiles)
    if (exists(profile)) {
      done.profiles += 1;
      remove(profile);
    }
  log(`${dryRun ? 'would remove' : 'removed'}: ${JSON.stringify(done)}`);
  return done;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const reports = path.join(root, 'reports');
  const index = args.indexOf('--profile');
  if (index >= 0) {
    const profile = path.resolve(args[index + 1] || '');
    if (!path.basename(profile).startsWith(MARK) || path.dirname(profile) !== reports)
      throw new Error('Not a validation profile: ' + profile);
    cleanTestTraces({ tokens: [path.basename(profile)], profiles: [profile], dryRun });
  } else if (args.includes('--all')) {
    const profiles = fs
      .readdirSync(reports)
      .filter((name) => name.startsWith(MARK))
      .map((name) => path.join(reports, name));
    // The bare prefix also catches sessions of profiles that are already gone.
    cleanTestTraces({ tokens: [MARK], profiles: [...profiles, path.join(reports, 'native-chat-state')], dryRun });
  } else throw new Error('Use --all or --profile <dir> (add --dry-run to only count).');
}
