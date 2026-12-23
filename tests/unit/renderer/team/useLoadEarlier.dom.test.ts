/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 *
 * Regression: "load earlier" in a group chat had to be pressed again and again, because one page of the member that
 * holds the merged window back often added no row, or only a few. And opening it must draw a screenful, not
 * everything that is loaded.
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import { useMemo, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { TMessage } from '@/common/chat/chatLib';

import type { MemberPager } from '@renderer/pages/team/groupChat/MemberFeed';
import {
  EARLIER_ROWS,
  loadedWindowStart,
  useLoadEarlier,
  type GroupItem,
} from '@renderer/pages/team/groupChat/timelineItems';

const row = (at: number): TMessage => ({ id: `m${at}`, type: 'text', created_at: at }) as unknown as TMessage;
const itemAt = (at: number): GroupItem => ({ kind: 'user', id: `m${at}`, at }) as unknown as GroupItem;
const IDS = ['a', 'b'];

/** Two members with `pageSize` rows a page; member `a` writes at even times, `b` at odd ones, from 1000 down. */
function useTeam(pageSize: number, total: number, load: (id: string) => boolean) {
  const [pages, setPages] = useState<Record<string, number>>({ a: 1, b: 1 });
  const feeds = useMemo(
    () =>
      Object.fromEntries(
        IDS.map((id, offset) => [
          id,
          Array.from({ length: Math.min(total, pages[id] * pageSize) }, (_, i) => row(1000 - offset - i * 2)),
        ])
      ),
    [pageSize, pages, total]
  );
  const pagers = useMemo(
    () =>
      Object.fromEntries(
        IDS.map((id): [string, MemberPager] => [
          id,
          {
            hasMoreBefore: pages[id] * pageSize < total,
            isLoadingBefore: false,
            loadOlder: async () => {
              if (!load(id)) return false;
              setPages((previous) => ({ ...previous, [id]: previous[id] + 1 }));
              return true;
            },
          },
        ])
      ),
    [load, pageSize, pages, total]
  );
  const start = loadedWindowStart(IDS.map((id) => ({ messages: feeds[id], hasMoreBefore: pagers[id].hasMoreBefore })));
  const loaded = useMemo(
    () =>
      IDS.flatMap((id) => feeds[id])
        .map((message) => itemAt(message.created_at ?? 0))
        .filter((item) => item.at >= start)
        .toSorted((a, b) => a.at - b.at),
    [feeds, start]
  );
  const timeline = useLoadEarlier(IDS, feeds, pagers, loaded);
  return { ...timeline, shown: timeline.items.length };
}

/** Presses "load earlier" and waits until it is done. */
const press = async (result: { current: { loadEarlier: () => Promise<void>; loadingEarlier: boolean } }) => {
  act(() => void result.current.loadEarlier());
  await waitFor(() => expect(result.current.loadingEarlier).toBe(false));
};

describe('load earlier in a merged timeline', () => {
  it('keeps loading until a screenful of new rows shows', async () => {
    const load = vi.fn(() => true);
    const { result } = renderHook(() => useTeam(3, 300, load));
    const before = result.current.shown;
    await press(result);
    expect(result.current.shown).toBeGreaterThanOrEqual(before + EARLIER_ROWS);
  });

  it('opens with the latest rows only and shows loaded ones without asking for a page', async () => {
    const load = vi.fn(() => true);
    const { result } = renderHook(() => useTeam(50, 300, load));
    expect(result.current.shown).toBe(EARLIER_ROWS);
    expect(result.current.items.at(-1)?.at).toBe(1000);
    await press(result);
    expect(result.current.shown).toBe(EARLIER_ROWS * 2);
    expect(load).not.toHaveBeenCalled();
  });

  it('offers rows that are loaded but not shown when no older page exists', async () => {
    const { result } = renderHook(() => useTeam(50, 15, () => true));
    expect(result.current.canLoadEarlier).toBe(true);
    await press(result);
    expect(result.current.shown).toBe(30);
    expect(result.current.canLoadEarlier).toBe(false);
  });

  it('keeps the first row in place when new messages arrive', () => {
    const past = Array.from({ length: 50 }, (_, i) => itemAt(i + 1));
    const { result, rerender } = renderHook(({ loaded }) => useLoadEarlier([], {}, {}, loaded), {
      initialProps: { loaded: past },
    });
    const first = result.current.items[0].id;
    const later = Date.now() + 60_000;
    rerender({ loaded: [...past, itemAt(later), itemAt(later + 1)] });
    expect(result.current.items[0].id).toBe(first);
    expect(result.current.items).toHaveLength(EARLIER_ROWS + 2);
  });

  it('ends at the beginning of the conversation', async () => {
    const { result } = renderHook(() => useTeam(3, 7, () => true));
    await press(result);
    expect(result.current.shown).toBe(14);
    expect(result.current.canLoadEarlier).toBe(false);
  });

  it('stops after a page that failed and can be tried again', async () => {
    const load = vi.fn(() => false);
    const { result } = renderHook(() => useTeam(3, 300, load));
    await press(result);
    expect(load).toHaveBeenCalledTimes(1);
    expect(result.current.canLoadEarlier).toBe(true);
  });
});
