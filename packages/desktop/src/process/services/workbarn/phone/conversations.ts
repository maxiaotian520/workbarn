/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { parseAskBlock, stripTaskMarker, stripWorkbarnContext, type AskBlockQuestion } from '@/common/platformTypes';
import type {
  PhoneApproval,
  PhoneConversation,
  PhoneConversationState,
  PhoneConversationView,
  PhoneErrorCode,
  PhoneMessage,
} from '@/common/types/phoneRemote';
import { chooseAgent } from '@process/services/workbarn/improvement/handoffs';
import { isFollowed, type TaskEntry } from '@process/startup/taskLoop';

export class PhoneError extends Error {
  constructor(readonly code: PhoneErrorCode) {
    super(code);
  }
}

/** The answers of a request body: the chosen labels per question, or null to dismiss the questions. */
export function readAnswers(value: unknown): string[][] | null {
  const isLabel = (label: unknown): label is string => typeof label === 'string' && label.length <= 2000;
  const isRow = (row: unknown): row is string[] => Array.isArray(row) && row.every(isLabel);
  if (value === null) return null;
  if (Array.isArray(value) && value.every(isRow)) return value;
  throw new PhoneError('invalid');
}

export type PhoneConversationDeps = {
  backendPort: () => number;
  projectName: (workspace: string) => string;
  /** What the chat's own send box does before a message leaves: adds the project memory. */
  prepare: (endpoint: string, body: unknown) => Promise<unknown>;
  task: (conversationId: string) => Pick<TaskEntry, 'state'> | null;
  /** The user pressed stop: no automatic follow-up until the user writes again. */
  stopFollowing: (conversationId: string) => void;
  t: (key: string, options?: Record<string, unknown>) => string;
  /** A conversation was created here instead of by the interface. */
  onCreated?: (body: unknown, response: unknown) => void;
};

type Json = Record<string, unknown>;
type Row = {
  id: string;
  name?: string;
  status?: string;
  modified_at?: number;
  created_at?: number;
  assistant?: { name?: string } | null;
  source?: string | null;
  extra?: Json | null;
  runtime?: {
    is_processing?: boolean;
    pending_confirmations?: number;
    turn_id?: string | null;
    supports_midturn_delivery?: boolean;
  } | null;
};
type MessageRow = {
  id: string;
  type?: string;
  position?: string;
  hidden?: boolean;
  created_at?: number;
  content?: unknown;
};
type MessagePage = { items?: MessageRow[]; oldest_cursor?: string | null; has_more_before?: boolean };

const LIST_FETCH = 200;
const LIST_MAX = 40;
/** A program on this computer sorts the list into groups, so it is given more of it. */
const FOLDER_LIST_MAX = 100;
const PAGE = 30;
/** Parts looked through for one page: a conversation continued by many agents has short parts. */
const PAGE_PARTS = 6;
const REQUEST_MS = 20_000;

const object = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Chats about one mail or chat message live on the Messages page; team chats and workers have their own views. */
const isShown = (row: Row): boolean => {
  const inbox = text(object(row.extra).workbarn_inbox);
  return isFollowed(row) && (inbox === '' || inbox === 'all');
};
/** Conversations without a project: those of the Messages assistant, and chats that only have a folder of their own. */
export type ConversationGroup = 'inbox' | 'general' | '';
export type FolderConversation = PhoneConversation & { workspace: string; group: ConversationGroup };
const groupOf = (extra: Json): ConversationGroup =>
  extra.workbarn_inbox === 'all' ? 'inbox' : extra.is_temporary_workspace === true ? 'general' : '';
const rootOf = (row: Row): string => text(object(row.extra).workbarn_thread) || row.id;

/** Root first: switching agents continues a conversation in a new part (see renderer `agentThread`). */
function partIds(root: Row): string[] {
  const later = object(root.extra).workbarn_thread_parts;
  return [root.id, ...(Array.isArray(later) ? later.filter((id): id is string => typeof id === 'string') : [])];
}

/** One stored message as the phone shows it, or null for what the chat hides. */
export function phoneMessage(row: MessageRow): PhoneMessage | null {
  if (row.hidden) return null;
  const content = object(row.content);
  const raw = text(content.content);
  const base = { id: row.id, createdAt: row.created_at ?? 0 };
  if (row.type === 'tips')
    return content.type === 'error' && raw.trim() ? { ...base, role: 'notice', text: raw.trim() } : null;
  if (row.type !== 'text') return null;
  const shown = (row.position === 'right' ? stripWorkbarnContext(raw) : stripTaskMarker(raw)).trim();
  return shown ? { ...base, role: row.position === 'right' ? 'user' : 'assistant', text: shown } : null;
}

