import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { KnowledgeProject } from '@/common/platformTypes';
import type { MemoryStore } from '../memory/MemoryStore';
import { atomicWrite, hash, identity, object, readJson, redact, safePath } from '../memory/io';

type Source = { path: string; kind: 'document' | 'claude' | 'codex'; scope: string };
type Receipt = {
  sources: { path: string; kind: string; fingerprint: string; messages: number }[];
  importedAt: string;
  messages: number;
  entries: number;
  skipped: string[];
};

function files(root: string, suffix: string, depth = 0): string[] {
  if (!fs.existsSync(root) || depth > 5 || fs.lstatSync(root).isSymbolicLink()) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isSymbolicLink()
        ? []
        : entry.isDirectory()
          ? files(path.join(root, entry.name), suffix, depth + 1)
          : entry.name.endsWith(suffix)
            ? [path.join(root, entry.name)]
            : []
    );
}
function header(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(65536);
    return buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}
function same(a: string, b: string): boolean {
  return identity(path.resolve(a)) === identity(path.resolve(b));
}

/**
 * The `projects` folders of every Claude Code login: the user's own (`~/.claude`) and the extra accounts Workbarn
 * keeps under `data/platform/accounts/<id>` (each its own `CLAUDE_CONFIG_DIR`).
 */
export function claudeRoots(platformRoot: string, home = os.homedir()): string[] {
  const accounts = path.join(platformRoot, 'data', 'platform', 'accounts');
  const extra = fs.existsSync(accounts)
    ? fs
        .readdirSync(accounts)
        .map((name) => path.join(accounts, name, 'projects'))
        .filter((folder) => fs.existsSync(folder))
    : [];
  return [path.join(home, '.claude/projects'), ...extra];
}

/**
 * Discover only exact project scopes and the nearest git root; never import another workspace's history.
 * `claudeRoots` are the `projects` folders of every Claude Code login (the user's own and Workbarn's extra
 * accounts), so conversations run on another account are found too.
 */
export function developmentSources(
  workspace: string,
  home = os.homedir(),
  claudeRoots = [path.join(home, '.claude/projects')]
): Source[] {
  const scopes = [workspace];
  const parent = path.dirname(workspace);
  if (fs.existsSync(path.join(parent, '.git'))) scopes.push(parent);
  const result: Source[] = [];
  for (const scope of scopes) {
    for (const name of ['CLAUDE.md', 'AGENTS.md', 'KNOWLEDGE.md', 'README.md', 'SOURCE_UPDATES.md']) {
      const file = path.join(scope, name);
      if (fs.existsSync(file) && fs.lstatSync(file).isFile()) result.push({ path: file, kind: 'document', scope });
    }
  }
  for (const claudeRoot of claudeRoots)
    for (const scope of scopes) {
      const key = scope.replace(/[^A-Za-z0-9]/g, '-').toLowerCase();
      const directory = fs.existsSync(claudeRoot)
        ? fs.readdirSync(claudeRoot).find((name) => name.toLowerCase() === key)
        : undefined;
      if (directory) {
        const root = path.join(claudeRoot, directory);
        for (const file of files(path.join(root, 'memory'), '.md'))
          result.push({ path: file, kind: 'document', scope });
        for (const file of files(root, '.jsonl')) {
          try {
            if (
              header(file)
                .split('\n')
                .some((line) => {
                  try {
                    const row = object(JSON.parse(line));
                    return typeof row.cwd === 'string' && same(row.cwd, scope);
                  } catch {
                    return false;
                  }
                })
            )
              result.push({ path: file, kind: 'claude', scope });
          } catch {
            /* A CLI may rotate its history while being discovered. */
          }
        }
      }
    }
  for (const file of files(path.join(home, '.codex/sessions'), '.jsonl')) {
    try {
      const row = object(JSON.parse(header(file).split('\n')[0]));
      const cwd = object(row.payload).cwd;
      const scope = scopes.find((value) => typeof cwd === 'string' && same(cwd, value));
      if (row.type === 'session_meta' && scope) result.push({ path: file, kind: 'codex', scope });
    } catch {
      /* Ignore incomplete metadata; never guess project membership. */
    }
  }
  return [...new Map(result.map((source) => [source.path, source])).values()];
}

function messageText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .flatMap((part) => {
      const row = object(part);
      return ['text', 'input_text', 'output_text'].includes(String(row.type)) && typeof row.text === 'string'
        ? [row.text]
        : [];
    })
    .join('\n');
}

