import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { getSendBoxDraftHook, moveSendBoxDraft } from '@/renderer/hooks/chat/useSendBoxDraft';
import type { TMessage } from '@/common/chat/chatLib';

type Listener = (event: Record<string, unknown>) => void;
type Channel = 'status' | 'childDone' | 'childCancelled' | 'slotWork';
const bus = vi.hoisted(() => {
  const listeners: Record<string, Array<(event: Record<string, unknown>) => void>> = {
    status: [],
    childDone: [],
    childCancelled: [],
    slotWork: [],
  };
  const emitter = (name: string) => ({
    on: (fn: (event: Record<string, unknown>) => void) => {
      listeners[name].push(fn);
      return () => {
        listeners[name] = listeners[name].filter((item) => item !== fn);
      };
    },
  });
  return { listeners, emitter, send: vi.fn(), sendToAgent: vi.fn(), messages: vi.fn(), runState: vi.fn() };
});
vi.mock('@/common', () => ({
  ipcBridge: {
    team: {
      agentStatusChanged: bus.emitter('status'),
      childTurnCompleted: bus.emitter('childDone'),
      childTurnCancelled: bus.emitter('childCancelled'),
      slotWorkChanged: bus.emitter('slotWork'),
      getRunState: { invoke: bus.runState },
      sendMessage: { invoke: bus.send },
      sendMessageToAgent: { invoke: bus.sendToAgent },
    },
    database: { getConversationMessages: { invoke: bus.messages } },
  },
}));
const emit = (name: Channel, event: Record<string, unknown>): void =>
  [...bus.listeners[name]].forEach((fn: Listener) => fn(event));
const listenerCount = (): number => Object.values(bus.listeners).reduce((sum, list) => sum + list.length, 0);
import {
  draftNote,
  GroupRoundError,
  integrateNote,
  reviewNote,
  runGroupRound,
  type GroupMember,
  type GroupRoundDeps,
  type GroupRoundRecord,
} from '@/renderer/pages/team/groupChat/groupRound';
import {
  buildGroupTimeline,
  latestQuotaNotice,
  withoutQuotaNotices,
} from '@/renderer/pages/team/groupChat/timelineItems';
import {
  beginGroupRound,
  clearSavedGroupRound,
  deliverAndWait,
  firstBusyMember,
  readGroupChatEnabled,
  readGroupRound,
  readSavedGroupRound,
  readTeamAuto,
  replyTextAfter,
  saveGroupRound,
  saveGroupRoundStep,
  setGroupChatEnabled,
  setTeamAuto,
  teamRoundDeps,
} from '@/renderer/pages/team/groupChat/groupChatStore';
import { buildTeamSendRuntime } from '@/renderer/pages/team/components/teamSendRuntime';
import {
  CATCH_UP_INTRO,
  CATCH_UP_LIMIT,
  autoMember,
  catchUpContext,
  withCatchUp,
} from '@/renderer/pages/team/groupChat/teamHandoff';

const claude: GroupMember = { slotId: 's-claude', conversationId: 'c-claude', name: 'Claude Code', isLeader: true };
const codex: GroupMember = { slotId: 's-codex', conversationId: 'c-codex', name: 'Codex', isLeader: false };
const kimi: GroupMember = { slotId: 's-two', conversationId: 'c-two', name: 'Claude Code 2', isLeader: false };
const texts = {
  reviewLabel: (name: string) => `review ${name}`,
  integrateLabel: (names: string) => `combine ${names}`,
};

/** A step the test finishes by hand: resolve() or reject() the member's turn. */
type Step = { member: string; input: string; resolve: () => void; reject: (error: Error) => void };

