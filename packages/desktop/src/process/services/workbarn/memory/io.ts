import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

export const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
export const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export function readJson<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

/** Refuse links inside application-owned storage instead of following a replacement junction. */
export function safePath(root: string, ...parts: string[]): string {
  const base = path.resolve(root);
  const target = path.resolve(base, ...parts);
  const relative = path.relative(base, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Storage path escapes its scope.');
  let current = base;
  for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
    current = part ? path.join(current, part) : current;
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink())
      throw new Error('Storage links are not allowed.');
  }
  return target;
}

export function atomicWrite(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + randomUUID() + '.tmp';
  const descriptor = fs.openSync(temporary, 'wx');
  try {
    fs.writeFileSync(descriptor, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(temporary, file);
}

/** Small cross-process transactions serialize edits, archive ingestion, and MCP writes. */
export async function locked<T>(file: string, callback: () => T | Promise<T>): Promise<T> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 200; attempt++) {
    let descriptor: number;
    try {
      descriptor = fs.openSync(file, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        const pid = Number(fs.readFileSync(file, 'utf8'));
        if (pid > 0) {
          try {
            process.kill(pid, 0);
          } catch (cause) {
            if ((cause as NodeJS.ErrnoException).code === 'ESRCH') {
              fs.unlinkSync(file);
              continue;
            }
          }
        }
      } catch {
        /* A writer can finish between the two reads. */
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
      continue;
    }
    try {
      fs.writeSync(descriptor, String(process.pid));
      return await callback();
    } finally {
      fs.closeSync(descriptor);
      fs.unlinkSync(file);
    }
  }
  throw new Error('Storage is busy; retry the operation.');
}

export function redact(value: unknown): unknown {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const structured: unknown = JSON.parse(trimmed);
        if (structured && typeof structured === 'object') return JSON.stringify(redact(structured));
      } catch {
        /* Ordinary text and incomplete JSON use the text redactor. */
      }
    }
    return (
      value
        .replace(/\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9_.-]{20,})/gi, '[redacted]')
        .replace(
          /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|密码|密钥|令牌)\s*[=:：]\s*)[^\s,;"'}]+/gi,
          '$1[redacted]'
        )
        // Only from the start of a word: without the lookbehind every character of a long unbroken run (encoded data in a
        // tool result) rescans the rest of it, which blocked the main process for minutes on a megabyte of it.
        .replace(/(?<!\w)(\w+:\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1[redacted]@')
    );
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    const secretName =
      typeof row.name === 'string' && /api[_-]?key|auth|token|password|secret|credential|cookie/i.test(row.name);
    return Object.fromEntries(
      Object.entries(row).map(([key, item]) => [
        key,
        /api[_-]?key|authorization|auth[_-]?token|token|password|secret|credential|cookie/i.test(key) ||
        (secretName && key === 'value')
          ? '[redacted]'
          : redact(item),
      ])
    );
  }
  return value;
}

export function canonical(directory: string): string {
  const actual = fs.realpathSync(directory);
  if (!fs.statSync(actual).isDirectory()) throw new Error('A project must be a directory.');
  return actual;
}
export const identity = (directory: string): string =>
  process.platform === 'win32' ? directory.toLowerCase() : directory;
