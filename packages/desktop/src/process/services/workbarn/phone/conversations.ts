/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseAskBlock, type AppChatContext, type AskBlockQuestion, type InstalledApp } from '@/common/platformTypes';
import type {
  PhoneApproval,
  PhoneConversation,
  PhoneConversationState,
  PhoneConversationView,
} from '@/common/types/phoneRemote';
import {
  buildEditedInput,
  buildTranscriptHint,
  carriedPermission,
  continueWith,
  HANDOFF_CHARS,
  isTempChat,
  isTempPart,
  JOINED_CONVERSATION_INTRO,
  partsToHandOver,
  SWITCH_INTRO,
  TEMP_ENDED_INTRO,
  TEMP_PART_KEY,
} from '@/common/chat/agentHandOff';
import { uploadFileRef, type ChatFileRef } from '@/common/types/chatFile';
import { isFollowed, type TaskEntry } from '@process/startup/taskLoop';
import { endAgent } from '../auto/workerSession';
import {
  AUTO_CHOICE,
  agentSettings,
  shownSettings,
  type AgentChoice,
  type AgentSettings,
  type PhoneAgent,
} from './choice/agents';
import { liveSettings, storedSettings } from './choice/sessionSettings';
import {
  isAuto,
  TurnChooser,
  type Answering,
  type AutoRouting,
  type PhoneChoice,
  type TurnPlan,
} from './choice/turnChoice';

import { GroupChats, type Group, type GroupMember, type GroupPage } from './groupChat';
import {
  object,
  openQuestions,
  partIds,
  PhoneError,
  phoneMessage,
  rootOf,
  runningSteps,
  text,
  withFiles,
  type Json,
  type MessagePage,
  type MessageRow,
  type Row,
} from './rows';

/** The answers of a request body: the chosen labels per question, or null to dismiss the questions. */
export function readAnswers(value: unknown): string[][] | null {
  const isLabel = (label: unknown): label is string => typeof label === 'string' && label.length <= 2000;
  const isRow = (row: unknown): row is string[] => Array.isArray(row) && row.every(isLabel);
  if (value === null) return null;
  if (Array.isArray(value) && value.every(isRow)) return value;
  throw new PhoneError('invalid');
}

/** A picture sent with a message; `name` is what its file is called. */
export type PhoneImage = { name: string; mimeType: string; data: Uint8Array<ArrayBuffer> };
const IMAGE_ENDINGS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/** The pictures of a request body: `[{ mimeType, data }]`, `data` in base64. */
export function readImages(value: unknown): PhoneImage[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new PhoneError('invalid');
  return value.map(object).map((row, index) => {
    const mimeType = text(row.mimeType);
    const data = new Uint8Array(Buffer.from(text(row.data), 'base64'));
    const ending = Object.hasOwn(IMAGE_ENDINGS, mimeType) && IMAGE_ENDINGS[mimeType];
    if (!ending || !data.length) throw new PhoneError('invalid');
    return { name: `phone-${index + 1}.${ending}`, mimeType, data };
  });
}

/** The registered apps, and what a conversation of an app's 「项目对话」 panel starts with. */
export type PhoneApps = {
  list: () => Array<Pick<InstalledApp, 'id' | 'name' | 'workspace'>>;
  chatContext: (id: string) => AppChatContext;
};

export type PhoneConversationDeps = {
  backendPort: () => number;
  projectName: (workspace: string) => string;
  /** WorkbarnCore's database, for the settings of an agent that is not running. */
  database?: string;
  /** What the chat's own send box does before a message leaves: adds the project memory. */
  prepare: (endpoint: string, body: unknown) => Promise<unknown>;
  task: (conversationId: string) => Pick<TaskEntry, 'state'> | null;
  /** The user pressed stop: no automatic follow-up until the user writes again. */
  stopFollowing: (conversationId: string) => void;
  /** Ends a conversation's parallel agents and the agents of its earlier parts. */
  stopOthers?: (rootId: string, currentId: string) => Promise<unknown>;
  /** How many parallel agents of a conversation wait or work. */
  parallel?: (rootId: string) => number;
  t: (key: string, options?: Record<string, unknown>) => string;
  /** Auto's decisions; without it an Auto conversation goes on with the agent it has. */
  auto?: AutoRouting;
  /**
   * What an agent that begins to work on this mail or chat is told; `more` is added to it. Only with this can the
   * conversations about a mail or chat be opened: the phone page is not given them.
   */
  messageContext?: (key: string, more: string) => Promise<string>;
  /** What a conversation of the Messages assistant is told; with an account, that account's messages. */
  inboxContext?: (account: string) => string;
  /** Without them no app conversation can be started. */
  apps?: PhoneApps;
  /** A conversation was created here instead of by the interface. */
  onCreated?: (body: unknown, response: unknown) => void;
};

const LIST_FETCH = 200;
/** Conversations looked through for the whole list, and for those about a mail, chat or account. */
const MESSAGE_FETCH = 1000;
/** Messages of each part that an agent taking over is given (the text is cut to HANDOFF_CHARS). */
const HANDOFF_FETCH = 200;
const LIST_MAX = 40;
/** A program on this computer keeps a list of its own, so it is given all that Workbarn's sidebar has. */
const FOLDER_LIST_MAX = 300;
const PAGE = 30;
/** Parts looked through for one page: a conversation continued by many agents has short parts. */
const PAGE_PARTS = 6;
const REQUEST_MS = 20_000;