function fakeDeps(replies: Record<string, string[]>, { manual = false }: { manual?: boolean } = {}) {
  const log: string[] = [];
  const records: GroupRoundRecord[] = [];
  const sent: Array<{ member: string; input: string; files: unknown[] }> = [];
  const steps: Step[] = [];
  let clock = 1000;
  const deps: GroupRoundDeps = {
    now: () => (clock += 10),
    record: (entry) => records.push(entry),
    deliver: (member, input, files, { onAccepted }) => {
      log.push(`deliver:${member.name}`);
      sent.push({ member: member.name, input, files });
      onAccepted?.();
      if (!manual) return Promise.resolve();
      return new Promise<void>((resolve, reject) => steps.push({ member: member.name, input, resolve, reject }));
    },
    replyAfter: async (member) => replies[member.name]?.shift() ?? '',
    onPhase: (phase) => log.push(`phase:${phase}`),
    onReviewFailed: (member) => log.push(`reviewFailed:${member.name}`),
    onQuota: (member) => log.push(`quota:${member.name}`),
  };
  return { deps, log, records, sent, steps };
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

describe('a group chat round', () => {
  it('drafts, has every other member review in parallel, then integrates', async () => {
    const { deps, log, records, sent } = fakeDeps({
      'Claude Code': ['Use a lock file.', 'Final: use a lock file and retry on EBUSY.'],
      Codex: ['Right, but add a retry on EBUSY.'],
      'Claude Code 2': ['Looks good.'],
    });
    const files = [{ source: 'local', path: 'D:/a.txt' }] as never[];
    const onHandedOff = vi.fn();
    await runGroupRound(
      {
        host: claude,
        others: [codex, kimi],
        question: 'How do I stop the race?',
        files,
        signal: new AbortController().signal,
        onHandedOff,
      },
      deps,
      texts
    );

    expect(log).toEqual([
      'phase:draft',
      'deliver:Claude Code',
      'phase:review',
      'deliver:Codex',
      'deliver:Claude Code 2',
      'phase:integrate',
      'deliver:Claude Code',
    ]);
    // The send box is released once, when the user's own question was accepted.
    expect(onHandedOff).toHaveBeenCalledTimes(1);
    expect(records.map((record) => [record.conversationId, record.kind, record.text])).toEqual([
      ['c-claude', 'question', 'How do I stop the race?'],
      ['c-codex', 'review', 'review Claude Code'],
      ['c-two', 'review', 'review Claude Code'],
      ['c-claude', 'integrate', 'combine Codex, Claude Code 2'],
    ]);
    // Only the user's own question carries their attachments.
    expect(sent.map((entry) => entry.files.length)).toEqual([1, 0, 0, 0]);
    // Reviewers see the question and the draft; the host sees both reviews.
    expect(sent[1].input).toContain('How do I stop the race?');
    expect(sent[1].input).toContain('Use a lock file.');
    expect(sent[3].input).toContain("Codex's review:\nRight, but add a retry on EBUSY.");
    expect(sent[3].input).toContain("Claude Code 2's review:\nLooks good.");
    // The visible part stays short; the instructions ride in the hidden block.
    expect(sent[1].input.startsWith('review Claude Code\n\n<!--workbarn-project-memory:v1-->')).toBe(true);
  });

  it('with nobody else in the group it is just the draft', async () => {
    const { deps, records } = fakeDeps({ 'Claude Code': ['Answer.'] });
    await runGroupRound(
      { host: claude, others: [], question: 'Hi', signal: new AbortController().signal },
      deps,
      texts
    );
    expect(records.map((record) => record.kind)).toEqual(['question']);
  });

  it('stops the round when the draft fails, instead of reviewing nothing', async () => {
    const { deps, log } = fakeDeps({});
    deps.deliver = vi.fn(async () => {
      throw new GroupRoundError('failed', 'Claude Code');
    });
    await expect(
      runGroupRound(
        { host: claude, others: [codex], question: 'Hi', signal: new AbortController().signal },
        deps,
        texts
      )
    ).rejects.toMatchObject({ code: 'failed', memberName: 'Claude Code' });
    expect(log).not.toContain('phase:review');
  });

  it('waits for every reviewer when one fails, then integrates the reviews that came back', async () => {
    const { deps, log, sent, steps } = fakeDeps(
      { 'Claude Code': ['Draft.', 'Final.'], 'Claude Code 2': ['Add a retry.'] },
      { manual: true }
    );
    let ended = false;
    const round = runGroupRound(
      { host: claude, others: [codex, kimi], question: 'Q', signal: new AbortController().signal },
      deps,
      texts
    ).finally(() => {
      ended = true;
    });
    await flush();
    steps[0].resolve();
    await flush();
    // Codex fails at once while Claude Code 2 is still reviewing: nothing moves on yet.
    steps[1].reject(new GroupRoundError('failed', 'Codex'));
    await flush();
    expect(log).not.toContain('phase:integrate');
    expect(ended).toBe(false);
    steps[2].resolve();
    await flush();
    expect(log).toContain('reviewFailed:Codex');
    expect(log.at(-1)).toBe('deliver:Claude Code');
    expect(sent[3].input.startsWith('combine Claude Code 2\n')).toBe(true);
    expect(sent[3].input).toContain("Claude Code 2's review:\nAdd a retry.");
    expect(sent[3].input).toContain('Codex could not review this time.');
    steps[3].resolve();
    await round;
  });

  it('fails without a final answer when no reviewer came back', async () => {
    const { deps, log, steps } = fakeDeps({ 'Claude Code': ['Draft.'] }, { manual: true });
    const round = runGroupRound(
      { host: claude, others: [codex], question: 'Q', signal: new AbortController().signal },
      deps,
      texts
    );
    await flush();
    steps[0].resolve();
    await flush();
    steps[1].reject(new GroupRoundError('timeout', 'Codex'));
    await expect(round).rejects.toMatchObject({ code: 'timeout' });
    expect(log).not.toContain('phase:integrate');
    // The failure is reported once, as the round's error, not also as a skipped review.
    expect(log).not.toContain('reviewFailed:Codex');
  });

  it('treats a step without answer text as failed, so nobody reviews an empty draft', async () => {
    const { deps, log } = fakeDeps({ 'Claude Code': ['   '] });
    await expect(
      runGroupRound({ host: claude, others: [codex], question: 'Q', signal: new AbortController().signal }, deps, texts)
    ).rejects.toMatchObject({ code: 'empty', memberName: 'Claude Code' });
    expect(log).not.toContain('phase:review');
  });

  it('skips a reviewer who wrote no review and integrates the others', async () => {
    const { deps, log, sent } = fakeDeps({
      'Claude Code': ['Draft.', 'Final.'],
      Codex: [''],
      'Claude Code 2': ['Looks good.'],
    });
    await runGroupRound(
      { host: claude, others: [codex, kimi], question: 'Q', signal: new AbortController().signal },
      deps,
      texts
    );
    expect(log).toContain('reviewFailed:Codex');
    expect(sent[3].input).toContain('Codex could not review this time.');
  });

  it('does not start while a member is still busy with other work, so its reply cannot mix in', async () => {
    const { deps, log } = fakeDeps({ 'Claude Code': ['Draft.'] });
    deps.firstBusy = async (members) => members.find((member) => member.name === 'Codex');
    await expect(
      runGroupRound({ host: claude, others: [codex], question: 'Q', signal: new AbortController().signal }, deps, texts)
    ).rejects.toMatchObject({ code: 'busy', memberName: 'Codex' });
    expect(log).toEqual([]);
  });

  it('asks nobody else once the round is cancelled', async () => {
    const { deps, log, steps } = fakeDeps({ 'Claude Code': ['Draft.'] }, { manual: true });
    const controller = new AbortController();
    const round = runGroupRound(
      { host: claude, others: [codex], question: 'Q', signal: controller.signal },
      deps,
      texts
    );
    await flush();
    controller.abort();
    steps[0].resolve();
    await expect(round).rejects.toMatchObject({ code: 'cancelled' });
    expect(log).toEqual(['phase:draft', 'deliver:Claude Code']);
  });

  it('saves each step when it is sent and again with its reply, so a restart can resume the round', async () => {
    const { deps } = fakeDeps({ 'Claude Code': ['Draft.', 'Final.'], Codex: ['Add X.'] });
    const saved: Array<[string, unknown]> = [];
    deps.onStep = (key, step) => saved.push([key, step]);
    await runGroupRound(
      { host: claude, others: [codex], question: 'Q', signal: new AbortController().signal },
      deps,
      texts
    );
    expect(saved.map(([key, step]) => [key, (step as { reply?: string }).reply ?? null])).toEqual([
      ['question:s-claude', null],
      ['question:s-claude', 'Draft.'],
      ['review:s-codex', null],
      ['review:s-codex', 'Add X.'],
      ['integrate:s-claude', null],
      ['integrate:s-claude', 'Final.'],
    ]);
  });

  it('after a restart goes on where it stopped: keeps answered steps, waits for a sent one, asks the rest', async () => {
    // Cut off while Codex was reviewing: the draft is answered, the review was sent but not read yet.
    const { deps, log, sent } = fakeDeps({ Codex: ['Add a retry.'], 'Claude Code': ['Final with retry.'] });
    const waited: string[] = [];
    deps.waitIdle = async (member) => {
      waited.push(member.name);
    };
    deps.wasDelivered = async () => true;
    deps.firstBusy = vi.fn(async () => codex);
    await runGroupRound(
      {
        host: claude,
        others: [codex],
        question: 'How do I stop the race?',
        signal: new AbortController().signal,
        resume: {
          'question:s-claude': { at: 1000, visible: 'How do I stop the race?', reply: 'Use a lock file.' },
          'review:s-codex': { at: 2000, visible: 'review Claude Code' },
        },
      },
      deps,
      texts
    );
    // A member still busy with the round's own step does not stop a resumed round.
    expect(deps.firstBusy).not.toHaveBeenCalled();
    expect(waited).toEqual(['Codex']);
    // Nobody is asked the question or the review again; only the final answer is still asked.
    expect(log).toEqual(['phase:draft', 'phase:review', 'phase:integrate', 'deliver:Claude Code']);
    expect(sent[0].input).toContain("Codex's review:\nAdd a retry.");
  });

  it('after a restart sends a step again that never reached the member', async () => {
    const { deps, log } = fakeDeps({ 'Claude Code': ['Draft.', 'Final.'], Codex: ['Ok.'] });
    deps.waitIdle = vi.fn(async () => {});
    deps.wasDelivered = async () => false;
    await runGroupRound(
      {
        host: claude,
        others: [codex],
        question: 'Q',
        signal: new AbortController().signal,
        resume: { 'question:s-claude': { at: 1000, visible: 'Q' } },
      },
      deps,
      texts
    );
    expect(deps.waitIdle).not.toHaveBeenCalled();
    expect(log.filter((entry) => entry.startsWith('deliver:'))).toEqual([
      'deliver:Claude Code',
      'deliver:Codex',
      'deliver:Claude Code',
    ]);
  });

  it('tells members to cooperate and answer directly, overriding team reporting rules for this message', () => {
    expect(draftNote(['Codex'])).toMatch(/do not delegate/);
    expect(draftNote(['Codex'])).toMatch(/not as rivals/);
    const review = reviewNote('Q', 'Claude Code', 'A');
    expect(review).toMatch(/Correct anything wrong/);
    expect(review).toMatch(/Skip style nitpicks/);
    expect(review).toMatch(/takes priority over any team rule/);
    expect(review).toMatch(/do not send team messages, create or update tasks, or spawn agents/);
    expect(review).toMatch(/Write your review yourself as your reply/);
    // The material is in the message itself: no hunting in team messages, no "standing by".
    expect(review).toMatch(/This review is your task now, even if your task board is empty/);
    expect(review).toMatch(/do not reply that you are standing by/);
    expect(review).toMatch(/name exactly what is missing/);
    expect(review.indexOf('This review is your task now')).toBeLessThan(review.indexOf('User request:'));
    expect(integrateNote([{ name: 'Codex', text: 'fix' }])).toMatch(/ONE complete answer/);
  });
});

const text = (
  id: string,
  position: 'left' | 'right',
  content: string,
  created_at: number,
  extra: Record<string, unknown> = {}
): TMessage => ({ id, type: 'text', position, created_at, content: { content, ...extra } }) as never;
const tool = (id: string, created_at: number): TMessage =>
  ({ id, type: 'acp_tool_call', position: 'left', created_at, content: {} }) as never;
const label = (items: ReturnType<typeof buildGroupTimeline>): string[] =>
  items.map((item) =>
    item.kind === 'reply'
      ? `reply:${item.from.name}:${item.phase}`
      : item.kind === 'user'
        ? `user:${item.to.name}`
        : item.kind === 'routed'
          ? `routed:${item.to.name}:${item.routed}`
          : item.kind === 'teammate'
            ? `teammate:${item.fromName}->${item.to.name}`
            : `scheduled:${item.to.name}:${item.name}:${item.messages.length}`
  );

describe('the group timeline', () => {
  it('merges members by time and labels who said what in which phase', () => {
    const records: GroupRoundRecord[] = [
      { conversationId: 'c-claude', kind: 'question', text: 'Fix the race', at: 100 },
      { conversationId: 'c-codex', kind: 'review', text: 'review Claude Code', at: 300 },
      { conversationId: 'c-claude', kind: 'integrate', text: 'combine Codex', at: 500 },
    ];
    const items = buildGroupTimeline(
      [
        {
          member: claude,
          messages: [
            text('m1', 'right', 'Fix the race', 101),
            tool('t1', 150),
            text('m2', 'left', 'Draft answer', 200),
            text('m5', 'right', 'combine Codex', 501),
            text('m6', 'left', 'Final answer', 600),
          ],
        },
        {
          member: codex,
          messages: [
            text('m3', 'right', 'review Claude Code', 301),
            text('m4', 'left', 'Add a retry', 400),
            text('m7', 'left', 'Please check auth.ts', 700, { teammateMessage: true, senderName: 'Claude Code' }),
          ],
        },
      ],
      records
    );
    expect(label(items)).toEqual([
      'user:Claude Code',
      'reply:Claude Code:draft',
      'routed:Codex:review',
      'reply:Codex:review',
      'routed:Claude Code:integrate',
      'reply:Claude Code:final',
      'teammate:Claude Code->Codex',
    ]);
  });

  it('shows a message you typed straight to a member as yours, with no phase on the reply', () => {
    const items = buildGroupTimeline(
      [{ member: codex, messages: [text('m1', 'right', 'Just you, Codex', 10), text('m2', 'left', 'Sure', 20)] }],
      [{ conversationId: 'c-claude', kind: 'question', text: 'Just you, Codex', at: 10 }]
    );
    expect(items.map((item) => item.kind)).toEqual(['user', 'reply']);
    expect(items[1].kind === 'reply' && items[1].phase).toBeUndefined();
  });

  describe('with a scheduled task running in a member conversation', () => {
    const trigger = (id: string, created_at: number): TMessage =>
      ({
        ...text(id, 'right', '[Scheduled Task Execution]\nTask: Daily GPU prices\nSchedule: 10:00\n\nGo', created_at),
        hidden: true,
      }) as never;
    const permission = { id: 'p1', type: 'acp_permission', position: 'left', created_at: 125, content: {} } as never;
    const feeds = [
      {
        member: claude,
        messages: [
          text('c1', 'left', 'Before', 90),
          trigger('c2', 100),
          text('c3', 'left', 'Reading rules', 110),
          permission,
          text('c4', 'left', 'Two new offers', 130),
          text('c5', 'right', 'Thanks', 140),
          text('c6', 'left', 'Welcome', 150),
        ],
      },
      {
        member: codex,
        messages: [text('x1', 'right', 'Draft the mail', 115), text('x2', 'left', 'Here it is', 120)],
      },
    ];

    it('folds the run into one row where it started, so only the member you asked answers', () => {
      const items = buildGroupTimeline(feeds, [], { foldScheduled: true });
      expect(label(items)).toEqual([
        'reply:Claude Code:undefined',
        'scheduled:Claude Code:Daily GPU prices:2',
        'user:Codex',
        'reply:Codex:undefined',
        // Waits for the user, so it is not hidden in the fold.
        'reply:Claude Code:undefined',
        'user:Claude Code',
        'reply:Claude Code:undefined',
      ]);
      expect(items[4].kind === 'reply' && items[4].message.type).toBe('acp_permission');
    });

    it('leaves the rows alone where folding is not asked for, and a visible message quoting a task', () => {
      expect(buildGroupTimeline(feeds, []).some((item) => item.kind === 'scheduled')).toBe(false);
      const quoted = text('q1', 'right', '[Scheduled Task Execution]\nTask: x', 10);
      const items = buildGroupTimeline([{ member: codex, messages: [quoted] }], [], { foldScheduled: true });
      expect(label(items)).toEqual(['user:Codex']);
    });

    it('ends the run at a message from a teammate', () => {
      const teammate = {
        ...text('t1', 'left', 'please check', 120),
        content: { content: 'please check', teammateMessage: true, senderName: 'Codex' },
      } as never;
      const items = buildGroupTimeline(
        [{ member: claude, messages: [trigger('c2', 100), teammate, text('c4', 'left', 'Checked', 130)] }],
        [],
        { foldScheduled: true }
      );
      expect(label(items)).toEqual([
        'scheduled:Claude Code:Daily GPU prices:0',
        'teammate:Codex->Claude Code',
        'reply:Claude Code:undefined',
      ]);
    });

    it('tells the others the result only, and does not count the run as having read the chat', () => {
      const items = buildGroupTimeline(
        [
          {
            member: claude,
            messages: [trigger('c2', 100), text('c3', 'left', 'Reading', 110), text('c4', 'left', 'Two offers', 130)],
          },
          {
            member: codex,
            messages: [text('x1', 'right', 'Draft the mail', 50), text('x2', 'left', 'Here it is', 60)],
          },
        ],
        [],
        { foldScheduled: true }
      );
      const forCodex = catchUpContext(items, codex);
      expect(forCodex).toContain('Claude Code (scheduled task "Daily GPU prices"): Two offers');
      expect(forCodex).not.toContain('Reading');
      expect(catchUpContext(items, claude)).toContain('Here it is');
    });
  });

  it('does not mistake a request starting with your short question for your question', () => {
    const items = buildGroupTimeline(
      [
        {
          member: claude,
          messages: [
            text('m1', 'right', '请', 100),
            text('m2', 'left', 'Draft', 150),
            text('m3', 'right', '请把审核意见合并', 200),
            text('m4', 'left', 'Final', 250),
          ],
        },
      ],
      [
        { conversationId: 'c-claude', kind: 'question', text: '请', at: 100 },
        { conversationId: 'c-claude', kind: 'integrate', text: '请把审核意见合并', at: 200 },
      ]
    );
    expect(label(items)).toEqual([
      'user:Claude Code',
      'reply:Claude Code:draft',
      'routed:Claude Code:integrate',
      'reply:Claude Code:final',
    ]);
  });

  it('matches each routed bubble to the closest record when two rounds send the same request', () => {
    const items = buildGroupTimeline(
      [
        {
          member: codex,
          messages: [text('a', 'right', 'review Claude Code', 1_001), text('b', 'right', 'review Claude Code', 61_001)],
        },
      ],
      [
        { conversationId: 'c-codex', kind: 'review', text: 'review Claude Code', at: 1_000 },
        { conversationId: 'c-codex', kind: 'review', text: 'review Claude Code', at: 61_000 },
      ]
    );
    expect(items.map((item) => item.kind)).toEqual(['routed', 'routed']);
  });
});

describe('reading a member reply', () => {
  it('joins the reply text written after the request and ignores teammate notes and older turns', () => {
    const items = [
      text('old', 'left', 'old answer', 50_000),
      text('q', 'right', 'question', 100_000),
      text('a1', 'left', 'part one', 120_000),
      text('n', 'left', 'note from Claude', 130_000, { teammateMessage: true }),
      text('a2', 'left', 'part two', 140_000),
    ];
    expect(replyTextAfter(items, 100_000)).toBe('part one\n\npart two');
  });

  it('starts right after the bubble of this step, so an answer that ended just before is left out', () => {
    const items = [
      // The previous step's answer ended a moment before this request was recorded.
      text('prev', 'left', 'previous answer tail', 99_700),
      text('q', 'right', 'review Claude Code', 100_050),
      text('a1', 'left', 'the review', 100_400),
    ];
    expect(replyTextAfter(items, 100_000)).toBe('previous answer tail\n\nthe review');
    expect(replyTextAfter(items, 100_000, 'review Claude Code')).toBe('the review');
  });

  it('ends at the next request, so a later unrelated answer is not taken as this reply', () => {
    const items = [
      text('q', 'right', 'review Claude Code', 100_050),
      text('a1', 'left', 'the review', 100_400),
      text('q2', 'right', 'something else', 101_000),
      text('a2', 'left', 'unrelated answer', 101_500),
    ];
    expect(replyTextAfter(items, 100_000, 'review Claude Code')).toBe('the review');
  });
});

const ack = (runId: string, status = 'accepted') => ({
  enqueue_status: 'accepted',
  message_id: 'mail-1',
  run: { team_id: 'team-1', team_run_id: runId, status },
});
const child = (slotId: string, runId: string, status: string, turn = `turn-${runId}`) => ({
  team_id: 'team-1',
  team_run_id: runId,
  slot_id: slotId,
  turn_id: turn,
  status,
});
const work = (slotId: string, state: string, blocked_reason: string | null = null) => ({
  slot_id: slotId,
  state,
  queued_foreground_count: state === 'queued' ? 1 : 0,
  queued_background_count: 0,
  active_turn_id: state === 'running' ? 'turn-x' : null,
  blocked_reason,
});
/** What the backend's work state says for each slot right now. */
const slotState: Record<string, ReturnType<typeof work>> = {};
const setWork = (slotId: string, state: string, blocked: string | null = null): void => {
  slotState[slotId] = work(slotId, state, blocked);
};
/** Lets debounced work-state reads run. */
const settleChecks = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(250);
  await flush();
};

