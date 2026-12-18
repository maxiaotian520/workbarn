import type { ChatFileRef } from '@/common/types/chatFile';
import { isQuotaReply } from '@/common/platformTypes';
import { buildEditedInput } from '@renderer/hooks/editResend/editedTurns';

/** One member as the group chat round sees it. */
export type GroupMember = { slotId: string; conversationId: string; name: string; isLeader: boolean };

/** What Workbarn sent to a member during a round, so the timeline can label it instead of showing it as the user. */
export type GroupRoundRecord = {
  conversationId: string;
  kind: 'question' | 'review' | 'integrate';
  /** The visible part of the message (what the member's conversation shows). */
  text: string;
  at: number;
};

/** Why a member's step did not give an answer. */
export type GroupRoundErrorCode = 'failed' | 'stopped' | 'timeout' | 'cancelled' | 'empty' | 'busy' | 'quota';

/** A member's step ended without an answer; `code` picks the message the UI shows. */
export class GroupRoundError extends Error {
  readonly code: GroupRoundErrorCode;
  readonly memberName: string;

  constructor(code: GroupRoundErrorCode, memberName: string) {
    super(`${memberName}: ${code}`);
    this.name = 'GroupRoundError';
    this.code = code;
    this.memberName = memberName;
  }
}

/** One step of a round as saved while it runs: when it was sent, its visible text, and the reply once read. */
export type GroupRoundStep = { at: number; visible: string; reply?: string };
/** Saved steps by `kind:slotId`, so a round cut off by a restart can go on where it stopped. */
export type GroupRoundProgress = Record<string, GroupRoundStep>;

export type DeliverOptions = {
  signal: AbortSignal;
  /** Called once the backend accepted the message. */
  onAccepted?: () => void;
};

export type GroupRoundDeps = {
  /**
   * Sends the message and resolves when the member's turn that handles exactly this delivery ends. Rejects with a
   * `GroupRoundError` when that turn fails, is stopped, times out or `signal` aborts, or with the send error.
   */
  deliver: (member: GroupMember, input: string, files: ChatFileRef[], options: DeliverOptions) => Promise<void>;
  /** The member's reply to the step sent at `since` whose visible text is `visible`; rejects once `signal` aborts. */
  replyAfter: (
    member: GroupMember,
    since: number,
    options: { visible: string; signal: AbortSignal }
  ) => Promise<string>;
  record: (entry: GroupRoundRecord) => void;
  now: () => number;
  /** `host` is who answers first; it changes when the first one turned out to be out of usage. */
  onPhase?: (phase: 'draft' | 'review' | 'integrate', host: GroupMember) => void;
  /** A reviewer gave no review; the round goes on with the reviews that came back. */
  onReviewFailed?: (member: GroupMember, error: unknown) => void;
  /**
   * The member ran out of usage (its step got only an out-of-usage notice). The round goes on without it: the next
   * member answers first in its place, its review is left out, or a reviewer writes the final answer instead.
   */
  onQuota?: (member: GroupMember) => void;
  /**
   * The first member still busy with other work. A step sent to a busy member would be mixed into that work and
   * its reply could not be told apart, so the round does not start then.
   */
  firstBusy?: (members: GroupMember[]) => Promise<GroupMember | undefined>;
  /**
   * Hidden context for a member's first step in this round, e.g. the group messages it has not seen yet
   * (shared group record). Asked once per member; '' adds nothing.
   */
  context?: (member: GroupMember) => string;
  /** Saves a step when it is sent and again once its reply is read (see `GroupRoundProgress`). */
  onStep?: (key: string, step: GroupRoundStep) => void;
  /**
   * Resuming: waits until the member has finished the work it was given before the restart (the backend's team queue
   * goes on with it by itself) and has stayed idle.
   */
  waitIdle?: (member: GroupMember, signal: AbortSignal) => Promise<void>;
  /** Resuming: whether a step saved as sent actually reached the member (the restart may have come first). */
  wasDelivered?: (member: GroupMember, step: GroupRoundStep) => Promise<boolean>;
};

export type GroupRoundTexts = {
  /** Visible label of the review request, e.g. "Please review and add to Claude Code's answer". */
  reviewLabel: (hostName: string) => string;
  /** Visible label of the integrate request, e.g. "Please combine the reviews into the final answer". */
  integrateLabel: (reviewerNames: string) => string;
};

const TEAM_NOTE =
  'Group chat is on. Everyone in this chat shares one goal: give the user the best possible answer or solve their problem. ' +
  'Work as teammates who build on each other, not as rivals: agree quickly with what is right, fix what is wrong, add what is missing. ' +
  'Workbarn routes the conversation between members. For this message only, this takes priority over any team rule ' +
  'that asks you to coordinate instead of answering or to report through team tools: write your answer directly as your ' +
  'normal reply in this conversation, and do not send team messages, create or update tasks, or spawn agents. ' +
  "Reply in the user's language.";