/** Workers have their own views, and what a member of a group chat writes, also a removed one, is part of that chat. */
const isOwn = (row: Row): boolean => isFollowed(row) && !object(row.extra).workbarn_former_team_id;
/** Chats about one mail or chat message live on the Messages page. */
const isShown = (row: Row): boolean => isOwn(row) && !messageOf(row);
/** The mail or chat the conversation is about, by its key; empty for every other conversation. */
const messageOf = (row: Row): string => {
  const inbox = text(object(row.extra).workbarn_inbox);
  return inbox === 'all' ? '' : inbox;
};
/** On the Messages page a handed-over reply is sent by the open page; from the phone nothing is there to do it. */
const FROM_PHONE =
  'I am writing from my phone. If I tell you in this message to send the reply, do not hand it over in a ```send block: save it as a draft in the same thread and send it with the tools of that mailbox or chat (which ask for confirmation in a Windows dialog on my computer), then tell me whether it went out. If it was not confirmed, say so and do not try another way.';
const hiddenNotes = (...notes: Array<string | undefined>): string => notes.filter(Boolean).join('\n\n');
/** Conversations without a project: those of the Messages assistant, and chats that only have a folder of their own. */
export type ConversationGroup = 'inbox' | 'general' | '';
export type FolderConversation = PhoneConversation & {
  workspace: string;
  group: ConversationGroup;
  /** The app whose 「项目对话」 panel holds it. */
  app: string;
  /** The account of the Messages page it is about, and whether it is that account's own lasting conversation. */
  account: string;
  total: boolean;
};
/** What a conversation is set to, and why Auto chose the agent that answers now. */
export type ConversationSetup = Required<PhoneChoice> & {
  /** The agent and model answering now, in words. */
  by: string;
  reason: string;
  /** In a group chat its members, the only ones that can answer there. */
  agents?: AgentChoice[];
};
export type NewConversation = {
  /** Empty: a general chat, or with `group` one of the Messages assistant's. */
  workspace: string;
  group?: 'inbox' | '';
  text: string;
  images?: PhoneImage[];
  choice: PhoneChoice;
  name?: string;
  /** The mail or chat it is about, by its key. */
  about?: string;
  /** With `group`: the account it is about; `total` marks that account's own lasting conversation. */
  account?: { id: string; total: boolean };
  /** The registered app it belongs to; its folder is the app's. */
  app?: string;
};
const groupOf = (extra: Json): ConversationGroup =>
  extra.workbarn_inbox === 'all' ? 'inbox' : extra.is_temporary_workspace === true ? 'general' : '';
/** The account whose own lasting conversation this is. */
const totalOf = (row: Row): string => {
  const extra = object(row.extra);
  return extra.workbarn_inbox_total === true ? text(extra.workbarn_inbox_account) : '';
};
const appOf = (row: Row): string => text(object(row.extra).workbarn_app);

/** The next place in a list of parts. */
type PartPage = { rows: MessageRow[]; older: string };
/** What an id of the phone stands for. */
type Opened = { group: Group | null; root: Row; current: Row };

/** An agent as a choice: how Workbarn starts it stays here. */
const offered = ({ joined: _joined, yolo: _yolo, login: _login, ...agent }: PhoneAgent): AgentChoice => agent;

const isAutoThread = (root: Row): boolean => object(root.extra).workbarn_auto === true;
/** As created; `PhoneConversations.now` knows what was changed since. */
const createdWith = (row: Row): Answering => {
  const extra = object(row.extra);
  return {
    backend: row.assistant?.backend || text(extra.backend) || text(extra.workbarn_engine),
    agentId: row.assistant?.id ?? '',
    model: text(extra.current_model_id),
    effort: text(extra.thought_level),
  };
};

/** Rows looked through for steps that still run. */
const STEPS_PAGE = 100;
/** What a paired phone can do with conversations, on top of the local backend. Nothing else is reachable. */
export class PhoneConversations {
  private readonly chooser: TurnChooser;
  private readonly groups: GroupChats;

  constructor(private readonly deps: PhoneConversationDeps) {
    this.chooser = new TurnChooser((method, endpoint) => this.backend(method, endpoint), deps.auto);
    this.groups = new GroupChats({
      backend: (method, endpoint, body) => this.backend(method, endpoint, body),
      prepare: deps.prepare,
      database: deps.database,
    });
  }

  /** The agents and models a message can be sent to. */
  async agents(): Promise<AgentChoice[]> {
    return (await this.chooser.agents()).map(offered);
  }

  /**
   * Who answers now and with which settings. They may have been changed at the computer or here since the conversation
   * was created, so a running agent is asked and the session of one that rests is looked up; no agent is started.
   */
  private async now(current: Row): Promise<Answering> {
    const live = current.runtime?.has_task
      ? await this.backend('POST', `/api/conversations/${current.id}/runtime/ensure`, {}).catch((): null => null)
      : null;
    return { ...createdWith(current), ...this.stored(current.id), ...liveSettings(live) };
  }

  private stored(id: string): AgentSettings {
    return this.deps.database ? storedSettings(this.deps.database, id) : {};
  }

  /** What the conversation is set to, for a program that shows it. */
  async setup(id: string): Promise<ConversationSetup> {
    const opened = await this.open(id);
    if (opened.group) return this.groupSetup(opened.group);
    const { root, current } = opened;
    const extra = object(current.extra);
    const now = await this.now(current);
    const agent = await this.chooser.find(now.agentId || now.backend).catch((): undefined => undefined);
    const shown = agent ? shownSettings(agent, now.model, now.effort) : { model: now.model, effort: now.effort };
    return {
      agent: isAutoThread(root) ? AUTO_CHOICE : (agent?.id ?? now.agentId),
      model: shown.model ?? '',
      effort: shown.effort ?? '',
      search: object(root.extra).workbarn_strong_search === true,
      by: [agent?.name, agent?.models.find((row) => row.id === shown.model)?.name].filter(Boolean).join(' · '),
      reason: text(extra.workbarn_auto_reason),
    };
  }