describe('the real team transport', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const key of Object.keys(slotState)) delete slotState[key];
    bus.runState.mockImplementation(async () => ({ active_run: null, slot_work: Object.values(slotState) }));
  });
  afterEach(() => {
    vi.useRealTimers();
    bus.send.mockReset();
    bus.sendToAgent.mockReset();
    bus.messages.mockReset();
    bus.runState.mockReset();
    expect(listenerCount()).toBe(0);
  });
  const deps = teamRoundDeps('team-1');
  const options = () => ({ signal: new AbortController().signal });

  it('sends to the leader through the team and to others directly, and ends once the member is idle', async () => {
    bus.send.mockResolvedValue(ack('run-1'));
    bus.sendToAgent.mockResolvedValue(ack('run-2'));
    setWork('s-claude', 'running');
    setWork('s-codex', 'queued');
    const toLeader = deps.deliver(claude, 'hi', [], options());
    const toCodex = deps.deliver(codex, 'hi', [], options());
    await settleChecks();
    expect(bus.send).toHaveBeenCalledWith({ team_id: 'team-1', input: 'hi', files: [] });
    expect(bus.sendToAgent).toHaveBeenCalledWith({ team_id: 'team-1', slot_id: 's-codex', input: 'hi', files: [] });
    setWork('s-claude', 'idle');
    setWork('s-codex', 'idle');
    emit('childDone', child('s-claude', 'run-1', 'completed'));
    emit('childDone', child('s-codex', 'run-2', 'completed'));
    await settleChecks();
    await expect(toLeader).resolves.toBeUndefined();
    await expect(toCodex).resolves.toBeUndefined();
  });

  it('does not end when an older turn of the same member in the same run ends while this message is still queued', async () => {
    bus.sendToAgent.mockResolvedValue(ack('run-1', 'running'));
    setWork('s-codex', 'running');
    let done = false;
    const waiting = deps.deliver(codex, 'hi', [], options()).then(() => {
      done = true;
    });
    await settleChecks();
    // The old batch of run-1 ends, but this message is still waiting in the member's queue.
    setWork('s-codex', 'queued');
    emit('childDone', child('s-codex', 'run-1', 'completed', 'turn-old'));
    await settleChecks();
    expect(done).toBe(false);
    setWork('s-codex', 'running');
    emit('slotWork', { team_id: 'team-1', slot_work: work('s-codex', 'running') });
    await settleChecks();
    expect(done).toBe(false);
    setWork('s-codex', 'idle');
    emit('childDone', child('s-codex', 'run-1', 'completed', 'turn-new'));
    await settleChecks();
    await waiting;
  });

  it('does not end on turn ends that arrive before the send returns, only once the member is idle after it', async () => {
    let answer: (value: unknown) => void = () => {};
    bus.sendToAgent.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const onAccepted = vi.fn();
    let done = false;
    const waiting = deps.deliver(codex, 'hi', [], { ...options(), onAccepted }).then(() => {
      done = true;
    });
    emit('childDone', child('s-codex', 'run-old', 'completed'));
    emit('status', { team_id: 'team-1', slot_id: 's-codex', status: 'error' });
    setWork('s-codex', 'idle');
    await settleChecks();
    // Not read before the backend accepted the message.
    expect(done).toBe(false);
    expect(bus.runState).not.toHaveBeenCalled();
    setWork('s-codex', 'running');
    answer(ack('run-new'));
    await settleChecks();
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(done).toBe(false);
    setWork('s-codex', 'idle');
    emit('childDone', child('s-codex', 'run-new', 'completed'));
    await settleChecks();
    await waiting;
  });

  it('leaves success or failure to the reply: a failed turn still ends the wait once the member is idle', async () => {
    // The backend publishes the idle state before it reports the failure, so a status cannot be trusted here.
    bus.sendToAgent.mockResolvedValue(ack('run-1'));
    setWork('s-codex', 'idle');
    const waiting = deps.deliver(codex, 'hi', [], options());
    await settleChecks();
    emit('status', { team_id: 'team-1', slot_id: 's-codex', status: 'error' });
    await expect(waiting).resolves.toBeUndefined();
  });

  it('does not fail a member because the shared run failed for another member', async () => {
    // Another reviewer already failed, so the shared run says failed; this member is still answering.
    bus.sendToAgent.mockResolvedValue(ack('run-1', 'failed'));
    setWork('s-codex', 'running');
    let ended = false;
    const waiting = deps.deliver(codex, 'hi', [], options()).finally(() => {
      ended = true;
    });
    emit('childDone', child('s-two', 'run-1', 'failed'));
    await settleChecks();
    expect(ended).toBe(false);
    setWork('s-codex', 'idle');
    emit('childDone', child('s-codex', 'run-1', 'completed'));
    await settleChecks();
    await expect(waiting).resolves.toBeUndefined();
  });

  it('reports a paused member as stopped and a member whose runtime failed as failed', async () => {
    bus.sendToAgent.mockResolvedValue(ack('run-1'));
    setWork('s-codex', 'running');
    const paused = deps.deliver(codex, 'hi', [], options());
    const pausedOutcome = expect(paused).rejects.toMatchObject({ code: 'stopped' });
    await settleChecks();
    setWork('s-codex', 'paused');
    emit('slotWork', { team_id: 'team-1', slot_work: work('s-codex', 'paused') });
    await settleChecks();
    await pausedOutcome;

    setWork('s-codex', 'blocked', 'runtime_starting');
    const starting = deps.deliver(codex, 'hi', [], options());
    const startingOutcome = expect(starting).rejects.toMatchObject({ code: 'failed' });
    await settleChecks();
    setWork('s-codex', 'blocked', 'runtime_failed');
    emit('slotWork', { team_id: 'team-1', slot_work: work('s-codex', 'blocked', 'runtime_failed') });
    await settleChecks();
    await startingOutcome;
  });

  it('notices the end through the periodic re-read when every event was missed', async () => {
    bus.sendToAgent.mockResolvedValue(ack('run-1'));
    setWork('s-codex', 'running');
    let done = false;
    const waiting = deliverAndWait('team-1', codex, () => bus.sendToAgent() as never, options(), 60_000, 5_000).then(
      () => {
        done = true;
      }
    );
    await settleChecks();
    setWork('s-codex', 'idle');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    await waiting;
  });

  it('cleans up and rejects once when the send itself fails', async () => {
    bus.sendToAgent.mockRejectedValue(new Error('member removed'));
    await expect(deps.deliver(codex, 'hi', [], options())).rejects.toThrow('member removed');
  });

  it('stops waiting when the round is cancelled', async () => {
    bus.sendToAgent.mockResolvedValue(ack('run-1'));
    setWork('s-codex', 'running');
    const controller = new AbortController();
    const waiting = deps.deliver(codex, 'hi', [], { signal: controller.signal });
    const outcome = expect(waiting).rejects.toMatchObject({ code: 'cancelled' });
    await settleChecks();
    controller.abort();
    await outcome;
  });

  it('cancelled while the send is on its way, still reports the message as accepted', async () => {
    let answer: (value: unknown) => void = () => {};
    bus.sendToAgent.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const controller = new AbortController();
    const onAccepted = vi.fn();
    let ended = false;
    const waiting = deps.deliver(codex, 'hi', [], { signal: controller.signal, onAccepted }).finally(() => {
      ended = true;
    });
    const outcome = expect(waiting).rejects.toMatchObject({ code: 'cancelled' });
    controller.abort();
    await flush();
    // Not let go before the backend answered.
    expect(ended).toBe(false);
    answer(ack('run-1'));
    await outcome;
    expect(onAccepted).toHaveBeenCalledTimes(1);
  });

  it('gives up on a turn that never ends', async () => {
    setWork('s-codex', 'running');
    const waiting = deliverAndWait('team-1', codex, async () => ack('run-1') as never, options(), 1_000);
    const outcome = expect(waiting).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(1_000);
    await outcome;
  });

  it('reads a long reply in full by paging back to when the step was sent', async () => {
    bus.messages
      .mockResolvedValueOnce({
        items: [text('a2', 'left', 'part two', 9_000)],
        has_more_before: true,
        oldest_cursor: 'cur-1',
      })
      .mockResolvedValueOnce({
        items: [text('q', 'right', 'question', 3_000), text('a1', 'left', 'part one', 6_000)],
        has_more_before: true,
        oldest_cursor: 'cur-2',
      });
    await expect(deps.replyAfter(codex, 5_000, { visible: 'question', signal: options().signal })).resolves.toBe(
      'part one\n\npart two'
    );
    expect(bus.messages).toHaveBeenCalledTimes(2);
    expect(bus.messages).toHaveBeenLastCalledWith({ conversation_id: 'c-codex', limit: 100, before: 'cur-1' });
  });

  it('fails a step whose text was cut off by an error, instead of passing the fragment on', async () => {
    bus.messages.mockResolvedValue({
      items: [
        text('q', 'right', 'q', 5_000),
        { ...text('a', 'left', 'Let me check the files first', 5_200), status: 'error' },
      ],
      has_more_before: false,
      oldest_cursor: null,
    });
    await expect(deps.replyAfter(codex, 5_000, { visible: 'q', signal: options().signal })).rejects.toMatchObject({
      code: 'failed',
      memberName: 'Codex',
    });
    bus.messages.mockResolvedValue({
      items: [
        text('q', 'right', 'q', 5_000),
        text('a', 'left', 'Partial answer', 5_200),
        {
          id: 'e',
          type: 'tips',
          position: 'center',
          created_at: 5_300,
          content: { content: 'API error', type: 'error' },
        },
      ],
      has_more_before: false,
      oldest_cursor: null,
    });
    await expect(deps.replyAfter(codex, 5_000, { visible: 'q', signal: options().signal })).rejects.toMatchObject({
      code: 'failed',
    });
    // An error from an earlier step does not count against this one.
    bus.messages.mockResolvedValue({
      items: [
        { id: 'e0', type: 'tips', position: 'center', created_at: 1_000, content: { content: 'old', type: 'error' } },
        text('q', 'right', 'q', 5_000),
        text('a', 'left', 'Answer', 5_200),
      ],
      has_more_before: false,
      oldest_cursor: null,
    });
    await expect(deps.replyAfter(codex, 5_000, { visible: 'q', signal: options().signal })).resolves.toBe('Answer');
  });

  it('takes an answer the team queue finished after a restart cut the turn off with an error', async () => {
    bus.messages.mockResolvedValue({
      items: [
        text('q', 'right', 'q', 5_000),
        text('a', 'left', 'Checking sources', 5_200),
        { id: 'e', type: 'tips', position: 'center', created_at: 5_300, content: { content: 'exited', type: 'error' } },
        text('b', 'left', 'Full answer', 9_000),
      ],
      has_more_before: false,
      oldest_cursor: null,
    });
    await expect(deps.replyAfter(codex, 5_000, { visible: 'q', signal: options().signal })).resolves.toBe(
      'Checking sources\n\nFull answer'
    );
  });

  it('resuming, waits until the member has finished its step and stayed idle, then lets the round go on', async () => {
    setWork('s-codex', 'running');
    let done = false;
    const waiting = deps.waitIdle!(codex, options().signal).then(() => {
      done = true;
    });
    await settleChecks();
    expect(done).toBe(false);
    setWork('s-codex', 'idle');
    emit('childDone', child('s-codex', 'resumed', 'completed'));
    await settleChecks();
    // Idle, but it has to stay idle for a while: the team queue may pick the work up again right after a restart.
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    await flush();
    await waiting;
    expect(done).toBe(true);
  });

  it('resuming, keeps waiting when the member picked its work up again during the settle time', async () => {
    setWork('s-codex', 'idle');
    let done = false;
    const waiting = deps.waitIdle!(codex, options().signal).then(() => {
      done = true;
    });
    await flush();
    setWork('s-codex', 'running');
    await vi.advanceTimersByTimeAsync(20_000);
    await flush();
    expect(done).toBe(false);
    setWork('s-codex', 'idle');
    emit('childDone', child('s-codex', 'resumed', 'completed'));
    await settleChecks();
    await vi.advanceTimersByTimeAsync(20_000);
    await flush();
    await waiting;
  });

  it('resuming, tells whether a step saved as sent ever reached the member', async () => {
    bus.messages.mockResolvedValue({
      items: [text('q', 'right', 'review Claude Code', 5_000)],
      has_more_before: false,
      oldest_cursor: null,
    });
    await expect(deps.wasDelivered!(codex, { at: 4_800, visible: 'review Claude Code' })).resolves.toBe(true);
    await expect(deps.wasDelivered!(codex, { at: 9_000, visible: 'review Claude Code' })).resolves.toBe(false);
    bus.messages.mockRejectedValueOnce(new Error('offline'));
    // Unknown: wait for an answer rather than ask twice.
    await expect(deps.wasDelivered!(codex, { at: 9_000, visible: 'x' })).resolves.toBe(true);
  });

  it('tells which member is still busy before a round starts', async () => {
    setWork('s-claude', 'idle');
    setWork('s-codex', 'running');
    await expect(firstBusyMember('team-1', [claude, codex])).resolves.toBe(codex);
    setWork('s-codex', 'idle');
    await expect(firstBusyMember('team-1', [claude, codex])).resolves.toBeUndefined();
    bus.runState.mockRejectedValueOnce(new Error('offline'));
    await expect(firstBusyMember('team-1', [claude, codex])).resolves.toBeUndefined();
  });

  it('reads an empty reply once more, in case the last text was still being saved', async () => {
    bus.messages
      .mockResolvedValueOnce({ items: [text('q', 'right', 'q', 5_000)], has_more_before: false, oldest_cursor: null })
      .mockResolvedValueOnce({
        items: [text('q', 'right', 'q', 5_000), text('a', 'left', 'late text', 5_200)],
        has_more_before: false,
        oldest_cursor: null,
      });
    const reading = deps.replyAfter(codex, 5_000, { visible: 'q', signal: options().signal });
    await vi.advanceTimersByTimeAsync(1_600);
    await expect(reading).resolves.toBe('late text');
    expect(bus.messages).toHaveBeenCalledTimes(2);
  });

  it('stops reading a reply once the round is cancelled, even if the history never answers', async () => {
    bus.messages.mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();
    const reading = deps.replyAfter(codex, 5_000, { visible: 'q', signal: controller.signal });
    controller.abort();
    await expect(reading).rejects.toMatchObject({ code: 'cancelled' });
  });
});