/** Hidden instructions for the member who answers first. */
export function draftNote(others: string[]): string {
  return (
    `${TEAM_NOTE}\nYou answer first. Answer the request above yourself, fully, as you normally would; do not delegate. ` +
    `Afterwards ${others.join(', ')} will review your answer and add to it, and you will write the final answer.`
  );
}

/** Hidden instructions for a reviewer. */
export function reviewNote(question: string, hostName: string, answer: string): string {
  return (
    `${TEAM_NOTE}\n${hostName} answered the user's request below. Write your review yourself as your reply, to help make the final answer better:\n` +
    '1. In one line, say what is right and should be kept.\n' +
    '2. Correct anything wrong, risky or out of date, and give the fix.\n' +
    '3. Add what is missing that would really help the user (a better approach, an edge case, a check).\n' +
    '4. If you can verify something by reading files or running a check in the workspace, do it.\n' +
    'Skip style nitpicks, do not repeat what is already said, and keep it short. If the answer is already good, say so briefly.\n' +
    // Weekly maintenance 2026-12-14: reviewers looked for the answer in team messages, called it cut off and stood by.
    'This review is your task now, even if your task board is empty: the user request and the full answer to review ' +
    'are right below in this message. Do not look for them in team messages or the task board, and do not reply ' +
    'that you are standing by. If something you need really is missing below, name exactly what is missing and ' +
    'review the rest.\n\n' +
    `User request:\n${question}\n\n${hostName}'s answer:\n${answer || '(no answer text)'}`
  );
}

/** Hidden instructions for the member who writes the final answer. */
export function integrateNote(
  reviews: Array<{ name: string; text: string }>,
  missing: string[] = [],
  takeoverFrom?: string
): string {
  const missingNote = missing.length ? `\n\n${missing.join(', ')} could not review this time.` : '';
  const opening = takeoverFrom
    ? `${takeoverFrom} answered first but has run out of usage, so you write the final answer in its place, from ` +
      'its answer you reviewed and the reviews below.'
    : 'Your teammates reviewed your answer.';
  return (
    `${TEAM_NOTE}\n${opening} Write the final answer for the user, the version the whole ` +
    'group discussed: keep the good points from everyone, adopt the corrections and additions that are right, drop ' +
    'what is wrong or does not fit, and where you disagree, say why in a sentence. Give ONE complete answer, not a ' +
    'summary of the discussion, and do not ask the teammates anything further.\n\n' +
    reviews.map((review) => `${review.name}'s review:\n${review.text || '(no review text)'}`).join('\n\n') +
    missingNote
  );
}

/** The member's step got only an out-of-usage notice. */
const isQuotaError = (error: unknown): boolean => error instanceof GroupRoundError && error.code === 'quota';

const throwIfCancelled = (signal: AbortSignal, member: GroupMember): void => {
  if (signal.aborted) throw new GroupRoundError('cancelled', member.name);
};

/**
 * One group chat turn: the host drafts, every other member reviews and adds in parallel, then the host writes the
 * final answer. Workbarn drives the order, so each step is visible and no member has to remember to call others.
 * `onHandedOff` fires once the backend accepted the user's question; aborting `signal` stops every later step.
 * With `resume` (the steps saved before a restart), answered steps are not asked again, a step that was sent is
 * waited for and its reply read, and the round goes on from there.
 */
