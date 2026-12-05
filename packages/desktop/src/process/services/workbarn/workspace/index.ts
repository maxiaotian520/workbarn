import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NativeSession, WorkspaceView } from '@/common/platformTypes';
import { inside, runCommand } from '../processTools';
import { transcriptRoots } from './cliHomes';

function transcriptFiles(root: string, depth = 0): string[] {
  if (depth > 5 || !fs.existsSync(root)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...transcriptFiles(full, depth + 1));
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(full);
  }
  return files;
}

/** Read native transcripts without rewriting CLI history or copying credentials. */
export function nativeSessions(): NativeSession[] {
  const result: NativeSession[] = [];
  // The user's own CLI folders and Workbarn's (see cliHomes.ts).
  const roots = transcriptRoots(process.env, os.homedir());
  for (const source of roots) {
    const files = transcriptFiles(source.root)
      .map((file) => ({ file, modified: fs.statSync(file).mtimeMs }))
      .toSorted((a, b) => b.modified - a.modified)
      .slice(0, 150);
    for (const { file, modified } of files) {
      try {
        const descriptor = fs.openSync(file, 'r');
        const buffer = Buffer.alloc(65536);
        let bytes: number;
        try {
          bytes = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
        } finally {
          fs.closeSync(descriptor);
        }
        let id = path.basename(file, '.jsonl');
        let workspace = '';
        let title = '';
        for (const line of buffer.subarray(0, bytes).toString('utf8').split('\n')) {
          try {
            const row = JSON.parse(line) as Record<string, unknown>;
            const payload = row.payload as Record<string, unknown> | undefined;
            if (typeof row.cwd === 'string') workspace = row.cwd;
            if (row.type === 'session_meta' && payload) {
              id = String(payload.id ?? id);
              workspace = String(payload.cwd ?? workspace);
            }
            if (typeof row.sessionId === 'string') id = row.sessionId;
            const message = row.message as { role?: string; content?: unknown } | undefined;
            if (!title && (row.type === 'user' || message?.role === 'user')) {
              if (typeof message?.content === 'string') title = message.content;
              else if (Array.isArray(message?.content))
                title = message.content
                  .filter((part: { type?: string }) => part.type === 'text')
                  .map((part: { text?: string }) => part.text ?? '')
                  .join(' ');
            }
            if (!title && payload?.type === 'user_message') title = String(payload.message ?? '');
          } catch {
            /* Ignore partial and non-JSON lines. */
          }
          if (workspace && title) break;
        }
        if (workspace)
          result.push({
            id,
            engine: source.engine,
            workspace,
            title: (title || id).slice(0, 160),
            date: new Date(modified).toISOString(),
            path: file,
          });
      } catch {
        /* A live CLI can rotate its transcript during discovery. */
      }
    }
  }
  return result.toSorted((a, b) => b.date.localeCompare(a.date));
}

export async function workspaceView(root: string): Promise<WorkspaceView> {
  const actual = fs.realpathSync(root);
  if (!fs.statSync(actual).isDirectory()) throw new Error('Choose a workspace directory.');
  const files = fs
    .readdirSync(actual, { withFileTypes: true })
    .filter((entry) => !entry.isSymbolicLink())
    .slice(0, 300)
    .map((entry) => ({ name: entry.name, directory: entry.isDirectory() }));
  let git = '';
  try {
    git = await runCommand('git', ['status', '--short', '--branch'], actual, { timeout: 10000 });
  } catch {
    git = '';
  }
  return {
    root: actual,
    files,
    git,
    sessions: nativeSessions().filter((item) => path.resolve(item.workspace).toLowerCase() === actual.toLowerCase()),
  };
}

export function readWorkspaceFile(root: string, relative: string): string {
  const file = fs.realpathSync(inside(root, path.join(root, relative)));
  inside(fs.realpathSync(root), file);
  if (fs.statSync(file).size > 512000) throw new Error('File exceeds the preview size limit.');
  return fs.readFileSync(file, 'utf8');
}
