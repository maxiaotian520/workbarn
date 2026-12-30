/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { DatabaseSync } from 'node:sqlite';
import { buildEditedInput, catchUpText, DIRECT_NOTE } from '@/common/chat/agentHandOff';
import { isQuotaReply, WORKBARN_CONTEXT_START } from '@/common/platformTypes';
import type { ChatFileRef } from '@/common/types/chatFile';
import type { PhoneMessage } from '@/common/types/phoneRemote';
import type { AgentSettings } from './choice/agents';
import { object, partIds, PhoneError, phoneMessage, text, type Json, type MessagePage, type MessageRow } from './rows';
import type { Row } from './rows';

/*
 * A group chat (team) as one conversation on the phone. Every member writes in a conversation of its own; the chat it
 * grew out of, when there is one, keeps standing for it, so its row on the phone goes on. As on the computer (renderer
 * `pages/team/groupChat`), except that a round in which all members answer is led by the computer's window: a message
 * from the phone is answered by one member.
 */

export type GroupMember = {
  slotId: string;
  name: string;
  conversationId: string;
  /** Its assistant, or the brand when it has none of its own. */
  agent: string;
  lead: boolean;
  pending: number;
};
export type Group = {
  teamId: string;
  /** The conversation it grew out of; made up from the team when there is none. */
  root: Row;
  /** That conversation's parts, oldest first. */
  parts: string[];
  members: GroupMember[];
  updatedAt: number;
};
type Speaker = Pick<GroupMember, 'slotId' | 'name' | 'conversationId'>;
type Phase = '' | 'review' | 'final';
export type GroupItem = {
  /** `asked`: a request Workbarn sent a member during a round; the phone does not show it. */
  kind: 'user' | 'reply' | 'asked';
  at: number;
  member: Speaker;
  phase: Phase;
  row: MessageRow;
  message: PhoneMessage;
};
export type GroupPage = { items: GroupItem[]; older: string };

type Links = { source: Map<string, string>; former: Map<string, string[]> };
type GroupDeps = {
  backend: (method: 'GET' | 'POST' | 'PUT', endpoint: string, body?: unknown) => Promise<unknown>;
  prepare: (endpoint: string, body: unknown) => Promise<unknown>;
  /** WorkbarnCore's database: which conversation a team grew out of, and who was in it before. */
  database?: string;
};

const PAGE = 30;
/** Messages of each member looked through for what another one has not seen. */
const RECORD = 200;
/** Marks a place in the members' messages; a place in the earlier conversation names its part. */
const TIME = '~';

// Keep in step with TEAM_NOTE, reviewNote and integrateNote in renderer `pages/team/groupChat/groupRound.ts`.
const ROUND = 'Group chat is on.';
const REVIEW = 'Write your review yourself';
const FINAL = 'Write the final answer for the user';

/** The step of a round a message to a member asks for. */
function askedPhase(raw: string): Phase {
  const start = raw.indexOf(WORKBARN_CONTEXT_START);
  const note = start < 0 ? '' : raw.slice(start);
  if (!note.includes(ROUND)) return '';
  // A final request quotes the reviews and a review the answer, so the instruction that comes first counts.
  const [review, final] = [note.indexOf(REVIEW), note.indexOf(FINAL)];
  if (review < 0) return final < 0 ? '' : 'final';
  return final < 0 || review < final ? 'review' : 'final';
}

/** The members' messages as one chat, oldest first. */
export function groupItems(feeds: Array<{ member: Speaker; rows: MessageRow[] }>): GroupItem[] {
  return feeds
    .flatMap(({ member, rows }) => {
      let phase: Phase = '';
      return rows.flatMap((row): GroupItem[] => {
        const content = object(row.content);
        // What members tell each other through the team tools is not part of the chat.
        if (content.teammate_message === true) return [];
        const mine = row.type === 'text' && row.position === 'right';
        if (mine) phase = askedPhase(text(content.content));
        const message = phoneMessage(row);
        if (!message || (!mine && isQuotaReply(message.text))) return [];
        const kind = !mine ? 'reply' : phase ? 'asked' : 'user';
        return [{ kind, at: row.created_at ?? 0, member, phase, row, message }];
      });
    })
    .toSorted((a, b) => a.at - b.at);
}

/** What `member` has not seen of the chat: everything since it last took part (renderer `catchUpContext`). */
export function missedBy(items: GroupItem[], member: Speaker): string {
  const last = items.findLastIndex((item) => item.member.conversationId === member.conversationId);
  return catchUpText(
    items
      .slice(last + 1)
      .filter((item) => item.kind !== 'asked' && item.message.role !== 'notice')
      .map(({ kind, member: other, message }) =>
        kind === 'user' ? `User → ${other.name}: ${message.text}` : `${other.name}: ${message.text}`
      )
  );
}