describe('the saved round', () => {
  it('keeps the round and each step until it is cleared', () => {
    clearSavedGroupRound('team-save');
    expect(readSavedGroupRound('team-save')).toBeNull();
    saveGroupRound('team-save', {
      hostSlotId: 's-claude',
      otherSlotIds: ['s-codex'],
      question: 'Q',
      startedAt: 1,
      steps: {},
    });
    saveGroupRoundStep('team-save', 'question:s-claude', { at: 2, visible: 'Q' });
    saveGroupRoundStep('team-save', 'question:s-claude', { at: 2, visible: 'Q', reply: 'Draft.' });
    expect(readSavedGroupRound('team-save')?.steps).toEqual({
      'question:s-claude': { at: 2, visible: 'Q', reply: 'Draft.' },
    });
    clearSavedGroupRound('team-save');
    // A step reported after the round ended does not bring it back.
    saveGroupRoundStep('team-save', 'review:s-codex', { at: 3, visible: 'r' });
    expect(readSavedGroupRound('team-save')).toBeNull();
  });
});

describe('the round lock', () => {
  it('lets one round run per team, and switching group chat off cancels it', () => {
    const claim = beginGroupRound('team-lock', 's-claude');
    expect(claim).not.toBeNull();
    expect(readGroupRound('team-lock')).toEqual({ phase: 'draft', hostSlotId: 's-claude' });
    expect(beginGroupRound('team-lock', 's-codex')).toBeNull();
    setGroupChatEnabled('team-lock', false);
    expect(claim?.signal.aborted).toBe(true);
    claim?.release();
    expect(readGroupRound('team-lock')).toBeNull();
    const next = beginGroupRound('team-lock', 's-codex');
    expect(next).not.toBeNull();
    next?.release();
  });

  it('pauses every way of sending while a round runs, including the queue', () => {
    const runView = { slotWorkBySlot: {} } as never;
    const blocked = buildTeamSendRuntime({ slot_id: 's-codex', runView, sendBlockedHint: 'busy' });
    expect(blocked.sendBlockedHint).toBe('busy');
    expect(blocked.runtimeGate.isProcessing).toBe(true);
    const free = buildTeamSendRuntime({ slot_id: 's-codex', runView });
    expect(free.runtimeGate.isProcessing).toBe(false);
  });
});