  async list(): Promise<PhoneConversation[]> {
    const rows = await this.listWithFolders(LIST_MAX);
    return rows.map(({ id, title, project, state, updatedAt }) => ({ id, title, project, state, updatedAt }));
  }

  private async latest(limit: number): Promise<Row[]> {
    const data = object(await this.backend('GET', `/api/conversations?limit=${limit}`));
    return Array.isArray(data.items) ? (data.items as Row[]) : [];
  }

  /** Every conversation, for a program that keeps a list of its own. */
  async listForGroups(): Promise<FolderConversation[]> {
    return this.folders(await this.latest(MESSAGE_FETCH), FOLDER_LIST_MAX);
  }

  /** The list with each conversation's folder, for a program on this computer; the phone page is not told paths. */
  async listWithFolders(max = FOLDER_LIST_MAX): Promise<FolderConversation[]> {
    return this.folders(await this.latest(LIST_FETCH), max);
  }

  private async folders(found: Row[], max: number): Promise<FolderConversation[]> {
    const rows = found.filter(isShown);
    const known = new Map(rows.map((row) => [row.id, row]));
    const newest = new Map<string, number>();
    for (const row of rows) {
      const at = row.modified_at || row.created_at || 0;
      newest.set(rootOf(row), Math.max(newest.get(rootOf(row)) ?? 0, at));
    }
    const chats = await this.groups.all().catch((error: unknown): Group[] => {
      // The other conversations are shown all the same.
      console.warn('[PhoneRemote] The group chats could not be read:', error);
      return [];
    });
    const groups = new Map(chats.filter(({ root }) => !messageOf(root)).map((group) => [group.root.id, group]));
    const written = new Map(found.map((row) => [row.id, row]));
    for (const [id, group] of groups) {
      const rows = group.members.map((member) => written.get(member.conversationId)).filter((row) => row !== undefined);
      newest.set(id, Math.max(...rows.map((row) => row.modified_at || row.created_at || 0), 0) || group.updatedAt);
    }
    const roots = [...newest].toSorted((a, b) => b[1] - a[1]).slice(0, max);
    // The list has no live state; only a row that is not finished is worth asking about.
    const live = (row: Row): Promise<Row> | Row =>
      row.status === 'finished' ? row : this.conversation(row.id).catch(() => row);
    const views = await Promise.all(
      roots.map(async ([id, updatedAt]): Promise<FolderConversation | null> => {
        const group = groups.get(id);
        if (group) {
          const rows = group.members.map((member) => written.get(member.conversationId));
          const state = this.groupState(group, await Promise.all(rows.filter((row) => row !== undefined).map(live)));
          return this.placed(group.root, state, updatedAt);
        }
        // An old conversation that a new agent continues: its root may lie beyond the rows that were read.
        const root = known.get(id) ?? (await this.conversation(id).catch((): null => null));
        if (!root || !isShown(root)) return null;
        const last = partIds(root).at(-1)!;
        return this.placed(root, this.state(await live(known.get(last) ?? { ...root, id: last })), updatedAt);
      })
    );
    return views.filter((view) => view !== null);
  }

  private placed(root: Row, state: PhoneConversationState, updatedAt: number): FolderConversation {
    const extra = object(root.extra);
    return {
      ...this.summary(root, state, updatedAt),
      workspace: text(extra.workspace),
      group: groupOf(extra),
      app: appOf(root),
      account: text(extra.workbarn_inbox_account),
      total: totalOf(root) !== '',
    };
  }

  /** The conversation about each mail or chat that has one (the latest one), by the message's key. */
  aboutMessages(): Promise<Map<string, { id: string; at: number }>> {
    return this.latestAbout(messageOf);
  }

  /** The lasting conversation of each account that has one, by the account. */
  aboutAccounts(): Promise<Map<string, { id: string; at: number }>> {
    return this.latestAbout(totalOf);
  }

  private async latestAbout(subject: (row: Row) => string): Promise<Map<string, { id: string; at: number }>> {
    const rows = (await this.latest(MESSAGE_FETCH)).filter((row) => subject(row));
    const known = new Set(rows.map((row) => row.id));
    const found = new Map<string, { id: string; at: number }>();
    for (const row of rows) {
      const at = row.modified_at || row.created_at || 0;
      if (known.has(rootOf(row)) && at >= (found.get(subject(row))?.at ?? 0))
        found.set(subject(row), { id: rootOf(row), at });
    }
    return found;
  }