/** The place in a conversation just before a moment, as WorkbarnCore writes it (`message_cursor.rs`). */
const cursorAt = (at: number): string =>
  `v1.${Buffer.from(JSON.stringify({ created_at: at, id: '0' })).toString('base64url')}`;

/** The member a message names first ("@Codex …"); of two names that fit, the longer one. */
const named = (members: GroupMember[], content: string): GroupMember | undefined => {
  const said = content.trimStart().toLowerCase();
  return members
    .filter(({ name }) => {
      const mention = `@${name.toLowerCase()}`;
      return name && said.startsWith(mention) && !/^[\w-]/.test(said.slice(mention.length));
    })
    .toSorted((a, b) => b.name.length - a.name.length)[0];
};

export class GroupChats {
  constructor(private readonly deps: GroupDeps) {}

  /** The group chats that are not archived. */
  async all(): Promise<Group[]> {
    const teams = await this.deps.backend('GET', '/api/teams');
    const { source } = this.links();
    const groups = await Promise.all(
      (Array.isArray(teams) ? teams : []).map(async (team) => {
        const root = source.get(text(object(team).id));
        return this.group(object(team), root ? await this.conversation(root) : null);
      })
    );
    return groups.filter((group) => group !== null);
  }

  /** The group chat an id of the phone stands for; `row` is the conversation with that id, if there is one. */
  async find(id: string, row: Row | null): Promise<Group | null> {
    const extra = object(row?.extra);
    const teamId = row ? text(extra.workbarn_team_id) : id;
    if (!teamId || extra.teamId) return null;
    const team = await this.deps.backend('GET', `/api/teams/${encodeURIComponent(teamId)}`).catch(orMissing);
    return team ? this.group(object(team), row) : null;
  }

  private group(team: Json, root: Row | null): Group | null {
    const teamId = text(team.id);
    const members = (Array.isArray(team.assistants) ? team.assistants : [])
      .map(object)
      .filter((row) => text(row.conversation_id))
      .map((row) => ({
        slotId: text(row.slot_id),
        name: text(row.name),
        conversationId: text(row.conversation_id),
        agent: text(row.assistant_id) || text(row.assistant_backend),
        lead: row.role === 'lead' || row.role === 'leader',
        pending: Number(row.pending_confirmations) || 0,
      }));
    if (!teamId || !members.length) return null;
    return {
      teamId,
      root: root ?? { id: teamId, name: text(team.name), extra: { workspace: text(team.workspace) } },
      parts: root ? partIds(root) : [],
      members,
      updatedAt: Number(team.updated_at) || 0,
    };
  }

  private async conversation(id: string): Promise<Row | null> {
    return (await this.deps
      .backend('GET', `/api/conversations/${encodeURIComponent(id)}`)
      .catch(orMissing)) as Row | null;
  }

  /** WorkbarnCore has no request for this: the teams' answer does not name the conversations around them. */
  private links(): Links {
    const links: Links = { source: new Map(), former: new Map() };
    if (!this.deps.database) return links;
    const db = new DatabaseSync(this.deps.database, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT id, extra FROM conversations WHERE extra LIKE '%_team_id\"%' ORDER BY created_at")
        .all();
      for (const row of rows) {
        const extra = object(JSON.parse(text(row.extra) || '{}'));
        const [source, former] = [text(extra.workbarn_team_id), text(extra.workbarn_former_team_id)];
        if (source && !extra.teamId) links.source.set(source, text(row.id));
        if (former) links.former.set(former, [...(links.former.get(former) ?? []), text(row.id)]);
      }
    } finally {
      db.close();
    }
    return links;
  }

  /** Everybody who wrote in the chat: a removed member keeps its conversation, so what it said stays. */
  private async speakers(group: Group): Promise<Speaker[]> {
    const current = new Set(group.members.map((member) => member.conversationId));
    const former = (this.links().former.get(group.teamId) ?? []).filter((id) => !current.has(id));
    const rows = await Promise.all(former.map((id) => this.conversation(id)));
    return [
      ...rows
        .filter((row) => row !== null)
        .map((row) => ({ slotId: '', name: row.assistant?.name || text(row.name), conversationId: row.id })),
      ...group.members,
    ];
  }

  private async feeds(
    group: Group,
    limit: number,
    before = 0
  ): Promise<Array<{ member: Speaker; rows: MessageRow[]; more: boolean }>> {
    const query = new URLSearchParams({
      limit: String(limit),
      view: 'chat',
      ...(before ? { before: cursorAt(before) } : {}),
    });
    return Promise.all(
      (await this.speakers(group)).map(async (member) => {
        const endpoint = `/api/conversations/${encodeURIComponent(member.conversationId)}/messages?${query}`;
        const page = (await this.deps.backend('GET', endpoint)) as MessagePage | null;
        const rows = page?.items ?? [];
        return { member, rows, more: page?.has_more_before === true && rows.length > 0 };
      })
    );
  }