describe('the shared group record', () => {
  // You asked Claude Code, then Codex; Claude Code 2 has not taken part yet.
  const sharedTimeline = () =>
    buildGroupTimeline(
      [
        {
          member: claude,
          messages: [text('q1', 'right', 'Why is login slow?', 100), text('a1', 'left', 'DNS lookup.', 200)],
        },
        {
          member: codex,
          messages: [
            text('q2', 'right', 'Do you agree?', 300),
            tool('t', 350),
            text('a2', 'left', 'Yes, cache it.', 400),
          ],
        },
      ],
      []
    );

  it('gives a member everything said since it last took part, but not its own messages', () => {
    const context = catchUpContext(sharedTimeline(), claude);
    expect(context.startsWith(CATCH_UP_INTRO)).toBe(true);
    expect(context).toContain('User → Codex: Do you agree?\n\nCodex: Yes, cache it.');
    expect(context).not.toContain('Why is login slow?');
    expect(context).not.toContain('DNS lookup.');
    // Codex spoke last, so it has seen everything.
    expect(catchUpContext(sharedTimeline(), codex)).toBe('');
  });

  it('gives a member who has not spoken yet the whole group record, in order', () => {
    const context = catchUpContext(sharedTimeline(), kimi);
    expect(context).toContain(
      'User → Claude Code: Why is login slow?\n\nClaude Code: DNS lookup.\n\nUser → Codex: Do you agree?\n\nCodex: Yes, cache it.'
    );
  });

  it('leaves out the round being started and the conversation handed over before the team', () => {
    expect(catchUpContext(sharedTimeline(), kimi, { before: 300 })).not.toContain('Do you agree?');
    const fromSource = catchUpContext(sharedTimeline(), kimi, { sourceConversationId: 'c-claude' });
    expect(fromSource).not.toContain('DNS lookup.');
    expect(fromSource).toContain('Codex: Yes, cache it.');
  });

  it('passes a long answer on whole, so a reviewer sees the full report and not a cut-off one', () => {
    const report = '## 1. Demand\n' + 'a'.repeat(9_000) + '\n## 4. Suppliers\n' + 'b'.repeat(11_000) + '\nEND';
    const items = buildGroupTimeline([{ member: codex, messages: [text('r1', 'left', report, 100)] }], []);
    const context = catchUpContext(items, claude);
    expect(context).toContain(`Codex: ${report}`);
    expect(context).not.toContain('(Earlier messages omitted.)');
  });

  it('keeps the newest messages when the record is too long', () => {
    const long = 'x'.repeat(15_000);
    const items = buildGroupTimeline(
      [
        {
          member: codex,
          messages: [1, 2, 3, 4, 5].map((n) => text(`r${n}`, 'left', `${n}${long}`, n * 100)),
        },
      ],
      []
    );
    const context = catchUpContext(items, claude);
    expect(context.length).toBeLessThan(CATCH_UP_LIMIT + CATCH_UP_INTRO.length + 100);
    expect(context).toContain('(Earlier messages omitted.)');
    expect(context).toContain(`Codex: 5${long}`);
    expect(context).not.toContain(`Codex: 1${long}`);
  });

  it('adds the missed messages as hidden context, but never to slash commands', () => {
    expect(withCatchUp('Hi', '')).toBe('Hi');
    expect(withCatchUp('/clear', 'missed')).toBe('/clear');
    const sent = withCatchUp('Hi', 'missed');
    expect(sent.startsWith('Hi\n\n<!--workbarn-project-memory:v1-->')).toBe(true);
    expect(sent).toContain('missed');
  });

  it('in a round, each member gets what it missed once, with its first step only', async () => {
    const { deps, sent } = fakeDeps({ 'Claude Code': ['Draft', 'Final'], Codex: ['Review'] });
    const context = vi.fn((member: GroupMember) => `missed by ${member.name}`);
    await runGroupRound(
      { host: claude, others: [codex], question: 'Q', signal: new AbortController().signal },
      { ...deps, context },
      texts
    );
    expect(context.mock.calls.map(([member]) => member.name)).toEqual(['Claude Code', 'Codex']);
    expect(sent.map((entry) => entry.input.includes(`missed by ${entry.member}`))).toEqual([true, true, false]);
    // The visible text is unchanged.
    expect(sent[0].input.startsWith('Q\n\n')).toBe(true);
  });
});

