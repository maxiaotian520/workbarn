/**
 * Missed finish frames: a conversation shown as answering whose finish frame never arrived (the realtime connection
 * was dropped) is cleared once the backend says it is idle, but only after it has been quiet for a while.
 */

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  conversations: new Map<string, unknown>(),
  reconnected: [] as Array<() => void>,
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    database: {
      getUserConversations: { invoke: vi.fn(() => new Promise(() => {})) },
    },
    conversation: {
      listChanged: { on: () => () => {} },
      responseStream: { on: () => () => {} },
      turnCompleted: { on: () => () => {} },
      confirmation: { remove: { on: () => () => {} } },
    },
    realtime: {
      reconnected: {
        on: (listener: () => void) => {
          hooks.reconnected.push(listener);
          return () => {};
        },
      },
    },
    application: {
      writeRendererLog: { invoke: vi.fn().mockResolvedValue(undefined) },
    },
  },
}));

vi.mock('@/renderer/utils/emitter', () => ({ addEventListener: () => () => {} }));
vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: vi.fn(async (id: string) => hooks.conversations.get(id) ?? null),
}));

import {
  reconcileGeneratingFromRuntime,
  setLastFrameAtForTest,
  settleStaleGenerating,
  STALE_GENERATING_QUIET_MS,
  useConversationListSync,
} from '@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';

const runtime = (is_processing: boolean) => ({
  id: 'x',
  status: 'finished',
  runtime: { is_processing, pending_confirmations: 0 },
});

beforeEach(() => hooks.conversations.clear());

describe('settleStaleGenerating', () => {
  it('clears a quiet conversation the backend says is no longer processing', async () => {
    const { result } = renderHook(() => useConversationListSync());
    act(() => reconcileGeneratingFromRuntime('stale-a', true));
    setLastFrameAtForTest('stale-a', 1_000);
    hooks.conversations.set('stale-a', runtime(false));
    await act(() => settleStaleGenerating(1_000 + STALE_GENERATING_QUIET_MS));
    expect(result.current.isConversationGenerating('stale-a')).toBe(false);
  });

  it('keeps one the backend says is still processing', async () => {
    const { result } = renderHook(() => useConversationListSync());
    act(() => reconcileGeneratingFromRuntime('stale-b', true));
    setLastFrameAtForTest('stale-b', 1_000);
    hooks.conversations.set('stale-b', runtime(true));
    await act(() => settleStaleGenerating(1_000 + STALE_GENERATING_QUIET_MS));
    expect(result.current.isConversationGenerating('stale-b')).toBe(true);
  });

  it('does not ask about one that sent a frame recently', async () => {
    const { result } = renderHook(() => useConversationListSync());
    act(() => reconcileGeneratingFromRuntime('stale-c', true));
    setLastFrameAtForTest('stale-c', 1_000);
    hooks.conversations.set('stale-c', runtime(false));
    await act(() => settleStaleGenerating(1_000 + STALE_GENERATING_QUIET_MS - 1));
    expect(result.current.isConversationGenerating('stale-c')).toBe(true);
  });

  it('clears one whose conversation is gone', async () => {
    const { result } = renderHook(() => useConversationListSync());
    act(() => reconcileGeneratingFromRuntime('stale-d', true));
    setLastFrameAtForTest('stale-d', 0);
    await act(() => settleStaleGenerating(STALE_GENERATING_QUIET_MS));
    expect(result.current.isConversationGenerating('stale-d')).toBe(false);
  });

  it('checks every answering conversation at once when the realtime connection comes back', async () => {
    const { result } = renderHook(() => useConversationListSync());
    act(() => reconcileGeneratingFromRuntime('stale-e', true));
    setLastFrameAtForTest('stale-e', Date.now());
    hooks.conversations.set('stale-e', runtime(false));
    expect(hooks.reconnected.length).toBeGreaterThan(0);
    await act(async () => {
      for (const listener of hooks.reconnected) listener();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.isConversationGenerating('stale-e')).toBe(false);
  });
});