  /** One page of a conversation's parts; `before` as `older` of the page after it. */
  private async partPage(parts: string[], before = ''): Promise<PartPage> {
    const separator = before.indexOf('|');
    let index = before ? parts.indexOf(before.slice(0, separator)) : parts.length - 1;
    if (index < 0 || (before && separator < 0)) throw new PhoneError('invalid');
    let cursor = before ? before.slice(separator + 1) : '';
    let rows: MessageRow[] = [];
    let older = '';
    for (let visited = 0; visited < PAGE_PARTS; visited += 1) {
      const query = new URLSearchParams({ limit: String(PAGE), view: 'chat', ...(cursor ? { before: cursor } : {}) });
      const page = (await this.backend(
        'GET',
        `/api/conversations/${encodeURIComponent(parts[index])}/messages?${query}`
      )) as MessagePage | null;
      const items = page?.items ?? [];
      rows = [...items, ...rows];
      if (page?.has_more_before && page.oldest_cursor && items.length) {
        older = `${parts[index]}|${page.oldest_cursor}`;
        cursor = page.oldest_cursor;
      } else {
        index -= 1;
        cursor = '';
        older = index >= 0 ? `${parts[index]}|` : '';
      }
      if (!older || rows.filter((row) => phoneMessage(row)).length >= PAGE / 2) break;
    }
    return { rows, older };
  }

  async read(id: string, before = ''): Promise<PhoneConversationView> {
    const opened = await this.open(id);
    if (opened.group) return this.readGroup(opened.group, before);
    const { root, current } = opened;
    const { rows, older } = await this.partPage(partIds(root), before);
    const processing = current.runtime?.is_processing === true;
    const latest = !before;
    const [approvals, activity, background] = latest
      ? await Promise.all([
          this.approvals(current),
          processing ? this.activity(current.id) : '',
          processing ? 0 : this.background(current, this.deps.parallel?.(root.id)),
        ])
      : [[], '', 0];
    return {
      ...this.summary(root, this.state(current), current.modified_at ?? root.modified_at ?? 0),
      agent: current.assistant?.name ?? '',
      messages: rows
        .map(phoneMessage)
        .filter((message) => message !== null)
        .map(withFiles),
      older,
      approvals,
      ask: latest && !processing ? openQuestions(rows) : [],
      activity,
      background,
      canSend: !processing || current.runtime?.supports_midturn_delivery === true,
    };
  }

  /** Sends a message; `choice` changes who answers it and how, from this message on. */
  async send(id: string, content: string, choice: PhoneChoice = {}, images: PhoneImage[] = []): Promise<void> {
    const opened = await this.open(id);
    if (opened.group) return this.sendToGroup(opened.group, content, choice, images);
    const { root, current } = opened;
    const picks = Boolean(choice.agent || choice.model || choice.effort);
    const note = messageOf(root) ? FROM_PHONE : '';
    if (current.runtime?.is_processing) {
      // The running turn takes the message in; another agent cannot answer in the middle of it.
      if (picks || !current.runtime.supports_midturn_delivery) throw new PhoneError('busy');
      await this.set(root, choice);
      return this.deliver(current.id, note ? buildEditedInput(content, note) : content, images);
    }
    const now = await this.now(current);
    const auto = choice.agent ? isAuto(choice) : isAutoThread(root) && !picks;
    let plan: TurnPlan | null = null;
    if (auto) plan = await this.chooser.routed(root.id, content, images.length > 0, now);
    else if (picks) {
      plan = await this.chooser.picked(choice, now);
      if (!plan) throw new PhoneError('invalid');
    }
    await this.set(root, choice, auto);
    if (plan?.agent) return this.handOff(root, current, plan.agent, plan, content, images);
    // 「临时聊天」 was switched at the computer since the last message: the same agent goes on in a new part.
    const same = isTempChat(root) === isTempPart(current) ? undefined : await this.chooser.find(now.agentId);
    if (same) {
      const settings = { model: plan?.settings.model || now.model, effort: plan?.settings.effort || now.effort };
      const next = { extra: plan?.extra ?? {}, note: plan?.note ?? '', settings };
      return this.handOff(root, current, same, next, content, images);
    }
    // The agent may not have been started since Workbarn was; a slow or failed start is settled by the send itself.
    await this.backend('POST', `/api/conversations/${current.id}/runtime/ensure`, {}).catch((): null => null);
    if (plan) await this.apply(current.id, plan);
    const hidden = hiddenNotes(plan?.note, note);
    return this.deliver(current.id, hidden ? buildEditedInput(content, hidden) : content, images);
  }

  /** The switches of the conversation itself, kept on its root. */
  private async set(root: Row, { search }: PhoneChoice, auto = isAutoThread(root)): Promise<void> {
    const extra = {
      ...(auto === isAutoThread(root) ? {} : { workbarn_auto: auto }),
      ...(search === undefined || search === (object(root.extra).workbarn_strong_search === true)
        ? {}
        : { workbarn_strong_search: search }),
    };
    if (Object.keys(extra).length) await this.note(root.id, extra);
  }

  private async note(id: string, extra: Json): Promise<void> {
    await this.backend('PATCH', `/api/conversations/${id}`, { extra, merge_extra: true });
  }

  /** Model and effort of the agent answering now, only to values it offers. */
  private async apply(id: string, { settings, extra }: TurnPlan): Promise<void> {
    for (const [category, value] of [
      ['model', settings.model],
      ['thought_level', settings.effort],
    ] as const) {
      if (!value) continue;
      // One after the other: the agent takes one change at a time, and a model can bring its own efforts.
      // WorkbarnCore remembers it with the session, and refuses it in the conversation's own record.
      await this.option(id, category, value).catch((error: unknown) =>
        console.warn('[PhoneRemote] The agent did not take a setting:', error)
      );
    }
    if (Object.keys(extra).length)
      await this.note(id, extra).catch((error: unknown) =>
        console.warn('[PhoneRemote] The reason of a choice was not kept:', error)
      );
  }

