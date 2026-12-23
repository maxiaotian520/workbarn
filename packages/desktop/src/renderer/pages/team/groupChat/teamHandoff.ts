import { buildEditedInput } from '@renderer/hooks/editResend/editedTurns';
import { messageText } from '@renderer/hooks/editResend/useEditResend';
import type { GroupMember } from './groupRound';
import type { GroupItem } from './timelineItems';

/** Intro of the conversation history a member receives the first time it is addressed in the group. */
export const JOINED_CONVERSATION_INTRO =
  'You were added to an existing conversation with the user. Below is that conversation so far, for context only:';

/** Every direct message in the group conversation: the member addressed answers, it does not coordinate. */
export const DIRECT_NOTE =
  'The user is talking to you directly in a group conversation with your teammates. Answer the user yourself. ' +
  'Do not delegate, create tasks, spawn agents or message teammates unless the user asks you to involve them.';

type Handoff = { context: string; delivered: string[] };
const key = (teamId: string): string => `workbarn.teamHandoff.${teamId}`;

const read = (teamId: string): Handoff | null => {
  try {
    const raw = localStorage.getItem(key(teamId));
    return raw ? (JSON.parse(raw) as Handoff) : null;
  } catch {
    return null;
  }
};

/** Keep the conversation so far for members to receive when they are first addressed (not before). */
export function saveTeamHandoff(teamId: string, context: string): void {
  try {
    localStorage.setItem(key(teamId), JSON.stringify({ context, delivered: [] } satisfies Handoff));
  } catch {
    /* Storage unavailable: members start without the earlier conversation. */
  }
}

/**
 * Adds the earlier conversation as hidden context the first time this member is addressed, then marks it delivered.
 * Slash commands go out bare, as the team backend expects.
 */
export function withHandoff(teamId: string, slotId: string, input: string): string {
  if (input.trimStart().startsWith('/')) return input;
  const handoff = read(teamId);
  if (!handoff || handoff.delivered.includes(slotId)) return input;
  try {
    localStorage.setItem(key(teamId), JSON.stringify({ ...handoff, delivered: [...handoff.delivered, slotId] }));
  } catch {
    /* Delivered again next time; harmless. */
  }
  return buildEditedInput(input, handoff.context);
}

/** A message the user sends straight to one member: answer directly, with the earlier conversation if it is new. */
export function directMemberInput(teamId: string, slotId: string, input: string): string {
  if (input.trimStart().startsWith('/')) return input;
  return withHandoff(teamId, slotId, buildEditedInput(input, DIRECT_NOTE));
}

/** Intro of the group messages a member missed since it last took part. */
export const CATCH_UP_INTRO =
  'Shared group chat record: these are the messages in this group conversation since you last took part, which you ' +
  'have not seen. Treat them as what everyone in the chat already knows; answer the request above.';
/**
 * Hidden catch-up is capped so a long absence cannot flood the member's context; the newest messages win. A single
 * answer (e.g. a full research report the others are asked to review) must fit whole, or reviewers see it cut off.
 */
export const CATCH_UP_LIMIT = 48_000;
const LINE_LIMIT = 24_000;

const sameMember = (a: GroupMember, b: GroupMember): boolean =>
  a.slotId === b.slotId && a.conversationId === b.conversationId;
const clipLine = (text: string): string => (text.length > LINE_LIMIT ? `${text.slice(0, LINE_LIMIT)}…` : text);

/**
 * The group messages `member` has not seen: everything the user said to other members and every other member's
 * reply since the member's own last message in the shared timeline (`items` is time ordered). Messages from
 * `before` on (the round being started) and the pre-team conversation (`sourceConversationId`, or all its parts in
 * `sourceConversationIds`, handed over separately) are left out. Returns '' when there is nothing new.
 */
export function catchUpContext(
  items: GroupItem[],
  member: GroupMember,
  options: { sourceConversationId?: string; sourceConversationIds?: string[]; before?: number } = {}
): string {
  const before = options.before ?? Number.POSITIVE_INFINITY;
  const handedOver = new Set([options.sourceConversationId, ...(options.sourceConversationIds ?? [])]);
  const inScope = items.filter((item) => {
    const owner = item.kind === 'reply' ? item.from : item.to;
    return item.at < before && !handedOver.has(owner.conversationId);
  });
  let lastOwn = Number.NEGATIVE_INFINITY;
  for (const item of inScope) {
    const own =
      (item.kind === 'reply' && sameMember(item.from, member)) ||
      // A scheduled run is not told what the group said, so it does not count as having taken part.
      (item.kind !== 'reply' && item.kind !== 'scheduled' && sameMember(item.to, member));
    if (own) lastOwn = Math.max(lastOwn, item.at);
  }
  const lines: string[] = [];
  for (const item of inScope) {
    if (item.at <= lastOwn) continue;
    if (item.kind === 'user' && !sameMember(item.to, member)) {
      const text = messageText(item.message);
      if (text) lines.push(`User → ${item.to.name}: ${clipLine(text)}`);
    } else if (item.kind === 'reply' && !sameMember(item.from, member) && item.message.type === 'text') {
      const text = messageText(item.message);
      if (text) lines.push(`${item.from.name}: ${clipLine(text)}`);
    } else if (item.kind === 'scheduled' && !sameMember(item.to, member)) {
      const text = item.messages.map(messageText).findLast(Boolean);
      if (text) lines.push(`${item.to.name} (scheduled task "${item.name}"): ${clipLine(text)}`);
    }
  }
  if (!lines.length) return '';
  const kept: string[] = [];
  let size = 0;
  for (let index = lines.length - 1; index >= 0; index--) {
    size += lines[index].length + 2;
    if (size > CATCH_UP_LIMIT && kept.length) break;
    kept.unshift(lines[index]);
  }
  const omitted = kept.length < lines.length ? '(Earlier messages omitted.)\n\n' : '';
  return `${CATCH_UP_INTRO}\n\n${omitted}${kept.join('\n\n')}`;
}

/** Adds the member's missed group messages as hidden context; slash commands go out bare. */
export function withCatchUp(input: string, catchUp: string): string {
  if (!catchUp || input.trimStart().startsWith('/')) return input;
  return buildEditedInput(input, catchUp);
}

/**
 * The member an Auto pick lands on (group chat off): the member you talk to when it is of the chosen brand, else the
 * first other member of that brand that is not muted; with none, the member you talk to answers.
 */
export function autoMember<T extends { slot_id: string; assistant_backend: string }>(
  backend: string,
  active: T,
  members: T[],
  muted: ReadonlySet<string>
): T {
  if (active.assistant_backend === backend) return active;
  return (
    members.find(
      (member) =>
        member.slot_id !== active.slot_id && !muted.has(member.slot_id) && member.assistant_backend === backend
    ) ?? active
  );
}
