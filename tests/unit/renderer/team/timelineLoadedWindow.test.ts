/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 *
 * Regression: in a conversation continued by another agent (or a group chat), "load earlier" seemed to do nothing.
 * The short first part was loaded in full and showed its oldest rows at the top; older pages of the long part landed
 * in the middle of the merged timeline, out of sight. The timeline now shows only the time every part has loaded.
 */

import { describe, expect, it } from 'vitest';
import type { TMessage } from '@/common/chat/chatLib';
import type { GroupMember } from '@renderer/pages/team/groupChat/groupRound';
import {
  buildGroupTimeline,
  feedsAtWindowStart,
  loadedWindowStart,
  withinLoadedWindow,
} from '@renderer/pages/team/groupChat/timelineItems';

const member = (id: string): GroupMember => ({ slotId: id, conversationId: id, name: id, isLeader: false });
const text = (id: string, at: number, position: 'left' | 'right' = 'left'): TMessage =>
  ({
    id,
    msg_id: id,
    conversation_id: 'x',
    type: 'text',
    position,
    content: { content: id },
    created_at: at,
  }) as unknown as TMessage;

// First part (fully loaded): 9 → 14. Second part: older pages not loaded yet, newest page is 100 → 120.
const root = [text('r1', 9, 'right'), text('r2', 10), text('r3', 14)];
const part = [text('p1', 100, 'right'), text('p2', 110), text('p3', 120)];

describe('merged timeline shows only the loaded window', () => {
  it('starts at the oldest loaded row of a part that still has older pages', () => {
    expect(
      loadedWindowStart([
        { messages: root, hasMoreBefore: false },
        { messages: part, hasMoreBefore: true },
      ])
    ).toBe(100);
  });

  it('holds back the fully loaded part until the other part has loaded back to it', () => {
    const items = buildGroupTimeline(
      [
        { member: member('root'), messages: root },
        { member: member('part'), messages: part },
      ],
      []
    );
    const shown = withinLoadedWindow(items, 100);
    expect(shown.map((item) => item.id)).toEqual(['part:p1', 'part:p2', 'part:p3']);

    // "Load earlier" brought the second part's first page (16 → 90): the window now starts at 16 …
    const older = [text('p0', 16, 'right'), text('p00', 90), ...part];
    const start = loadedWindowStart([
      { messages: root, hasMoreBefore: false },
      { messages: older, hasMoreBefore: false },
    ]);
    expect(start).toBe(0);
    // … and with everything loaded, the whole conversation shows, oldest at the top.
    const all = withinLoadedWindow(
      buildGroupTimeline(
        [
          { member: member('root'), messages: root },
          { member: member('part'), messages: older },
        ],
        []
      ),
      start
    );
    expect(all[0].id).toBe('root:r1');
    expect(all.at(-1)?.id).toBe('part:p3');
  });

  it('newly loaded older rows appear at the top, never in the middle', () => {
    const page1 = part;
    const page2 = [text('p-1', 60, 'right'), text('p-2', 70), ...part];
    const view = (messages: TMessage[], more: boolean) =>
      withinLoadedWindow(
        buildGroupTimeline(
          [
            { member: member('root'), messages: root },
            { member: member('part'), messages },
          ],
          []
        ),
        loadedWindowStart([
          { messages: root, hasMoreBefore: false },
          { messages, hasMoreBefore: more },
        ])
      ).map((item) => item.id);
    const before = view(page1, true);
    const after = view(page2, true);
    // Everything shown before is still there, in the same order, at the end; the new rows are above it.
    expect(after.slice(after.length - before.length)).toEqual(before);
    expect(after.slice(0, 2)).toEqual(['part:p-1', 'part:p-2']);
  });

  it('holds nothing back when no part has older pages or a part has not loaded yet', () => {
    expect(loadedWindowStart([{ messages: root, hasMoreBefore: false }])).toBe(0);
    expect(loadedWindowStart([{ messages: [], hasMoreBefore: true }])).toBe(0);
    const items = buildGroupTimeline([{ member: member('root'), messages: root }], []);
    expect(withinLoadedWindow(items, 0)).toBe(items);
  });
});

describe('feeds that hold the window back', () => {
  it('names only the feed whose oldest loaded row is where the window starts', () => {
    const older = { id: 'older', messages: [text('o1', 50)], hasMoreBefore: true };
    const newest = { id: 'newest', messages: part, hasMoreBefore: true };
    const complete = { id: 'complete', messages: root, hasMoreBefore: false };
    expect(feedsAtWindowStart([older, newest, complete]).map((feed) => feed.id)).toEqual(['newest']);
  });

  it('is empty when every feed is loaded in full', () => {
    expect(feedsAtWindowStart([{ messages: root, hasMoreBefore: false }])).toEqual([]);
  });
});