  private async option(id: string, category: string, value: string): Promise<void> {
    const runtime = object(await this.backend('POST', `/api/conversations/${id}/runtime/ensure`, {}));
    const options = (Array.isArray(runtime.config_options) ? runtime.config_options : []).map(object);
    const option = options.find((row) => row.category === category);
    const offered = (Array.isArray(option?.options) ? option.options : []).some((row) => object(row).value === value);
    if (!option || !offered) return;
    if (option.current_value !== value)
      await this.backend('PUT', `/api/conversations/${id}/config-options/${encodeURIComponent(text(option.id))}`, {
        value,
      });
  }

  /**
   * Another agent goes on with the conversation, as when it is switched in the chat (renderer `useAgentThread`): a new
   * part that is given what was said so far. Turns the user replaced in the chat are known only there, so they are in it.
   */
  private async handOff(
    root: Row,
    current: Row,
    agent: PhoneAgent,
    plan: TurnPlan,
    content: string,
    images: PhoneImage[]
  ): Promise<void> {
    const parts = partIds(root);
    const previous = object(current.extra);
    const { settings } = plan;
    const { extra, mcpIds } = continueWith(previous, root.id, agent.backend, settings.model);
    const before = await this.chooser.find(createdWith(current).agentId);
    const mode = text(previous.session_mode) || undefined;
    const permission = before?.id === agent.id ? mode : carriedPermission(mode, before?.yolo, agent.yolo);
    const temp = isTempChat(root);
    const handed = temp ? await this.tempParts(root, current) : parts;
    const intro = !temp && isTempPart(current) ? TEMP_ENDED_INTRO : SWITCH_INTRO;
    const said = hiddenNotes(handed.length ? await this.transcript(handed, intro) : '', plan.note);
    // What the first agent was given out of sight (a mail, an app's rules) is not in what was said.
    const hidden = await this.startingContext(object(root.extra), said);
    const id = await this.make(
      text(root.name),
      agent,
      settings,
      { ...extra, ...(temp ? { [TEMP_PART_KEY]: true } : {}), ...plan.extra },
      {
        ...(mcpIds.length ? { mcp_ids: mcpIds } : {}),
        ...(permission ? { permission } : {}),
      }
    );
    await this.note(root.id, { workbarn_thread_parts: [...parts.slice(1), id] });
    await this.start(id, hidden ? buildEditedInput(content, hidden) : content, images);
  }

  /** The parts of the temporary chat going on now; the ones before it are not handed over. */
  private async tempParts(root: Row, current: Row): Promise<string[]> {
    const rows = await Promise.all(
      partIds(root).map((id) =>
        id === root.id ? root : id === current.id ? current : this.backend('GET', `/api/conversations/${id}`)
      )
    );
    return partsToHandOver(rows.map(object), true, (row) => row).map((row) => text(row.id));
  }

  /** What was said in these parts, for an agent that was not there. */
  private async transcript(parts: string[], intro: string): Promise<string> {
    const pages = await Promise.all(
      parts.map((part) => this.backend('GET', `/api/conversations/${part}/messages?limit=${HANDOFF_FETCH}`))
    );
    const turns = pages
      .flatMap((page) => (page as MessagePage | null)?.items ?? [])
      .map(phoneMessage)
      .filter((message) => message !== null && message.role !== 'notice')
      .toSorted((a, b) => a.createdAt - b.createdAt)
      .map(({ role, text: said }) => ({
        role: role === 'user' ? ('user' as const) : ('assistant' as const),
        text: said,
      }));
    return buildTranscriptHint(turns, HANDOFF_CHARS, intro);
  }

  /** What an agent that begins to work in such a conversation is told out of sight; `more` goes with it. */
  private async startingContext(extra: Json, more?: string): Promise<string> {
    const inbox = text(extra.workbarn_inbox);
    if (inbox && inbox !== 'all') {
      const context = await this.deps.messageContext?.(inbox, more ?? '');
      return hiddenNotes(context ?? more, FROM_PHONE);
    }
    if (inbox) return hiddenNotes(this.deps.inboxContext?.(text(extra.workbarn_inbox_account)), more);
    const app = this.app(text(extra.workbarn_app));
    return hiddenNotes(app && this.deps.apps?.chatContext(app.id).context, more);
  }

  private app(id: string): ReturnType<PhoneApps['list']>[number] | undefined {
    return id ? this.deps.apps?.list().find((row) => row.id === id) : undefined;
  }

  /** The connections and permission mode an app gives its conversations, as its panel does (renderer `appChat`). */
  private async appSetup(id: string, yolo?: string): Promise<{ extra: Json; overrides: Json }> {
    const { mcp, permission } = this.deps.apps!.chatContext(id);
    const wanted = new Set(mcp.map((name) => name.trim().toLowerCase()));
    const known = wanted.size ? await this.backend('GET', '/api/mcp/servers') : [];
    const servers = (Array.isArray(known) ? known : [])
      .map(object)
      .filter((row) => row.enabled !== false && wanted.has(text(row.name).trim().toLowerCase()));
    const ids = servers.map((row) => text(row.id));
    return {
      extra: {
        workbarn_app: id,
        selected_mcp_server_ids: ids,
        selected_session_mcp_servers: servers.map((row) => ({ id: row.id, name: row.name, transport: row.transport })),
      },
      overrides: { mcp_ids: ids, ...(permission === 'auto' ? { permission: yolo || 'yolo' } : {}) },
    };
  }

