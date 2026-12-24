/**
 * Tells the desk assistant which conversations are on screen in the main window, so a finished or waiting conversation the
 * user is looking at in Workbarn leaves the desk assistant's list (it counts as seen there too).
 *
 * Each chat view reports its conversation while its element is actually visible (a hidden tab or page is not). The
 * desk assistant's own windows do not report: opening a conversation there is handled by the desk assistant itself.
 */

import { useEffect, type RefObject } from 'react';

/** Changes are gathered for this long before the main process is told. */
export const ON_SCREEN_DELAY_MS = 300;

/** Conversation id → how many visible chat views show it. */
const visible = new Map<string, number>();
let timer: ReturnType<typeof setTimeout> | null = null;
let lastSent = '';

const isDeskPage = (): boolean => window.location.hash.startsWith('#/desk-');

function send(): void {
  timer = null;
  const ids = [...visible.keys()].toSorted();
  const text = JSON.stringify(ids);
  if (text === lastSent || !window.workbarnAPI) return;
  lastSent = text;
  void Promise.resolve(window.workbarnAPI.request('deskAssistantWindow', { op: 'onScreen', conversationIds: ids }))
    // Not knowing about it only keeps a finished conversation listed a little longer.
    .catch((): void => {
      lastSent = '';
    });
}

function changed(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(send, ON_SCREEN_DELAY_MS);
}

function show(conversationId: string): void {
  visible.set(conversationId, (visible.get(conversationId) ?? 0) + 1);
  changed();
}

function hide(conversationId: string): void {
  const count = (visible.get(conversationId) ?? 0) - 1;
  if (count > 0) visible.set(conversationId, count);
  else visible.delete(conversationId);
  changed();
}

/** Reports `conversationId` as on screen while the element of `ref` is visible. */
export function useDeskOnScreen(conversationId: string, ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const element = ref.current;
    if (!conversationId || !element || isDeskPage() || typeof IntersectionObserver === 'undefined') return;
    let shown = false;
    const observer = new IntersectionObserver((records) => {
      const now = records.some((record) => record.isIntersecting);
      if (now === shown) return;
      shown = now;
      if (now) show(conversationId);
      else hide(conversationId);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (shown) hide(conversationId);
    };
  }, [conversationId, ref]);
}

/** Test hook: forget what was reported. */
export function resetDeskOnScreenForTest(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  visible.clear();
  lastSent = '';
}
