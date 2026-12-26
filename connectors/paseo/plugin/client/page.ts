import type { PluginScreenParams } from '@getpaseo/plugin/client';
import { useSyncExternalStore } from 'react';
import { words } from './words';

/** A module, or one account, app, project or group in it (`place`). */
type Module = 'messages' | 'apps' | 'projects';
export type Page =
  | { at: 'home' }
  | { at: 'messages' }
  | { at: 'apps' }
  | { at: 'projects' }
  | { at: 'place'; key: string; title: string; hint?: string; from?: Module };

const HOME: Page = { at: 'home' };

export function titleOf(page: Page): string {
  if (page.at === 'place') return page.title;
  return page.at === 'home' ? 'Workbarn' : words[page.at];
}

/** Pages of their own carry where they are in their address, so that going back leads one level up. */
export const toParams = (page: Page): PluginScreenParams => {
  if (page.at !== 'place') return { at: page.at };
  const { at, key, title, hint, from } = page;
  return { at, key, title, ...(hint ? { hint } : {}), ...(from ? { from } : {}) };
};
const isModule = (at?: string): at is Module => at === 'messages' || at === 'apps' || at === 'projects';
export function fromParams({ at, key, title, hint, from }: PluginScreenParams): Page {
  if (at === 'place' && key) return { at, key, title: title ?? '', hint, from: isModule(from) ? from : undefined };
  return isModule(at) ? { at } : HOME;
}

// The side panel's way in. Outside the component: the phone takes the panel away while a conversation is open, and it has
// to come back where it was.
let way: readonly Page[] = [HOME];
const listeners = new Set<() => void>();
function change(next: readonly Page[]) {
  way = next;
  for (const listener of listeners) listener();
}
export const enter = (page: Page) => change([...way, page]);
export const leave = () => change(way.length > 1 ? way.slice(0, -1) : way);

/** A conversation was opened from a page of its own: the side panel over it shows the same list. */
export function follow(page: Page) {
  const above: Page[] = page.at === 'place' && page.from ? [HOME, { at: page.from }] : [HOME];
  change(page.at === 'home' ? above : [...above, page]);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const last = () => way[way.length - 1] ?? HOME;
export const usePage = () => useSyncExternalStore(subscribe, last, last);