  /** Creates a backend conversation as the interface does. */
  private async make(
    name: string,
    agent: PhoneAgent,
    settings: AgentSettings,
    extra: Json,
    overrides: Json = {}
  ): Promise<string> {
    const chosen = {
      ...(settings.model ? { model: settings.model } : {}),
      ...(settings.effort ? { thought_level: settings.effort } : {}),
      ...overrides,
    };
    const body = {
      name,
      assistant: { id: agent.id, ...(Object.keys(chosen).length ? { conversation_overrides: chosen } : {}) },
      extra: { ...extra, ...(settings.model ? { current_model_id: settings.model } : {}) },
    };
    const prepared = await this.deps.prepare('/api/conversations', body);
    const created = object(await this.backend('POST', '/api/conversations', prepared));
    const id = text(created.id);
    if (!id) throw new PhoneError('unavailable');
    this.deps.onCreated?.(prepared, { data: created });
    return id;
  }

  private async start(id: string, content: string, images: PhoneImage[]): Promise<void> {
    await this.backend('POST', `/api/conversations/${id}/runtime/ensure`, {}).catch((): null => null);
    await this.deliver(id, content, images);
  }

  private async deliver(id: string, content: string, images: PhoneImage[]): Promise<void> {
    const endpoint = `/api/conversations/${id}/messages`;
    const files = await this.upload(id, images);
    let body: unknown = { content, ...(files.length ? { files } : {}) };
    try {
      body = await this.deps.prepare(endpoint, body);
    } catch (error) {
      // As in the chat: a message is not held back because memory is unavailable.
      console.warn('[PhoneRemote] Sent without memory:', error);
    }
    await this.backend('POST', endpoint, body);
  }

  /** Keeps the pictures where those pasted into the chat are kept, for a message of this conversation. */
  private upload(id: string, images: PhoneImage[]): Promise<ChatFileRef[]> {
    return Promise.all(
      images.map(async ({ name, mimeType, data }) => {
        const form = new FormData();
        form.set('file', new Blob([data], { type: mimeType }), name);
        form.set('conversation_id', id);
        const stored = text(await this.backend('POST', '/api/fs/upload', form));
        if (!stored) throw new PhoneError('unavailable');
        return uploadFileRef(stored);
      })
    );
  }

  /** Starts a conversation with the user's default permission mode, and sends the first message. */
  async create(request: NewConversation): Promise<string> {
    const { group = '', text: content, images = [], choice, about, account } = request;
    const app = this.app(request.app ?? '');
    if (request.app && (!app || group || about)) throw new PhoneError('notFound');
    const workspace = app?.workspace ?? request.workspace;
    if (workspace) {
      const folder = path.isAbsolute(workspace) ? await fs.stat(workspace).catch((): null => null) : null;
      if (group || about || !folder?.isDirectory()) throw new PhoneError('invalid');
    }
    const auto = isAuto(choice);
    const decisionId = `auto-start-${randomUUID()}`;
    const plan = auto
      ? await this.chooser.routed(decisionId, content, images.length > 0)
      : await this.chooser.picked(choice);
    if (!plan?.agent) throw new PhoneError(auto ? 'unavailable' : 'invalid');
    const setup = app ? await this.appSetup(app.id, plan.agent.yolo) : undefined;
    const extra: Json = {
      ...(workspace ? { workspace: path.normalize(workspace) } : {}),
      ...(about ? { workbarn_inbox: about } : group ? { workbarn_inbox: 'all' } : {}),
      ...(group && account ? { workbarn_inbox_account: account.id, workbarn_inbox_total: account.total } : {}),
      ...setup?.extra,
      workbarn_engine: plan.agent.backend,
      ...(auto ? { workbarn_auto: true } : {}),
      ...(choice.search ? { workbarn_strong_search: true } : {}),
      ...plan.extra,
    };
    const hidden = await this.startingContext(extra, plan.note);
    const name = request.name ?? content.split('\n')[0].slice(0, 40);
    const id = await this.make(name, plan.agent, plan.settings, extra, setup?.overrides);
    if (auto) this.chooser.adopt(decisionId, id);
    await this.start(id, hidden ? buildEditedInput(content, hidden) : content, images);
    return id;
  }

  async stop(id: string): Promise<void> {
    const opened = await this.open(id);
    if (opened.group) return this.groups.stop(opened.group);
    const { root, current } = opened;
    // First, so the follow-up does not start the agent again when this turn ends.
    this.deps.stopFollowing(current.id);
    // As the stop button on the computer: the reply and everything it started.
    await Promise.all([
      endAgent({ backend: (method, path, body) => this.backend(method, path, body) }, current.id),
      this.deps.stopOthers?.(root.id, current.id),
    ]);
  }

  /** Only an option of a request that is still open is passed on; the phone cannot make one up. */
  async approve(id: string, approvalId: string, value: string): Promise<void> {
    const { request, conversation } = await this.asked(id, approvalId);
    if (!request || request.questions) throw new PhoneError('gone');
    if (!request.options.some((option) => option.value === value)) throw new PhoneError('invalid');
    await this.backend(
      'POST',
      `/api/conversations/${conversation}/confirmations/${encodeURIComponent(approvalId)}/confirm`,
      {
        msg_id: '',
        data: { value },
        always_allow: value === 'proceed_always',
      }
    );
  }

  /** `answers` holds the chosen labels per question, in order; null dismisses the questions. */
  async answer(id: string, approvalId: string, answers: string[][] | null): Promise<void> {
    const { request, conversation } = await this.asked(id, approvalId);
    const questions = request?.questions;
    if (!questions) throw new PhoneError('gone');
    if (answers && (answers.length !== questions.length || answers.some((labels) => !labels.length)))
      throw new PhoneError('invalid');
    await this.backend(
      'POST',
      `/api/conversations/${conversation}/asks/${encodeURIComponent(approvalId)}/answer`,
      answers
        ? { answers: questions.map((row, index) => ({ question: row.question, labels: answers[index] })) }
        : { decline: true }
    );
  }

