import fs from 'node:fs';
import path from 'node:path';
import type { AppChatSettings, AppLaunch } from '@/common/platformTypes';

/** Shells and script hosts execute arbitrary text, so they are never accepted as an app launcher. */
const BLOCKED_LAUNCHERS = new Set([
  'cmd',
  'powershell',
  'pwsh',
  'wscript',
  'cscript',
  'mshta',
  'rundll32',
  'regsvr32',
  'bash',
  'sh',
  'wsl',
  'conhost',
  'explorer',
]);

/**
 * Validates a user-entered service launcher: an existing absolute executable plus plain arguments.
 * AppsService.start spawns it without a shell in the app workspace, so arguments are never interpreted.
 */
export function appLaunch(value: unknown, platform: NodeJS.Platform = process.platform): AppLaunch {
  const input = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const command = String(input.command || '').trim();
  const args = input.args;
  if (
    !Array.isArray(args) ||
    args.length > 64 ||
    args.some((arg) => typeof arg !== 'string' || arg.length > 2000 || arg.includes('\0'))
  )
    throw new Error('Invalid launch arguments.');
  if (!command || !path.isAbsolute(command))
    throw new Error('The launch program must be a full path, for example C:\\Python\\pythonw.exe.');
  let actual: string;
  try {
    actual = fs.realpathSync(command);
  } catch {
    throw new Error('The launch program was not found.');
  }
  if (!fs.statSync(actual).isFile()) throw new Error('The launch program must be a file.');
  const extension = path.extname(actual).toLowerCase();
  if (platform === 'win32' && extension !== '.exe')
    throw new Error('Choose an .exe program; .cmd, .bat and script files cannot be started directly.');
  if (BLOCKED_LAUNCHERS.has(path.basename(actual, extension).toLowerCase()))
    throw new Error('Shells and script hosts cannot be used as an app launcher.');
  return { command: actual, args: [...(args as string[])] };
}

const MAX_CHAT_ITEMS = 20;
const MAX_INSTRUCTIONS = 20000;

/** A list of short, distinct, non-empty strings; `check` rejects one entry with a reason. */
function chatList(value: unknown, label: string, check: (item: string) => string | null): string[] {
  if (!Array.isArray(value) || value.length > MAX_CHAT_ITEMS)
    throw new Error(`Chat ${label} must be a list of at most ${MAX_CHAT_ITEMS} entries.`);
  const items: string[] = [];
  for (const raw of value) {
    const item = typeof raw === 'string' ? raw.trim() : '';
    if (!item || item.length > 260 || item.includes('\0')) throw new Error(`Invalid chat ${label} entry.`);
    const reason = check(item);
    if (reason) throw new Error(reason);
    if (!items.includes(item)) items.push(item);
  }
  return items;
}

/**
 * Validates an app's optional chat settings (registry `chat`). Unknown keys are dropped. Context files must be
 * relative paths inside the app workspace: no drive, no root, no `..` segment.
 */
export function appChat(value: unknown): AppChatSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid chat settings.');
  const input = value as Record<string, unknown>;
  const chat: AppChatSettings = {};
  if (input.mcp !== undefined)
    chat.mcp = chatList(input.mcp, 'connection', (name) =>
      name.length > 100 ? 'Chat connection names are at most 100 characters.' : null
    );
  if (input.contextFiles !== undefined)
    chat.contextFiles = chatList(input.contextFiles, 'context file', (file) =>
      path.isAbsolute(file) ||
      path.win32.isAbsolute(file) ||
      /^[a-z]:/i.test(file) ||
      file.split(/[\\/]/).includes('..')
        ? 'Chat context files must be relative paths inside the app folder.'
        : null
    );
  if (input.instructions !== undefined) {
    if (typeof input.instructions !== 'string' || input.instructions.length > MAX_INSTRUCTIONS)
      throw new Error(`Chat instructions must be text of at most ${MAX_INSTRUCTIONS} characters.`);
    if (input.instructions.trim()) chat.instructions = input.instructions.trim();
  }
  if (input.permission !== undefined) {
    if (input.permission !== 'auto' && input.permission !== 'ask')
      throw new Error("Chat permission must be 'auto' or 'ask'.");
    chat.permission = input.permission;
  }
  return chat;
}

/** Installed web apps use loopback HTTP origins and never receive the Workbarn preload. */
export function localAppUrl(value: string): string {
  const url = new URL(value.trim());
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password
  )
    throw new Error('Only local HTTP applications are supported.');
  return url.href;
}

export function appNavigation(entry: string, destination: string): boolean {
  try {
    return new URL(localAppUrl(entry)).origin === new URL(localAppUrl(destination)).origin;
  } catch {
    return false;
  }
}

export function appBounds(
  input: Record<string, unknown>,
  size: number[]
): { x: number; y: number; width: number; height: number } {
  const value = ['x', 'y', 'width', 'height'].map((key) => Number(input[key]));
  if (!value.every(Number.isFinite) || value[2] < 1 || value[3] < 1) throw new Error('Invalid application bounds.');
  const x = Math.max(0, Math.min(size[0], Math.round(value[0])));
  const y = Math.max(0, Math.min(size[1], Math.round(value[1])));
  return {
    x,
    y,
    width: Math.max(0, Math.min(size[0] - x, Math.round(value[2]))),
    height: Math.max(0, Math.min(size[1] - y, Math.round(value[3]))),
  };
}
