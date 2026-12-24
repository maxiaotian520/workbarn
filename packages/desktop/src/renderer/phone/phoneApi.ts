/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { useCallback, useEffect, useRef } from 'react';
import type { PhoneConversation, PhoneConversationView, PhoneErrorCode } from '@/common/types/phoneRemote';

/** `offline`: the computer did not answer at all. */
export class PhoneRequestError extends Error {
  constructor(readonly code: PhoneErrorCode | 'offline') {
    super(code);
  }
}

const TIMEOUT_MS = 45_000;

async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    ...(body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((): never => {
    throw new PhoneRequestError('offline');
  });
  const value = (await response.json().catch((): null => null)) as { error?: PhoneErrorCode } | null;
  if (!response.ok) throw new PhoneRequestError(value?.error ?? 'unavailable');
  return value as T;
}

const at = (id: string): string => `/api/conversations/${encodeURIComponent(id)}`;

export const phoneApi = {
  pair: (code: string) => request<object>('/api/pair', { code }),
  unpair: () => request<object>('/api/unpair', {}),
  session: () => request<{ device: string; language: string }>('/api/session'),
  conversations: () => request<PhoneConversation[]>('/api/conversations'),
  conversation: (id: string, before = '') =>
    request<PhoneConversationView>(at(id) + (before ? `?before=${encodeURIComponent(before)}` : '')),
  send: (id: string, text: string) => request<object>(`${at(id)}/messages`, { text }),
  stop: (id: string) => request<object>(`${at(id)}/stop`, {}),
  approve: (id: string, approval: string, value: string) => request<object>(`${at(id)}/approve`, { approval, value }),
  answer: (id: string, approval: string, answers: string[][] | null) =>
    request<object>(`${at(id)}/answer`, { approval, answers }),
};

/** The i18n key that words a failed request. */
export function errorKey(error: unknown): string {
  const code = error instanceof PhoneRequestError ? error.code : '';
  if (code === 'offline') return 'phone.offline';
  if (code === 'pairingExpired' || code === 'tooManyDevices' || code === 'busy' || code === 'gone')
    return `phone.error.${code}`;
  return 'phone.error.generic';
}

/**
 * Runs `task` now and then `delay()` ms after each run ended, only while the page is on screen; coming back to the
 * page runs it at once. Returns a function that runs it right away.
 */
export function usePolling(task: () => Promise<void>, delay: () => number): () => void {
  const latest = useRef({ task, delay });
  latest.current = { task, delay };
  const wake = useRef<() => void>(() => {});

  useEffect(() => {
    let timer: number | undefined;
    let running = false;
    let again = false;
    let ended = false;
    const run = async (): Promise<void> => {
      window.clearTimeout(timer);
      if (running) {
        again = true;
        return;
      }
      if (document.hidden) return;
      running = true;
      await latest.current.task();
      running = false;
      if (ended) return;
      const wait = again ? 0 : latest.current.delay();
      again = false;
      timer = window.setTimeout((): void => void run(), wait);
    };
    const onVisible = (): void => {
      if (!document.hidden) void run();
    };
    wake.current = () => void run();
    document.addEventListener('visibilitychange', onVisible);
    void run();
    return () => {
      ended = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  return useCallback(() => wake.current(), []);
}