  /** An open request of the conversation (in a group chat: of any member), and the backend conversation that has it. */
  private async asked(id: string, approvalId: string): Promise<{ request?: PhoneApproval; conversation: string }> {
    const opened = await this.open(id);
    const rows = opened.group ? await this.rowsOf(opened.group) : [opened.current];
    for (const row of rows) {
      // oxlint-disable-next-line no-await-in-loop -- nearly always only one member asks
      const request = (await this.approvals(row)).find((one) => one.id === approvalId);
      if (request) return { request, conversation: row.id };
    }
    return { conversation: '' };
  }

  /** The conversation the phone names (always a root it was shown) and the part that is live now, or its group chat. */
  private async open(id: string): Promise<Opened> {
    const root = await this.conversation(id).catch((error: unknown): null => {
      if (error instanceof PhoneError && error.code === 'notFound') return null;
      throw error;
    });
    const isAllowed = root && (this.deps.messageContext !== undefined || !messageOf(root));
    if (!root || isAllowed) {
      const group = await this.groups.find(id, root);
      if (group) return { group, root: group.root, current: group.root };
    }
    if (!root || !isAllowed || !isOwn(root) || rootOf(root) !== root.id) throw new PhoneError('notFound');
    const last = partIds(root).at(-1)!;
    return { group: null, root, current: last === root.id ? root : await this.conversation(last) };
  }

  private rowsOf(group: Group): Promise<Row[]> {
    return Promise.all(group.members.map((member) => this.conversation(member.conversationId)));
  }

  private groupState(group: Group, rows: Row[]): PhoneConversationState {
    const states = rows.map((row) => this.state(row));
    if (group.members.some((member) => member.pending) || states.includes('approval')) return 'approval';
    return states.includes('running') ? 'running' : 'idle';
  }

  private async readGroup(group: Group, before: string): Promise<PhoneConversationView> {
    const { root, parts } = group;
    const latest = !before;
    const chat: GroupPage = GroupChats.owns(before) ? await this.groups.page(group, before) : { items: [], older: '' };
    const shown = chat.items.filter((item) => item.kind !== 'asked');
    // Where the members' messages begin, the conversation the chat grew out of goes on backwards.
    let earlier: PartPage = { rows: [], older: chat.older };
    if (!GroupChats.owns(before)) earlier = await this.partPage(parts, before);
    else if (!chat.older && parts.length)
      earlier = shown.length < PAGE / 2 ? await this.partPage(parts) : { rows: [], older: `${parts.at(-1)}|` };
    const rows = await this.rowsOf(group);
    const busy = rows.filter((row) => row.runtime?.is_processing);
    // Replies that grow side by side could not be told apart: with several members at work each is shown when it is done.
    const growing = new Set(
      busy.length > 1
        ? busy.map((row) => chat.items.findLast((item) => item.member.conversationId === row.id)?.message.id)
        : []
    );
    const [approvals, activity, background] = latest
      ? await Promise.all([
          Promise.all(rows.map((row) => this.approvals(row))),
          busy.length ? this.activity(busy[0].id) : '',
          busy.length ? [] : Promise.all(rows.map((row) => this.background(row))),
        ])
      : [[], '', []];
    const nameOf = (id: string): string => group.members.find((member) => member.conversationId === id)?.name ?? '';
    return {
      ...this.summary(root, this.groupState(group, rows), Math.max(...rows.map((row) => row.modified_at ?? 0))),
      agent: group.members.map((member) => member.name).join(' · '),
      messages: [
        ...earlier.rows
          .map(phoneMessage)
          .filter((message) => message !== null)
          .map(withFiles),
        ...shown
          .filter((item) => item.kind === 'user' || !growing.has(item.message.id))
          .map(({ kind, member, phase, message }) => ({
            ...withFiles(message),
            ...(kind === 'reply'
              ? {
                  from: [member.name, phase && this.deps.t(`update.workbarn.groupPhase_${phase}`)]
                    .filter(Boolean)
                    .join(' · '),
                }
              : {}),
          })),
      ],
      older: earlier.older,
      approvals: approvals.flatMap((list, index) =>
        list.map((approval) => ({ ...approval, title: `${nameOf(rows[index].id)}: ${approval.title}` }))
      ),
      ask: latest && !busy.length ? openQuestions([...earlier.rows, ...shown.map((item) => item.row)]) : [],
      activity: activity && `${nameOf(busy[0].id)}: ${activity}`,
      background: background.reduce((sum, count) => sum + count, 0),
      // A member at work takes it in when it can.
      canSend: true,
    };
  }

  /** The agent a member is, as a choice in this chat. */
  private async memberAgent(member: GroupMember): Promise<PhoneAgent | undefined> {
    return this.chooser.find(member.agent).catch((): undefined => undefined);
  }

