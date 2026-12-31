import type { Location } from 'react-router-dom';
import { TEAM_MODE_ENABLED } from '@/common/config/constants';

/** Open pages kept alive at once; the least recently used tab is closed beyond this. */
export const MAX_APP_TABS = 10;

export type AppTab = { key: string; location: Location; usedAt: number };

/** Navigation state marking a plain tab switch: the tab keeps its own stored location. */
export const TAB_SWITCH_STATE = { workbarnTabSwitch: true } as const;

function isTabSwitch(state: unknown): boolean {
  return Boolean(state && typeof state === 'object' && (state as Record<string, unknown>).workbarnTabSwitch);
}

/**
 * Navigation state asking the new page to take over the tab showing `fromPath` (same place in the bar) instead of
 * opening another tab — e.g. an app's dock conversation opened from a notification, which belongs on the app page.
 * The rest of the navigation state is kept for the new page.
 */
export const replaceTabState = (fromPath: string): { workbarnReplaceTab: string } => ({
  workbarnReplaceTab: fromPath,
});

function replacedTabKey(state: unknown): string | null {
  const from = state && typeof state === 'object' ? (state as Record<string, unknown>).workbarnReplaceTab : null;
  return typeof from === 'string' ? tabKeyForPath(from) : null;
}

function withoutReplaceTabState(location: Location): Location {
  if (!location.state || typeof location.state !== 'object' || !('workbarnReplaceTab' in location.state)) {
    return location;
  }
  const { workbarnReplaceTab: _replaced, ...state } = location.state as Record<string, unknown>;
  return { ...location, state: Object.keys(state).length ? state : null };
}

/** Paths that only redirect; they never become tabs and render transiently instead. */
const REDIRECT_PATHS = [
  /^\/?$/,
  /^\/settings\/?$/,
  /^\/settings\/assistants\/?$/,
  /^\/settings\/capabilities(\/|$)/,
  /^\/settings\/skills-hub\/?$/,
  /^\/settings\/display\/?$/,
];
const PAGE_PATHS = new Set([
  '/guid',
  '/apps',
  '/inbox',
  '/intelligence',
  '/updates',
  '/improvements',
  '/workspace',
  '/assistants',
  '/scheduled',
  '/test/components',
]);
const ITEM_PREFIXES = ['/conversation/', '/scheduled/', '/apps/', ...(TEAM_MODE_ENABLED ? ['/team/'] : [])];

const APP_PREFIX = '/apps/';

/** SWR cache key of the installed apps: the app list keeps it current, app tabs take their names from it. */
export const APPS_LIST_KEY = 'workbarn.apps';

/** Route of one installed app: each app opens in its own tab, so several can stay open side by side. */
export const appTabPath = (appId: string): `/apps/${string}` => `/apps/${encodeURIComponent(appId)}`;

/** The app shown by an app route (`/apps/<id>`), or null for the app list and every other page. */
export function appIdOfPath(pathname: string): string | null {
  if (!pathname.startsWith(APP_PREFIX) || pathname.length <= APP_PREFIX.length) return null;
  try {
    return decodeURIComponent(pathname.slice(APP_PREFIX.length));
  } catch {
    return null;
  }
}

/**
 * Tab identity for a route: every conversation, team, task, installed app and module page is its own tab,
 * while all `/settings/*` pages share one Settings tab. Returns null for redirect-only paths.
 */
export function tabKeyForPath(pathname: string): string | null {
  if (REDIRECT_PATHS.some((pattern) => pattern.test(pathname))) return null;
  if (pathname.startsWith('/settings/')) return 'settings';
  if (PAGE_PATHS.has(pathname)) return pathname;
  if (ITEM_PREFIXES.some((prefix) => pathname.startsWith(prefix) && pathname.length > prefix.length)) return pathname;
  return null;
}

/** Activate (or open) the tab for `location`, evicting the least recently used tab beyond the limit. */
export function upsertTab(tabs: AppTab[], location: Location, usedAt: number, limit = MAX_APP_TABS): AppTab[] {
  const key = tabKeyForPath(location.pathname);
  if (!key) return tabs;
  const exists = tabs.some((tab) => tab.key === key);
  const replaced = replacedTabKey(location.state);
  const cleanLocation = withoutReplaceTabState(location);
  const next =
    replaced && replaced !== key && tabs.some((tab) => tab.key === replaced)
      ? tabs
          .filter((tab) => tab.key !== key)
          .map((tab) => (tab.key === replaced ? { key, location: cleanLocation, usedAt } : tab))
      : exists
        ? tabs.map((tab) =>
            tab.key === key
              ? { key, location: isTabSwitch(location.state) ? tab.location : cleanLocation, usedAt }
              : tab
          )
        : [
            ...tabs,
            { key, location: isTabSwitch(location.state) ? { ...location, state: null } : cleanLocation, usedAt },
          ];
  if (next.length <= limit) return next;
  const evict = next.filter((tab) => tab.key !== key).toSorted((a, b) => a.usedAt - b.usedAt)[0];
  return next.filter((tab) => tab !== evict);
}

/** Remove a tab and pick the most recently used remaining tab to show next. */
export function removeTab(tabs: AppTab[], key: string): { tabs: AppTab[]; next: AppTab | null } {
  const rest = tabs.filter((tab) => tab.key !== key);
  const next = [...rest].toSorted((a, b) => b.usedAt - a.usedAt)[0] ?? null;
  return { tabs: rest, next };
}
