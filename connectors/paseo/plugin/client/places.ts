import type { PluginWorkspaceSnapshot } from '@getpaseo/plugin';
import type { Home } from '../shared/home';

/** The folders of sync.mjs that belong to no account and no app. */
export const FOLDERS = { chats: '对话', fleet: '舰队', assistant: '消息' };

const plain = (folder: string) => folder.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
export const groupKey = (folder: string) => `group:${plain(folder)}`;
const PROJECT = 'project:';
export const isProject = (key: string) => key.startsWith(PROJECT);

type Placed = Pick<PluginWorkspaceSnapshot, 'directory' | 'projectRootPath' | 'projectDisplayName'>;

/**
 * Where a row belongs: a group of Workbarn (an account, an app, chats, the fleet) or a project. Projects go by their
 * name: one that moved to another folder is still one project.
 */
export function placeOf(row: Placed, groupsDir: string): string {
  const folder = plain(row.directory);
  const cut = folder.lastIndexOf('/');
  if (groupsDir && folder.slice(0, cut) === plain(groupsDir)) return groupKey(folder.slice(cut + 1));
  return PROJECT + (row.projectDisplayName?.trim().toLowerCase() || plain(row.projectRootPath ?? row.directory));
}

/**
 * When something was last said, in milliseconds. sync.mjs knows; Paseo's own time is that of taking the row in, and stands
 * only for what was started on the phone a moment ago.
 */
export function lastSaid(
  row: Pick<PluginWorkspaceSnapshot, 'id' | 'lastPromptAt' | 'createdAt'>,
  home: Pick<Home, 'rows'>
): number {
  const own = row.lastPromptAt ?? row.createdAt;
  return home.rows[row.id]?.at || (own ? Date.parse(own) : 0);
}

const two = (n: number) => String(n).padStart(2, '0');
const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** Today: the time; yesterday: 昨天; before that: the date. */
export function when(at: number, now = new Date()): string {
  if (!at) return '';
  const date = new Date(at);
  const days = Math.round((day(now) - day(date)) / 86_400_000);
  if (days <= 0) return `${two(date.getHours())}:${two(date.getMinutes())}`;
  if (days === 1) return '昨天';
  const short = `${date.getMonth() + 1}/${date.getDate()}`;
  return date.getFullYear() === now.getFullYear() ? short : `${date.getFullYear()}/${short}`;
}

/** The marks sync.mjs puts before a title for Paseo's own list; here they are shown as signs of their own. */
export const withoutMarks = (title: string) => title.replace(/^(?:🔵 |↩ |⭐ )+/u, '');