  private async groupSetup(group: Group): Promise<ConversationSetup> {
    const { items } = await this.groups.page(group);
    const member = this.groups.talkingTo(group, items);
    const [row, lead, agents] = await Promise.all([
      this.conversation(member.conversationId),
      this.leadOf(group),
      Promise.all(
        group.members.map(async (one): Promise<AgentChoice> => {
          const agent = await this.memberAgent(one);
          return { ...(agent ? offered(agent) : { backend: '', models: [] }), id: one.slotId, name: one.name };
        })
      ),
    ]);
    const agent = await this.memberAgent(member);
    const now = { ...createdWith(row), ...this.stored(row.id) };
    const shown = agent ? shownSettings(agent, now.model, now.effort) : now;
    const model = agent?.models.find((one) => one.id === shown.model)?.name;
    return {
      agent: member.slotId,
      model: shown.model ?? '',
      effort: shown.effort ?? '',
      search: object(lead.extra).workbarn_strong_search === true,
      by: [member.name, model].filter(Boolean).join(' · '),
      reason: '',
      agents,
    };
  }

  /** The switches of a group chat are kept on its lead's conversation. */
  private leadOf({ members }: Group): Promise<Row> {
    return this.conversation((members.find((member) => member.lead) ?? members[0]).conversationId);
  }

  private async sendToGroup(group: Group, content: string, choice: PhoneChoice, images: PhoneImage[]): Promise<void> {
    const member = await this.groups.addressed(group, content, isAuto(choice) ? undefined : choice.agent);
    const settings = choice.model || choice.effort ? await this.memberAgent(member) : undefined;
    if (choice.search !== undefined) {
      const lead = await this.leadOf(group);
      if (choice.search !== (object(lead.extra).workbarn_strong_search === true))
        await this.note(lead.id, { workbarn_strong_search: choice.search });
    }
    await this.groups.wake(group);
    if (settings) await this.groups.set(group, member, agentSettings(settings, choice));
    const files = await this.upload(member.conversationId, images);
    const earlier = (): Promise<string> => this.transcript(group.parts, JOINED_CONVERSATION_INTRO);
    await this.groups.send(group, member, content, earlier, files);
  }

  private async conversation(id: string): Promise<Row> {
    return (await this.backend('GET', `/api/conversations/${encodeURIComponent(id)}`)) as Row;
  }

  private summary(root: Row, state: PhoneConversationState, updatedAt: number): PhoneConversation {
    const extra = object(root.extra);
    const workspace = text(extra.workspace);
    let project = '';
    if (extra.workbarn_inbox) project = this.deps.t('desk.source.inbox');
    else if (extra.workbarn_improvement) project = this.deps.t('desk.source.improvement');
    else if (workspace) project = this.deps.projectName(workspace);
    return { id: root.id, title: text(root.name).trim(), project, state, updatedAt };
  }

  private state(row: Row): PhoneConversationState {
    if (row.runtime?.pending_confirmations) return 'approval';
    if (row.runtime?.is_processing) return 'running';
    return this.deps.task(row.id)?.state === 'waiting_user' ? 'waiting' : 'idle';
  }

  private async approvals(row: Row): Promise<PhoneApproval[]> {
    if (!row.runtime?.pending_confirmations) return [];
    const list = await this.backend('GET', `/api/conversations/${encodeURIComponent(row.id)}/confirmations`);
    return (Array.isArray(list) ? list : []).map(object).flatMap((item): PhoneApproval[] => {
      const id = text(item.call_id);
      if (!id) return [];
      const title = text(item.title) || text(item.description);
      const detail = [text(item.description), text(item.command_type)].filter((line) => line && line !== title);
      const options = (Array.isArray(item.options) ? item.options : []).map(object).map((option) => {
        const label = text(option.label);
        return { value: String(option.value), label: label && this.deps.t(label, object(option.params)) };
      });
      const questions = parseQuestions(item.questions);
      return [{ id, title, detail: detail.join('\n'), options, ...(questions.length ? { questions } : {}) }];
    });
  }

  /** What still runs although the reply is there; without an agent process nothing of it can. */
  private async background(current: Row, parallel = 0): Promise<number> {
    if (!current.runtime?.has_task) return parallel;
    // The chat's own list, which `read` takes, has no tool steps in it.
    const page = await this.backend(
      'GET',
      `/api/conversations/${encodeURIComponent(current.id)}/messages?limit=${STEPS_PAGE}&content_mode=compact`
    ).catch((): null => null);
    return parallel + runningSteps((page as MessagePage | null)?.items ?? []);
  }

  private async activity(id: string): Promise<string> {
    const latest = await this.backend(
      'GET',
      `/api/conversations/${encodeURIComponent(id)}/messages/latest?type=tool_call`
    ).catch((): null => null);
    return text(object(object(latest).content).name).slice(0, 200);
  }

  private async backend(method: 'GET' | 'POST' | 'PATCH' | 'PUT', endpoint: string, body?: unknown): Promise<unknown> {
    const response = await fetch(`http://127.0.0.1:${this.deps.backendPort()}${endpoint}`, {
      method,
      ...(body === undefined
        ? {}
        : body instanceof FormData
          ? { body }
          : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_MS),
    }).catch((): never => {
      throw new PhoneError('unavailable');
    });
    if (response.status === 404) throw new PhoneError('notFound');
    if (response.status === 409) throw new PhoneError('busy');
    if (!response.ok) throw new PhoneError('unavailable');
    const value = object(await response.json().catch((): null => null));
    return 'data' in value ? value.data : null;
  }
}

/** The agent's structured questions use the same shape as an ask block, so they are read (and limited) the same way. */
function parseQuestions(value: unknown): AskBlockQuestion[] {
  if (!Array.isArray(value) || !value.length) return [];
  return parseAskBlock(`<!--ask ${JSON.stringify({ questions: value })} -->`)?.questions ?? [];
}