describe('group chat draft follows the picked member', () => {
  const acpDraft = getSendBoxDraftHook('acp', { _type: 'acp', atPath: [], content: '', uploadFile: [] });
  const codexDraft = getSendBoxDraftHook('codex', { _type: 'codex', atPath: [], content: '', uploadFile: [] });
  // Read the draft during render, as the send box does, so SWR re-renders when it changes.
  const useAcpDraft = (id: string) => {
    const draft = acpDraft(id);
    return { data: draft.data, mutate: draft.mutate };
  };
  const useCodexDraft = (id: string) => {
    const draft = codexDraft(id);
    return { data: draft.data, mutate: draft.mutate };
  };

  it('moves the unsent text, paths and attachments to the newly picked member', async () => {
    const fromMember = renderHook(() => useAcpDraft('conv-claude'));
    const toMember = renderHook(() => useAcpDraft('conv-codex'));
    act(() => {
      fromMember.result.current.mutate((prev) => ({
        ...prev,
        content: '草稿：帮我看一下',
        atPath: ['D:/a.ts'],
        uploadFile: ['D:/b.png'],
      }));
    });
    await waitFor(() => expect(fromMember.result.current.data?.content).toBe('草稿：帮我看一下'));

    act(() => moveSendBoxDraft('conv-claude', 'conv-codex', 'acp'));

    await waitFor(() => expect(toMember.result.current.data?.content).toBe('草稿：帮我看一下'));
    expect(toMember.result.current.data).toMatchObject({ atPath: ['D:/a.ts'], uploadFile: ['D:/b.png'] });
    await waitFor(() => expect(fromMember.result.current.data).toBeUndefined());
  });

  it('keeps a draft already waiting at the target in front, across draft types', async () => {
    const source = renderHook(() => useAcpDraft('conv-a'));
    const target = renderHook(() => useCodexDraft('conv-b'));
    act(() => {
      source.result.current.mutate((prev) => ({ ...prev, content: 'second' }));
      target.result.current.mutate((prev) => ({ ...prev, content: 'first' }));
    });
    await waitFor(() => expect(target.result.current.data?.content).toBe('first'));

    act(() => moveSendBoxDraft('conv-a', 'conv-b', 'codex'));

    await waitFor(() => expect(target.result.current.data?.content).toBe('first\nsecond'));
  });

  it('does nothing when there is no draft to carry', async () => {
    const target = renderHook(() => useAcpDraft('conv-empty-target'));
    act(() => {
      target.result.current.mutate((prev) => ({ ...prev, content: 'mine' }));
    });
    await waitFor(() => expect(target.result.current.data?.content).toBe('mine'));

    act(() => moveSendBoxDraft('conv-empty-source', 'conv-empty-target', 'acp'));

    expect(target.result.current.data?.content).toBe('mine');
  });
});