/** Portable, redacted snapshots and normalized conversation records; original files are never written. */
export async function importDevelopmentMemory(
  store: MemoryStore,
  project: KnowledgeProject,
  directory: string,
  home = os.homedir(),
  claudeRoots?: string[]
): Promise<Receipt> {
  const previous = readJson<Receipt>(safePath(directory, 'receipt.json'), {
    sources: [],
    messages: 0,
    entries: 0,
    skipped: [],
    importedAt: '',
  });
  const receipt: Receipt = { sources: [], messages: 0, entries: 0, skipped: [], importedAt: new Date().toISOString() };
  for (const source of developmentSources(project.workspace, home, claudeRoots)) {
    try {
      const stat = fs.statSync(source.path);
      const fingerprint = hash(source.path + ':' + stat.size + ':' + stat.mtimeMs);
      const old = previous.sources.find((row) => row.path === source.path && row.fingerprint === fingerprint);
      if (old) {
        receipt.sources.push(old);
        continue;
      }
      const sourceKey = hash(source.path).slice(0, 24);
      const target = safePath(directory, 'snapshots', fingerprint + (source.kind === 'document' ? '.md' : '.jsonl'));
      const id = 'import_' + source.kind + '_' + sourceKey;
      let count = 0;
      if (source.kind === 'document') {
        if (stat.size > 2_000_000) {
          receipt.skipped.push(source.path + ': document exceeds 2MB');
          continue;
        }
        const text = String(redact(fs.readFileSync(source.path, 'utf8')));
        atomicWrite(target, text);
        for (let index = 0; index < text.length; index += 10000) {
          await store.remember(project.id, {
            key: id + '_' + index,
            title: path.basename(source.path),
            text:
              'Imported development document; historical context only. Source: ' +
              source.path +
              '\n' +
              text.slice(index, index + 10000),
            kind: 'fact',
            provider: 'imported',
          });
          receipt.entries++;
        }
      } else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const fd = fs.openSync(target + '.partial', 'w');
        const messages: Record<string, unknown>[] = [];
        const seen = new Set<string>();
        let lineNumber = 0;
        try {
          for await (const line of readline.createInterface({
            input: fs.createReadStream(source.path, { encoding: 'utf8' }),
            crlfDelay: Infinity,
          })) {
            lineNumber++;
            let row: Record<string, unknown>;
            try {
              row = object(JSON.parse(line));
            } catch {
              continue;
            }
            fs.writeSync(fd, JSON.stringify(redact(row)) + '\n');
            const payload = object(row.payload);
            const message =
              source.kind === 'claude'
                ? object(row.message)
                : row.type === 'response_item' && payload.type === 'message'
                  ? payload
                  : {};
            const role = String(message.role || '');
            if (!['user', 'assistant'].includes(role) || row.isMeta === true) continue;
            if (source.kind === 'claude' && typeof row.cwd === 'string' && !same(row.cwd, source.scope)) continue;
            const text = String(redact(messageText(message.content)));
            if (!text.trim()) continue;
            const key = String(row.uuid || row.id || lineNumber);
            if (seen.has(key)) continue;
            seen.add(key);
            messages.push({
              id: key,
              type: 'text',
              position: role === 'user' ? 'right' : 'left',
              status: 'finish',
              content: text,
              createdAt: row.timestamp || '',
              imported: true,
            });
            for (let index = 0; index < text.length; index += 10000) {
              await store.remember(project.id, {
                key: id + '_' + hash(key + ':' + index).slice(0, 24),
                title: path.basename(source.path) + ' · ' + role,
                text: text.slice(index, index + 10000),
                kind: role === 'user' ? 'request' : 'result',
                conversationId: id,
                messageId: key,
                provider: source.kind,
              });
              receipt.entries++;
            }
          }
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(target + '.partial', target);
        count = messages.length;
        atomicWrite(safePath(store.dataRoot, 'records', project.id, id + '.json'), {
          id,
          name: 'Imported · ' + path.basename(source.path, '.jsonl'),
          provider: source.kind,
          updatedAt: receipt.importedAt,
          source: source.path,
          historical: true,
          messages,
        });
        receipt.messages += count;
      }
      receipt.sources.push({ path: source.path, kind: source.kind, fingerprint, messages: count });
    } catch (error) {
      receipt.skipped.push(source.path + ': ' + (error as Error).message);
    }
  }
  receipt.messages = receipt.sources.reduce((total, source) => total + source.messages, 0);
  atomicWrite(safePath(directory, 'receipt.json'), receipt);
  store.audit({
    action: 'app-development-memory-import',
    scope: project.id,
    sources: receipt.sources.length,
    skipped: receipt.skipped.length,
  });
  return receipt;
}
