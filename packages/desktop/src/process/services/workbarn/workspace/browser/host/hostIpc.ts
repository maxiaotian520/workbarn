import { BrowserWindow, clipboard, Menu } from 'electron';
import type { MenuItemConstructorOptions, WebContents } from 'electron';
import i18n from '@process/services/i18n';
import { USER_GROUP } from '../types';
import type { BrowserCoreApi, BrowserHostApi, GroupId, IpcHandlers, NavigateAction, TabInfo } from '../types';
import type { BrowserHost } from './BrowserHost';
import { rectOf } from './layout';
import { interfaceEntryOf } from './standalone';

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

const required = (payload: Record<string, unknown>, key: string): string => {
  const value = text(payload[key]);
  if (!value) throw new Error(`Browser request needs "${key}".`);
  return value;
};

const windowOf = (sender: WebContents): BrowserWindow => {
  const window = BrowserWindow.fromWebContents(sender);
  if (!window) throw new Error('Browser request without a window.');
  return window;
};

const navigation = (payload: Record<string, unknown>): NavigateAction => {
  const action = text(payload.action);
  if (action === 'url') return { type: 'url', url: required(payload, 'url') };
  if (action === 'back' || action === 'forward' || action === 'reload' || action === 'stop') return { type: action };
  throw new Error(`Unknown browser navigation: ${action}`);
};

/**
 * Requests of the browser chrome (`workbarnAPI.request('browser', { op, … })`).
 *
 * Menus are native (`Menu.popup`): the page is a native view above the interface, so a menu drawn by the interface
 * would open underneath it.
 */
export function hostIpc({ core, host }: { core: BrowserCoreApi; host: BrowserHostApi }): IpcHandlers {
  // A host of another make only has the contract's members; the extras degrade to it.
  const full = host as BrowserHostApi & Partial<BrowserHost>;
  const poppedOut = (groupId: GroupId): boolean => full.isPoppedOut?.(groupId) ?? false;
  const tabOf = (payload: Record<string, unknown>): TabInfo => {
    const tab = core.tab(required(payload, 'tabId'));
    if (!tab) throw new Error('This browser tab no longer exists.');
    return tab;
  };
  const groupLabel = (groupId: GroupId): string => {
    const tabs = core.tabs(groupId);
    const title = core.activeTab(groupId)?.title || tabs[0]?.title || tabs[0]?.url || '';
    const name = groupId === USER_GROUP ? i18n.t('preview.nativeBrowser.groupUser') : title;
    return i18n.t('preview.nativeBrowser.groupLabel', { name, count: tabs.length });
  };

  return {
    'tabs.list': (payload) => {
      const groupId = required(payload, 'groupId');
      return {
        tabs: core.tabs(groupId),
        poppedOut: poppedOut(groupId),
        otherGroups: Object.fromEntries(
          core
            .groups()
            .filter((id) => id !== groupId)
            .map((id) => [id, core.tabs(id).length] as const)
            .filter(([, count]) => count > 0)
        ),
      };
    },
    'tabs.open': (payload, sender) => {
      full.useInterfaceEntry?.(interfaceEntryOf(sender));
      return core.openTab(required(payload, 'groupId'), {
        url: text(payload.url) || undefined,
        activate: payload.activate !== false,
        actor: 'user',
      });
    },
    'tabs.close': async (payload) => {
      await core.closeTab(required(payload, 'tabId'), 'user');
      return null;
    },
    'tabs.activate': (payload) => {
      core.activateTab(tabOf(payload).id);
      return null;
    },
    nav: (payload) => core.navigate(tabOf(payload).id, navigation(payload), 'user'),
    'tabs.mute': (payload) => core.setMuted(tabOf(payload).id, payload.muted !== false),
    'panel.show': (payload, sender) => {
      const window = windowOf(sender);
      const request = {
        owner: required(payload, 'panelId'),
        tabId: text(payload.tabId) || null,
        bounds: rectOf(payload) ?? undefined,
      };
      full.useInterfaceEntry?.(interfaceEntryOf(sender));
      if (full.claim) return full.claim(window, request);
      host.showInPanel(window, request.tabId, request.bounds);
      return { shown: Boolean(request.tabId), poppedOut: false };
    },
    'panel.hide': (payload, sender) => {
      const window = windowOf(sender);
      if (full.release) full.release(window, text(payload.panelId) || undefined);
      else host.showInPanel(window, null);
      return null;
    },
    'pop.out': (payload, sender) => {
      full.useInterfaceEntry?.(interfaceEntryOf(sender));
      host.popOut(tabOf(payload).id);
      return null;
    },
    'pop.in': (payload) => {
      // By tab, or by group (the placeholder of a panel whose group is out in its window).
      const tab = text(payload.tabId) ? core.tab(text(payload.tabId)) : core.activeTab(required(payload, 'groupId'));
      if (tab) host.popIn(tab.id);
      return null;
    },
    'activity.list': (payload) => ({
      entries: core.activity(
        text(payload.groupId) || undefined,
        Number(payload.limit) > 0 ? Number(payload.limit) : 50
      ),
    }),
    'ask.resolve': (payload) => {
      const outcome = text(payload.outcome);
      if (outcome !== 'done' && outcome !== 'cancelled') throw new Error(`Unknown answer: ${outcome}`);
      core.resolveAsk(required(payload, 'tabId'), required(payload, 'attentionId'), outcome);
      return null;
    },
    'tab.menu': (payload, sender) => {
      const tab = tabOf(payload);
      const window = windowOf(sender);
      full.useInterfaceEntry?.(interfaceEntryOf(sender));
      const out = poppedOut(tab.groupId);
      const template: MenuItemConstructorOptions[] = [
        {
          label: i18n.t(out ? 'preview.nativeBrowser.menu.popIn' : 'preview.nativeBrowser.menu.popOut'),
          click: () => (out ? host.popIn(tab.id) : host.popOut(tab.id)),
        },
        { type: 'separator' },
        {
          label: i18n.t('preview.nativeBrowser.menu.copyUrl'),
          enabled: Boolean(tab.url),
          click: () => void clipboard.writeText(core.tab(tab.id)?.url ?? tab.url).catch((): undefined => undefined),
        },
        {
          label: i18n.t('preview.nativeBrowser.menu.reload'),
          click: () => void core.navigate(tab.id, { type: 'reload' }, 'user').catch((): undefined => undefined),
        },
        { type: 'separator' },
        {
          label: i18n.t('preview.nativeBrowser.menu.closeTab'),
          click: () => void core.closeTab(tab.id, 'user').catch((): undefined => undefined),
        },
      ];
      Menu.buildFromTemplate(template).popup({ window });
      return null;
    },
    /** Lets the user look at another group's tabs (another agent's, or their own). Resolves with the chosen group. */
    'group.menu': (payload, sender) => {
      const window = windowOf(sender);
      const current = text(payload.groupId);
      const groups = core.groups().filter((id) => id === current || core.tabs(id).length > 0);
      return new Promise<{ groupId: GroupId | null }>((resolve) => {
        let chosen: GroupId | null = null;
        const template: MenuItemConstructorOptions[] = groups.map((groupId) => ({
          label: groupLabel(groupId),
          type: 'radio',
          checked: groupId === current,
          click: () => {
            chosen = groupId;
          },
        }));
        // The click of an item runs just before or just after the menu reports it closed.
        Menu.buildFromTemplate(template).popup({
          window,
          callback: () => setTimeout(() => resolve({ groupId: chosen }), 50),
        });
      });
    },
  };
}