/** The questions the latest reply ends with; gone once anything was said after it. */
export function openQuestions(rows: MessageRow[]): AskBlockQuestion[] {
  const last = rows.findLast((row) => row.type === 'text' && !row.hidden && text(object(row.content).content).trim());
  if (!last || last.position === 'right') return [];
  return parseAskBlock(text(object(last.content).content))?.questions ?? [];
}

/** What a paired phone can do with conversations, on top of the local backend. Nothing else is reachable. */
export class PhoneConversations {
  constructor(private readonly deps: PhoneConversationDeps) {}

  async list(): Promise<PhoneConversation[]> {
    return (await this.listWithFolders(LIST_MAX)).map(({ workspace: _workspace, group: _group, ...view }) => view);
  }

  /** The list with each conversation's folder, for a program on this computer; the phone page is not told paths. */
  async listWithFolders(max = FOLDER_LIST_MAX): Promise<FolderConversation[]> {
    const data = object(await this.backend('GET', `/api/conversations?limit=${LIST_FETCH}`));
    const rows = (Array.isArray(data.items) ? (data.items as Row[]) : []).filter(isShown);
    const known = new Map(rows.map((row) => [row.id, row]));
    const newest = new Map<string, number>();
    for (const row of rows) {
      const at = row.modified_at || row.created_at || 0;
      newest.set(rootOf(row), Math.max(newest.get(rootOf(row)) ?? 0, at));
    }
    const roots = [...newest].toSorted((a, b) => b[1] - a[1]).slice(0, max);
    const views = await Promise.all(
      roots.map(async ([id, updatedAt]): Promise<FolderConversation | null> => {
        // An old conversation that a new agent continues: its root may lie beyond the rows that were read.
        const root = known.get(id) ?? (await this.conversation(id).catch((): null => null));
        if (!root || !isShown(root)) return null;
        const last = partIds(root).at(-1)!;
        const row = known.get(last) ?? root;
        // The list has no live state; only a row that is not finished is worth asking about.
        const live = row.status === 'finished' ? row : await this.conversation(last).catch(() => row);
        const extra = object(root.extra);
        return { ...this.summary(root, live, updatedAt), workspace: text(extra.workspace), group: groupOf(extra) };
      })
    );
    return views.filter((view) => view !== null);
  }

  async read(id: string, before = ''): Promise<PhoneConversationView> {
    const { root, current } = await this.open(id);
    const parts = partIds(root);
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
    const processing = current.runtime?.is_processing === true;
    const latest = !before;
    const [approvals, activity] = latest
      ? await Promise.all([this.approvals(current), processing ? this.activity(current.id) : ''])
      : [[], ''];
    return {
      ...this.summary(root, current, current.modified_at ?? root.modified_at ?? 0),
      agent: current.assistant?.name ?? '',
      messages: rows.map(phoneMessage).filter((message) => message !== null),
      older,
      approvals,
      ask: latest && !processing ? openQuestions(rows) : [],
      activity,
      canSend: !processing || current.runtime?.supports_midturn_delivery === true,
    };
  }

  async send(id: string, content: string): Promise<void> {
    const { current } = await this.open(id);
    if (current.runtime?.is_processing && !current.runtime.supports_midturn_delivery) throw new PhoneError('busy');
    // The agent may not have been started since Workbarn was; a slow or failed start is settled by the send itself.
    if (!current.runtime?.is_processing)
      await this.backend('POST', `/api/conversations/${current.id}/runtime/ensure`, {}).catch((): null => null);
    const endpoint = `/api/conversations/${current.id}/messages`;
    let body: unknown = { content };
    try {
      body = await this.deps.prepare(endpoint, body);
    } catch (error) {
      // As in the chat: a message is not held back because memory is unavailable.
      console.warn('[PhoneRemote] Sent without memory:', error);
    }
    await this.backend('POST', endpoint, body);
  }