const LIMIT = "You've hit your weekly limit · resets 4am (America/Los_Angeles) · out of usage credits";
const limitTip = (id: string, created_at: number): TMessage =>
  ({
    id,
    type: 'tips',
    position: 'center',
    created_at,
    content: { content: 'Upstream error', type: 'error', error: { message: 'Upstream error', detail: LIMIT } },
  }) as never;

describe('a member that ran out of usage', () => {
  it('in a round, hands the first answer to the next member and is left out', async () => {
    const { deps, log, records } = fakeDeps({ 'Claude Code': [LIMIT], Codex: ['Codex answers.'] });
    const onHandedOff = vi.fn();
    await runGroupRound(
      { host: claude, others: [codex], question: 'Q', signal: new AbortController().signal, onHandedOff },
      deps,
      texts
    );
    // Only one member can still speak, so it answers alone: no review, no final step.
    expect(log).toEqual(['phase:draft', 'deliver:Claude Code', 'quota:Claude Code', 'phase:draft', 'deliver:Codex']);
    expect(records.map((record) => [record.conversationId, record.kind])).toEqual([
      ['c-claude', 'question'],
      ['c-codex', 'question'],
    ]);
    expect(onHandedOff).toHaveBeenCalled();
  });

  it('fails the round only when nobody is left to answer', async () => {
    const { deps, log } = fakeDeps({ 'Claude Code': [LIMIT], Codex: ['Weekly limit reached'] });
    await expect(
      runGroupRound({ host: claude, others: [codex], question: 'Q', signal: new AbortController().signal }, deps, texts)
    ).rejects.toMatchObject({ code: 'quota', memberName: 'Codex' });
    expect(log.filter((entry) => entry.startsWith('quota:'))).toEqual(['quota:Claude Code', 'quota:Codex']);
  });

  it('as a reviewer, is left out quietly and the others go on', async () => {
    const { deps, log, sent } = fakeDeps({
      'Claude Code': ['Draft.', 'Final.'],
      Codex: [LIMIT],
      'Claude Code 2': ['Looks good.'],
    });
    await runGroupRound(
      { host: claude, others: [codex, kimi], question: 'Q', signal: new AbortController().signal },
      deps,
      texts
    );
    expect(log).toContain('quota:Codex');
    expect(log).not.toContain('reviewFailed:Codex');
    expect(sent[3].input.startsWith('combine Claude Code 2\n')).toBe(true);
    expect(sent[3].input).not.toContain('could not review');
  });

  it('as the only reviewer, leaves the first answer standing', async () => {
    const { deps, log } = fakeDeps({ 'Claude Code': ['Draft.'], Codex: [LIMIT] });
    await runGroupRound(
      { host: claude, others: [codex], question: 'Q', signal: new AbortController().signal },
      deps,
      texts
    );
    expect(log).toContain('quota:Codex');
    expect(log).not.toContain('phase:integrate');
  });

  it('when the first member runs out before the final answer, a reviewer writes it in its place', async () => {
    const { deps, log, sent } = fakeDeps({ 'Claude Code': ['Draft.', LIMIT], Codex: ['Add a retry.', 'Final.'] });
    await runGroupRound(
      { host: claude, others: [codex], question: 'Q', signal: new AbortController().signal },
      deps,
      texts
    );
    expect(log.slice(-3)).toEqual(['deliver:Claude Code', 'quota:Claude Code', 'deliver:Codex']);
    expect(sent[3].member).toBe('Codex');
    expect(sent[3].input).toContain('Claude Code answered first but has run out of usage');
  });

  it('is told apart from a failed step when reading its reply', async () => {
    const deps = teamRoundDeps('team-q');
    bus.messages.mockResolvedValue({
      items: [text('q', 'right', 'q', 5_000), text('a', 'left', LIMIT, 5_100), limitTip('e', 5_200)],
      has_more_before: false,
      oldest_cursor: null,
    });
    await expect(
      deps.replyAfter(codex, 5_000, { visible: 'q', signal: new AbortController().signal })
    ).rejects.toMatchObject({ code: 'quota', memberName: 'Codex' });
  });

  it('is not shown in the timeline: its notices and the request that only got one are left out', () => {
    const records: GroupRoundRecord[] = [
      { conversationId: 'c-claude', kind: 'question', text: 'Fix it', at: 100 },
      { conversationId: 'c-codex', kind: 'review', text: 'review Claude Code', at: 300 },
    ];
    const items = buildGroupTimeline(
      [
        { member: claude, messages: [text('u', 'right', 'Fix it', 101), text('a', 'left', 'Done.', 200)] },
        {
          member: codex,
          messages: [text('r', 'right', 'review Claude Code', 301), text('n', 'left', LIMIT, 310), limitTip('t', 320)],
        },
      ],
      records
    );
    expect(label(withoutQuotaNotices(items))).toEqual(['user:Claude Code', 'reply:Claude Code:draft']);
  });

  it('keeps your question when nobody else got it, and drops it when it was passed on', () => {
    const own = buildGroupTimeline(
      [{ member: codex, messages: [text('u', 'right', 'Hi', 100), text('n', 'left', LIMIT, 110)] }],
      []
    );
    expect(label(withoutQuotaNotices(own))).toEqual(['user:Codex']);
    const passed = buildGroupTimeline(
      [
        { member: codex, messages: [text('u', 'right', 'Hi', 100), text('n', 'left', LIMIT, 110)] },
        { member: claude, messages: [text('u2', 'right', 'Hi', 200), text('a', 'left', 'Hello!', 210)] },
      ],
      []
    );
    expect(label(withoutQuotaNotices(passed))).toEqual(['user:Claude Code', 'reply:Claude Code:undefined']);
  });

  it('counts as out of usage only while the notice is the last thing it wrote', () => {
    expect(latestQuotaNotice([text('a', 'left', 'Answer', 100), limitTip('t', 200)])?.id).toBe('t');
    expect(latestQuotaNotice([limitTip('t', 100), text('a', 'left', 'Answer', 200)])).toBeUndefined();
    // A real answer that talks about rate limits is not a notice.
    expect(
      latestQuotaNotice([
        text('a', 'left', `The API returns 429 when you exceed the rate limit. ${'x'.repeat(300)}`, 1),
      ])
    ).toBeUndefined();
  });
});