  /** Whether `before` is a place in the members' messages. */
  static owns = (before: string): boolean => !before || before.startsWith(TIME);

  /** One page of what the members and the user said, oldest first; `older` is empty at its beginning. */
  async page(group: Group, before = ''): Promise<GroupPage> {
    const end = before ? Number(before.slice(TIME.length)) : 0;
    if (before && !(Number.isSafeInteger(end) && end > 0)) throw new PhoneError('invalid');
    const feeds = await this.feeds(group, PAGE, end);
    // A member with older messages is only known from its oldest one here on: before that the others would have gaps.
    const start = Math.max(0, ...feeds.filter((feed) => feed.more).map((feed) => feed.rows[0].created_at ?? 0));
    const items = groupItems(feeds).filter((item) => item.at >= start);
    return { items, older: start ? `${TIME}${start}` : '' };
  }

  /** The member the user is talking to: the one last written to, else the lead. */
  talkingTo(group: Group, items: GroupItem[]): GroupMember {
    const last = items.findLast((item) => item.kind === 'user')?.member.conversationId;
    const { members } = group;
    return (
      members.find((member) => member.conversationId === last) ?? members.find((member) => member.lead) ?? members[0]
    );
  }

  /** Who answers a message: the picked member, the one it names, or the one the user is talking to. */
  async addressed(group: Group, content: string, picked?: string): Promise<GroupMember> {
    const { members } = group;
    if (picked) {
      const member = members.find((row) => row.slotId === picked) ?? members.find((row) => row.agent === picked);
      if (!member) throw new PhoneError('invalid');
      return member;
    }
    return named(members, content) ?? this.talkingTo(group, (await this.page(group)).items);
  }

  /** Before a member can be written to or set; what is wrong with it shows when that is done. */
  async wake(group: Group): Promise<void> {
    await this.deps.backend('POST', `/api/teams/${group.teamId}/session`, {}).catch((): null => null);
  }

  /** Model and effort of a member, only to values it offers. A member at work keeps its own until it is done. */
  async set(group: Group, member: GroupMember, settings: AgentSettings): Promise<void> {
    const endpoint = `/api/teams/${group.teamId}/conversations/${encodeURIComponent(member.conversationId)}/config-options`;
    for (const [category, value] of [
      ['model', settings.model],
      ['thought_level', settings.effort],
    ] as const) {
      if (!value) continue;
      try {
        // One after the other: a model can bring its own efforts.
        const { config_options: found } = object(await this.deps.backend('GET', endpoint));
        const option = (Array.isArray(found) ? found : []).map(object).find((row) => row.category === category);
        const offered = (Array.isArray(option?.options) ? option.options : []).some(
          (row) => object(row).value === value
        );
        if (option && offered && option.current_value !== value)
          await this.deps.backend('PUT', `${endpoint}/${encodeURIComponent(text(option.id))}`, { value });
      } catch (error) {
        console.warn('[PhoneRemote] The member did not take a setting:', error);
      }
    }
  }

  /**
   * Sends the user's message to one member. It is told out of sight what it missed; `earlier` is the conversation the
   * chat grew out of, for a member that was never written to.
   */
  async send(
    group: Group,
    member: GroupMember,
    content: string,
    earlier: () => Promise<string>,
    files: ChatFileRef[] = []
  ): Promise<void> {
    const endpoint = `/api/teams/${group.teamId}/${member.lead ? '' : `agents/${encodeURIComponent(member.slotId)}/`}messages`;
    let input = content;
    if (!content.trimStart().startsWith('/')) {
      const items = groupItems(await this.feeds(group, RECORD));
      const isNew = !items.some((item) => item.member.conversationId === member.conversationId);
      const notes = [DIRECT_NOTE, isNew && group.parts.length ? await earlier() : '', missedBy(items, member)];
      input = buildEditedInput(content, notes.filter(Boolean).join('\n\n'));
    }
    let body: unknown = { content: input, ...(files.length ? { files } : {}) };
    try {
      body = await this.deps.prepare(endpoint, body);
    } catch (error) {
      console.warn('[PhoneRemote] Sent without memory:', error);
    }
    await this.deps.backend('POST', endpoint, body);
  }

  /** The turns and queued work of every member, with the agents and commands they started. */
  async stop(group: Group): Promise<void> {
    await this.deps.backend('POST', `/api/teams/${group.teamId}/stop`, {});
  }
}

function orMissing(error: unknown): null {
  if (error instanceof PhoneError && error.code === 'notFound') return null;
  throw error;
}