export async function runGroupRound(
  input: {
    host: GroupMember;
    others: GroupMember[];
    question: string;
    files?: ChatFileRef[];
    signal: AbortSignal;
    onHandedOff?: () => void;
    resume?: GroupRoundProgress;
  },
  deps: GroupRoundDeps,
  texts: GroupRoundTexts
): Promise<void> {
  const { host, others, question, signal, resume } = input;
  const caughtUp = new Set<string>();
  /** The reply of a step saved before the restart, or undefined when the step has to be (re)sent. */
  const resumed = async (member: GroupMember, key: string): Promise<string | undefined> => {
    const earlier = resume?.[key];
    if (!earlier) return undefined;
    if (earlier.reply?.trim()) {
      caughtUp.add(member.slotId);
      if (isQuotaReply(earlier.reply)) throw new GroupRoundError('quota', member.name);
      return earlier.reply;
    }
    if (deps.wasDelivered && !(await deps.wasDelivered(member, earlier))) return undefined;
    caughtUp.add(member.slotId);
    await deps.waitIdle?.(member, signal);
    throwIfCancelled(signal, member);
    const reply = await deps.replyAfter(member, earlier.at, { visible: earlier.visible, signal });
    if (!reply.trim()) throw new GroupRoundError('empty', member.name);
    deps.onStep?.(key, { ...earlier, reply });
    if (isQuotaReply(reply)) throw new GroupRoundError('quota', member.name);
    return reply;
  };
  const ask = async (
    member: GroupMember,
    kind: GroupRoundRecord['kind'],
    visible: string,
    hidden: string
  ): Promise<string> => {
    throwIfCancelled(signal, member);
    const key = `${kind}:${member.slotId}`;
    const earlier = await resumed(member, key);
    if (earlier !== undefined) return earlier;
    const at = deps.now();
    deps.record({ conversationId: member.conversationId, kind, text: visible, at });
    deps.onStep?.(key, { at, visible });
    // A member's first step in the round also carries the group messages it has not seen yet.
    const missed = caughtUp.has(member.slotId) ? '' : (deps.context?.(member) ?? '');
    caughtUp.add(member.slotId);
    const message = missed
      ? buildEditedInput(buildEditedInput(visible, hidden), missed)
      : buildEditedInput(visible, hidden);
    // Only the user's own question carries their attachments; reviews quote the text instead.
    await deps.deliver(member, message, kind === 'question' ? (input.files ?? []) : [], {
      signal,
      onAccepted: kind === 'question' ? input.onHandedOff : undefined,
    });
    throwIfCancelled(signal, member);
    const reply = await deps.replyAfter(member, at, { visible, signal });
    // No answer text: the turn failed or the member answered some other way (e.g. through team tools). There is
    // nothing to build the next step on, so this step counts as failed.
    if (!reply.trim()) throw new GroupRoundError('empty', member.name);
    deps.onStep?.(key, { at, visible, reply });
    // "You've hit your weekly limit": not an answer, the member is out of usage.
    if (isQuotaReply(reply)) throw new GroupRoundError('quota', member.name);
    return reply;
  };

  // A resumed round's members may still be busy with its own steps; those are waited for instead.
  const busy = resume ? undefined : await deps.firstBusy?.([host, ...others]);
  if (busy) throw new GroupRoundError('busy', busy.name);
  throwIfCancelled(signal, host);

  // Whoever answers first: the chosen member, or the next one when it turns out to be out of usage.
  const queue = [host, ...others];
  let lead: GroupMember | undefined;
  let draft = '';
  while (!lead) {
    const candidate = queue.shift()!;
    deps.onPhase?.('draft', candidate);
    try {
      draft = await ask(candidate, 'question', question, draftNote(queue.map((member) => member.name)));
      lead = candidate;
    } catch (error) {
      if (!isQuotaError(error)) throw error;
      deps.onQuota?.(candidate);
      if (!queue.length) throw error;
    }
  }
  const first = lead;
  const reviewers = queue;
  // Only one member left: it answers alone.
  if (!reviewers.length) return;

  deps.onPhase?.('review', first);
  // Wait for every reviewer, so no review is still running once this round lets go of the team.
  const settled = await Promise.allSettled(
    reviewers.map((member) =>
      ask(member, 'review', texts.reviewLabel(first.name), reviewNote(question, first.name, draft))
    )
  );
  throwIfCancelled(signal, first);
  const reviews: Array<{ member: GroupMember; name: string; text: string }> = [];
  const failures: Array<{ member: GroupMember; error: unknown }> = [];
  settled.forEach((result, index) => {
    const member = reviewers[index];
    if (result.status === 'fulfilled') reviews.push({ member, name: member.name, text: result.value });
    else if (isQuotaError(result.reason)) deps.onQuota?.(member);
    else failures.push({ member, error: result.reason });
  });
  if (!reviews.length) {
    // Every reviewer is out of usage: the first answer stands on its own.
    if (!failures.length) return;
    // No review at all: the round fails with the first reason instead of a final answer built on nothing.
    throw failures[0].error;
  }
  for (const failure of failures) deps.onReviewFailed?.(failure.member, failure.error);
  const missing = failures.map((failure) => failure.member.name);

  deps.onPhase?.('integrate', first);
  const label = texts.integrateLabel(reviews.map((review) => review.name).join(', '));
  const written = reviews.map(({ name, text }) => ({ name, text }));
  // The first member writes the final answer; when it has run out of usage by now, a reviewer takes over.
  for (const writer of [first, ...reviews.map((review) => review.member)]) {
    try {
      await ask(writer, 'integrate', label, integrateNote(written, missing, writer === first ? undefined : first.name));
      return;
    } catch (error) {
      if (!isQuotaError(error)) throw error;
      deps.onQuota?.(writer);
    }
  }
}