describe('Auto in a team with group chat off', () => {
  afterEach(() => localStorage.clear());

  it('turning group chat on turns Auto off and says so; turning it off leaves Auto off', () => {
    setTeamAuto('team-auto', true);
    expect(readTeamAuto('team-auto')).toBe(true);
    expect(setGroupChatEnabled('team-auto', true)).toBe(true);
    expect(readGroupChatEnabled('team-auto')).toBe(true);
    expect(readTeamAuto('team-auto')).toBe(false);
    expect(setGroupChatEnabled('team-auto', false)).toBe(false);
    expect(readTeamAuto('team-auto')).toBe(false);
    // With Auto already off, turning group chat on has nothing to report.
    expect(setGroupChatEnabled('team-auto', true)).toBe(false);
  });

  it('lands on the member of the chosen brand, never on a muted one, else on the member you talk to', () => {
    const lead = { slot_id: 'a', assistant_backend: 'claude' };
    const codexMember = { slot_id: 'b', assistant_backend: 'codex' };
    const secondClaude = { slot_id: 'c', assistant_backend: 'claude' };
    const all = [lead, codexMember, secondClaude];
    expect(autoMember('claude', lead, all, new Set())).toBe(lead);
    expect(autoMember('codex', lead, all, new Set())).toBe(codexMember);
    expect(autoMember('codex', lead, all, new Set(['b']))).toBe(lead);
    expect(autoMember('gemini', codexMember, all, new Set())).toBe(codexMember);
    expect(autoMember('claude', codexMember, all, new Set(['a']))).toBe(secondClaude);
  });
});
