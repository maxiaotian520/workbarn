import { useEffect, useId, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useIsActiveTab } from '@renderer/components/layout/Navigation/AppTabsContext';
import { browserRequest } from './browserApi';
import type { BrowserPanelStatus } from './types';

/** How often the interface is checked for layers lying over the page. */
const COVER_CHECK_MS = 150;

/**
 * Layers of the interface that would otherwise open underneath the page (the page is a native view above the whole
 * interface): dialogs and drawers anywhere, and menus or pickers that reach into the page's area. Tooltips are left
 * alone; hiding the page for a tooltip would be worse than a clipped tooltip.
 */
const DIALOGS = '.arco-modal-wrapper, .arco-drawer-wrapper';
const POPUPS = '.arco-trigger:not(.arco-tooltip)';

const shown = (element: Element): boolean => {
  const style = window.getComputedStyle(element);
  return style.display !== 'none' && style.visibility !== 'hidden';
};

/** True while a layer of the interface lies over `area`. */
export function isCovered(area: DOMRect): boolean {
  for (const dialog of document.querySelectorAll(DIALOGS)) if (shown(dialog)) return true;
  for (const popup of document.querySelectorAll(POPUPS)) {
    if (!shown(popup)) continue;
    const rect = popup.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    if (rect.left < area.right && rect.right > area.left && rect.top < area.bottom && rect.bottom > area.top)
      return true;
  }
  return false;
}

export type NativeSurface = {
  /** Put this on the element whose place the page takes. */
  ref: RefObject<HTMLDivElement | null>;
  /** The host says the tab's group is out in its own window (it does not hand the page to this frame). */
  refused: boolean;
};

/**
 * Keeps the main process informed where the page of `tabId` belongs: at the placeholder's place while this frame is
 * on screen, nowhere (parked) while it is not — the app tab is in the background, a dialog lies over it, or the frame
 * is gone. The place is read every frame rather than on resize only, so the page also follows when things beside it
 * move (a side bar collapsing, a split being dragged).
 */
export function useNativeSurface(tabId: string | undefined, enabled: boolean, askAgainKey = 0): NativeSurface {
  const ref = useRef<HTMLDivElement | null>(null);
  const panelId = useId();
  const tabActive = useIsActiveTab();
  const [refused, setRefused] = useState(false);
  const wanted = Boolean(tabId) && enabled && tabActive;
  // Read by the running loop, so switching tabs is one request (the host swaps the pages without a gap).
  const shownTab = useRef(tabId);
  shownTab.current = tabId;

  useEffect(() => {
    setRefused(false);
    if (!wanted) return undefined;
    let stopped = false;
    let sent = '';
    let covered = false;
    let coverCheckedAt = 0;
    let frame = 0;
    const report = (): void => {
      const element = ref.current;
      if (stopped || !element) return;
      const tab = shownTab.current;
      const rect = element.getBoundingClientRect();
      const now = Date.now();
      if (now - coverCheckedAt >= COVER_CHECK_MS) {
        coverCheckedAt = now;
        covered = isCovered(rect);
      }
      const visible = Boolean(tab) && !covered && rect.width >= 1 && rect.height >= 1;
      const place = [rect.x, rect.y, rect.width, rect.height].map((value) => Math.round(value));
      const next = visible ? `${tab}@${place.join(',')}` : '';
      if (next === sent) return;
      sent = next;
      if (!visible) {
        void browserRequest('panel.hide', { panelId }).catch((): undefined => undefined);
        return;
      }
      const [x, y, width, height] = place;
      void browserRequest<BrowserPanelStatus>('panel.show', { panelId, tabId: tab, x, y, width, height })
        .then((status) => {
          if (!stopped) setRefused(Boolean(status?.poppedOut));
        })
        .catch((): undefined => undefined);
    };
    const loop = (): void => {
      report();
      if (!stopped) frame = window.requestAnimationFrame(loop);
    };
    loop();
    return () => {
      stopped = true;
      window.cancelAnimationFrame(frame);
      void browserRequest('panel.hide', { panelId }).catch((): undefined => undefined);
    };
    // `askAgainKey`: the frames changed (a group went out to or came back from its window), so ask afresh.
  }, [wanted, panelId, askAgainKey]);

  return { ref, refused };
}