  /**
   * Starts a conversation with the user's default permission mode, and sends the first message. Without a folder it is a
   * general chat, or with `group` one of the Messages assistant's.
   */
  async create(
    workspace: string,
    agent: 'claude' | 'codex',
    content: string,
    group: 'inbox' | '' = ''
  ): Promise<string> {
    if (workspace) {
      const folder = path.isAbsolute(workspace) ? await fs.stat(workspace).catch((): null => null) : null;
      if (group || !folder?.isDirectory()) throw new PhoneError('invalid');
    }
    const { assistant } = await chooseAgent(
      async (method, endpoint, body) => ({ data: await this.backend(method, endpoint, body) }),
      agent,
      true
    ).catch((): never => {
      throw new PhoneError('unavailable');
    });
    const body = {
      name: content.split('\n')[0].slice(0, 40),
      assistant: { id: assistant.id },
      extra: {
        ...(workspace ? { workspace: path.normalize(workspace) } : {}),
        ...(group ? { workbarn_inbox: 'all' } : {}),
        workbarn_engine: agent,
      },
    };
    const prepared = await this.deps.prepare('/api/conversations', body);
    const created = object(await this.backend('POST', '/api/conversations', prepared));
    const id = text(created.id);
    if (!id) throw new PhoneError('unavailable');
    this.deps.onCreated?.(prepared, { data: created });
    await this.send(id, content);
    return id;
  }

  async stop(id: string): Promise<void> {
    const { current } = await this.open(id);
    // First, so the follow-up does not start the agent again when this turn ends.
    this.deps.stopFollowing(current.id);
    const turnId = current.runtime?.turn_id;
    if (!current.runtime?.is_processing || !turnId) return;
    await this.backend('POST', `/api/conversations/${current.id}/cancel`, { turn_id: turnId });
  }

  /** Only an option of a request that is still open is passed on; the phone cannot make one up. */
  async approve(id: string, approvalId: string, value: string): Promise<void> {
    const { current } = await this.open(id);
    const request = (await this.approvals(current)).find((row) => row.id === approvalId);
    if (!request || request.questions) throw new PhoneError('gone');
    if (!request.options.some((option) => option.value === value)) throw new PhoneError('invalid');
    await this.backend(
      'POST',
      `/api/conversations/${current.id}/confirmations/${encodeURIComponent(approvalId)}/confirm`,
      {
        msg_id: '',
        data: { value },
        always_allow: value === 'proceed_always',
      }
    );
  }

  /** `answers` holds the chosen labels per question, in order; null dismisses the questions. */
  async answer(id: string, approvalId: string, answers: string[][] | null): Promise<void> {
    const { current } = await this.open(id);
    const questions = (await this.approvals(current)).find((row) => row.id === approvalId)?.questions;
    if (!questions) throw new PhoneError('gone');
    if (answers && (answers.length !== questions.length || answers.some((labels) => !labels.length)))
      throw new PhoneError('invalid');
    await this.backend(
      'POST',
      `/api/conversations/${current.id}/asks/${encodeURIComponent(approvalId)}/answer`,
      answers
        ? { answers: questions.map((row, index) => ({ question: row.question, labels: answers[index] })) }
        : { decline: true }
    );
  }

  /** The conversation the phone names (always a root it was shown) and the part that is live now. */
  private async open(id: string): Promise<{ root: Row; current: Row }> {
    const root = await this.conversation(id);
    if (!isShown(root) || rootOf(root) !== root.id) throw new PhoneError('notFound');
    const last = partIds(root).at(-1)!;
    return { root, current: last === root.id ? root : await this.conversation(last) };
  }

  private async conversation(id: string): Promise<Row> {
    return (await this.backend('GET', `/api/conversations/${encodeURIComponent(id)}`)) as Row;
  }

  private summary(root: Row, current: Row, updatedAt: number): PhoneConversation {
    const extra = object(root.extra);
    const workspace = text(extra.workspace);
    let project = '';
    if (extra.workbarn_inbox === 'all') project = this.deps.t('desk.source.inbox');
    else if (extra.workbarn_improvement) project = this.deps.t('desk.source.improvement');
    else if (workspace) project = this.deps.projectName(workspace);
    return { id: root.id, title: text(root.name).trim(), project, state: this.state(current), updatedAt };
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

  private async activity(id: string): Promise<string> {
    const latest = await this.backend(
      'GET',
      `/api/conversations/${encodeURIComponent(id)}/messages/latest?type=tool_call`
    ).catch((): null => null);
    return text(object(object(latest).content).name).slice(0, 200);
  }

  private async backend(method: 'GET' | 'POST', endpoint: string, body?: unknown): Promise<unknown> {
    const response = await fetch(`http://127.0.0.1:${this.deps.backendPort()}${endpoint}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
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
