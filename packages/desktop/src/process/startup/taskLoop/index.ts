/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { isLoginReply, isQuotaReply, parseTaskMarker, stripTaskMarker } from '@/common/platformTypes';
import {
  decideTurnEnd,
  isFollowed,
  isOwnEcho,
  readTurn,
  RESUME_MESSAGE,
  selectOpenTasks,
  userRequest,
  type Notice,
  type TaskEntry,
  type TaskLedger,
} from './rules';

export * from './rules';

type BackendEvent = { name?: string; event?: string; data?: unknown; payload?: unknown };
type ConversationInfo = {
  name?: string;
  source?: string | null;
  extra?: Record<string, unknown> | null;
  runtime?: { is_processing?: boolean; state?: string } | null;
};
type ListedConversation = { id: string; created_at?: number; extra?: Record<string, unknown> | null };
export type TaskNotify = (kind: Notice, conversationId: string, name: string, snippet: string) => void;
/** What a reply that just ended said: the conversation's name and the answer without its status line. */
export type TaskTurnInfo = { conversationId: string; name: string; reply: string };
/** Called after every change of the ledger; `turn` is given when the change is a reply that just ended. */
export type TaskChangeListener = (turn?: TaskTurnInfo) => void;

/** Tries to deliver one follow-up message: attempts, and the wait before checking the agent really started. */
const MAX_ATTEMPTS = 4;
const RETRY_MS = 30_000;
const VERIFY_MS = 60_000;
const LIST_PAGE = 100;

/** Conversations of the Messages page: their thread root keeps no list of later parts (see `InboxAssistant`). */
const isInboxChat = (conversation?: ConversationInfo | null): boolean => Boolean(conversation?.extra?.workbarn_inbox);

/**
 * Follows every Workbarn conversation until its task is closed (see `rules.ts`). Listens to the backend's
 * WebSocket for user messages and finished replies, keeps a ledger in `data/platform/tasks.json`, sends
 * "continue" / summary / resume messages, and reports finished, waiting and closed tasks.
 */
export class TaskLoopService {
  private ledger: TaskLedger = {};
  private socket: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly changeListeners = new Set<TaskChangeListener>();
  private stopped = false;

  constructor(
    private readonly ledgerFile: string,
    private readonly backendPort: number,
    private readonly notify: TaskNotify = () => {},
    private readonly followUpDelayMs = 4000
  ) {}

  /** Loads the previous run's ledger, starts listening, then resumes the tasks that were still open. */
  async start(): Promise<void> {
    const now = Date.now();
    const { resume, later, keep } = selectOpenTasks(this.read(), now);
    this.ledger = keep;
    this.write();
    this.connect();
    void this.settleSuperseded(true).catch((error) => console.warn('[TaskLoop] settling old parts failed:', error));
    for (const entry of later) this.schedule(entry.conversationId, entry.resumeAt ?? now, RESUME_MESSAGE);
    for (const entry of resume) await this.deliver(entry.conversationId, RESUME_MESSAGE);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.socket?.close();
  }

  /** The task state shown beside a conversation's send box. */
  status(conversationId: string): TaskEntry | null {
    return this.ledger[conversationId] ?? null;
  }

  /** Every task in the ledger (copies), for views that list them all. */
  list(): TaskEntry[] {
    return Object.values(this.ledger).map((entry) => ({ ...entry }));
  }

  /** Subscribes to ledger changes (see `TaskChangeListener`); returns the unsubscribe function. */
  onChange(listener: TaskChangeListener): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private emitChange(turn?: TaskTurnInfo): void {
    for (const listener of this.changeListeners) {
      try {
        listener(turn);
      } catch (error) {
        console.warn('[TaskLoop] change listener failed:', error);
      }
    }
  }

  /** The user pressed stop: no automatic follow-up until the user writes again. */
  stopFollowing(conversationId: string): TaskEntry | null {
    const entry = this.ledger[conversationId];
    this.clearTimer(conversationId);
    if (!entry) return null;
    this.ledger[conversationId] = { ...entry, state: 'stopped', sentAt: undefined, updatedAt: Date.now() };
    this.write();
    return this.ledger[conversationId];
  }

  /** Applies one backend event. Public for tests. */
  async handleEvent(raw: BackendEvent): Promise<void> {
    const name = raw.name ?? raw.event;
    const data = (raw.data ?? raw.payload) as { conversation_id?: unknown } | undefined;
    const conversationId = typeof data?.conversation_id === 'string' ? data.conversation_id : '';
    if (!conversationId) return;
    const now = Date.now();
    const entry = this.ledger[conversationId];
    if (name === 'message.userCreated') {
      this.clearTimer(conversationId);
      this.ledger[conversationId] = isOwnEcho(entry, now)
        ? { ...entry!, turnOpen: true, sentAt: undefined, updatedAt: now }
        : userRequest(entry, conversationId, now);
      this.write();
      await this.settleSuperseded(isInboxChat(await this.getConversation(conversationId)));
      return;
    }
    if (name === 'turn.completed' && entry) await this.finishTurn(conversationId);
  }

  private async finishTurn(conversationId: string): Promise<void> {
    const conversation = await this.getConversation(conversationId);
    if (!conversation) {
      if (conversation === null) delete this.ledger[conversationId];
      this.write();
      return;
    }
    const entry = this.ledger[conversationId];
    if (!entry) return;
    if (!isFollowed(conversation)) {
      this.ledger[conversationId] = { ...entry, turnOpen: false, state: 'done', updatedAt: Date.now() };
      this.write();
      return;
    }
    if (await this.isSuperseded(conversationId, conversation)) return this.leave(conversationId);
    const messages = await this.getMessages(conversationId);
    if (!messages) return;
    const { reply, progress, notice } = readTurn(messages);
    const text = stripTaskMarker(reply);
    const decision = decideTurnEnd(entry, {
      marker: parseTaskMarker(reply),
      progress,
      now: Date.now(),
      quota: isQuotaReply(text) || isQuotaReply(notice),
      login: isLoginReply(text) || isLoginReply(notice),
    });
    this.ledger[conversationId] = decision.entry;
    this.write();
    // Also here: a new part is listed in its thread only shortly after its first message.
    await this.settleSuperseded(isInboxChat(conversation));
    this.emitChange({ conversationId, name: conversation.name ?? '', reply: stripTaskMarker(reply) });
    if (decision.notify)
      this.notify(decision.notify, conversationId, conversation.name ?? '', (text || notice).slice(0, 160));
    if (decision.send) {
      const at =
        decision.entry.state === 'waiting_later'
          ? (decision.entry.resumeAt ?? Date.now())
          : Date.now() + this.followUpDelayMs;
      this.schedule(conversationId, at, decision.send);
    }
  }

  /**
   * Whether another agent took the conversation over (see renderer `agentThread`): a root that lists later parts,
   * or a part that is no longer the newest one. The task now lives in the newest part; this one is left alone.
   */
  private async isSuperseded(
    conversationId: string,
    conversation: ConversationInfo,
    listed: () => Promise<ListedConversation[]> = () => this.listConversations()
  ): Promise<boolean> {
    const extra = conversation.extra ?? {};
    if (isInboxChat(conversation)) {
      const rows = await listed();
      const thread = extra.workbarn_thread || conversationId;
      const own = rows.find((row) => row.id === conversationId);
      if (!own) return false;
      return rows.some((row) => row.extra?.workbarn_thread === thread && (row.created_at ?? 0) > (own.created_at ?? 0));
    }
    const later = extra.workbarn_thread_parts;
    if (Array.isArray(later) && later.length > 0) return true;
    const rootId = extra.workbarn_thread;
    if (typeof rootId !== 'string' || !rootId) return false;
    const root = await this.getConversation(rootId);
    const parts = root?.extra?.workbarn_thread_parts;
    return Array.isArray(parts) && parts.length > 0 && parts[parts.length - 1] !== conversationId;
  }

  /**
   * A part that waits for the user is answered once the user goes on in a newer part of the same thread (another agent,
   * or a message edited and sent again): it stops waiting, so it is not listed next to the part that took over.
   * `withInbox`: also check the Messages page's conversations, which takes reading the whole conversation list.
   */
  private async settleSuperseded(withInbox: boolean): Promise<void> {
    let list: Promise<ListedConversation[]> | undefined;
    const listed = (): Promise<ListedConversation[]> => (list ??= this.listConversations());
    const waiting = Object.values(this.ledger).filter((entry) => entry.state === 'waiting_user');
    await Promise.all(
      waiting.map(async (entry) => {
        const conversation = await this.getConversation(entry.conversationId);
        if (!conversation || (isInboxChat(conversation) && !withInbox)) return;
        if (!(await this.isSuperseded(entry.conversationId, conversation, listed))) return;
        // The user may have written into this part while it was looked up.
        if (this.ledger[entry.conversationId] === entry) this.leave(entry.conversationId);
      })
    );
  }

  /** Stops following a conversation that another agent continues; nothing is reported. */
  private leave(conversationId: string): void {
    this.clearTimer(conversationId);
    const entry = this.ledger[conversationId];
    if (entry)
      this.ledger[conversationId] = {
        ...entry,
        turnOpen: false,
        state: 'stopped',
        sentAt: undefined,
        updatedAt: Date.now(),
      };
    this.write();
  }

  private schedule(conversationId: string, at: number, message: string, attempt = 1): void {
    this.clearTimer(conversationId);
    const timer = setTimeout(
      () => {
        this.timers.delete(conversationId);
        void this.deliver(conversationId, message, attempt);
      },
      Math.max(0, at - Date.now())
    );
    timer.unref?.();
    this.timers.set(conversationId, timer);
  }

  private clearTimer(conversationId: string): void {
    const timer = this.timers.get(conversationId);
    if (timer) clearTimeout(timer);
    this.timers.delete(conversationId);
  }

  /** Sends a follow-up message once the agent can take it; retries until the agent has really started. */
  private async deliver(conversationId: string, message: string, attempt = 1): Promise<void> {
    if (this.stopped) return;
    const entry = this.ledger[conversationId];
    const open = entry && ['running', 'waiting_restart', 'waiting_later'].includes(entry.state);
    if (!open) return;
    const retry = (): void => {
      if (attempt < MAX_ATTEMPTS) this.schedule(conversationId, Date.now() + RETRY_MS * attempt, message, attempt + 1);
      else console.warn('[TaskLoop] Gave up delivering a follow-up to', conversationId);
    };
    const conversation = await this.getConversation(conversationId);
    if (conversation === undefined) return retry();
    if (conversation === null || !isFollowed(conversation)) {
      delete this.ledger[conversationId];
      this.write();
      return;
    }
    // A reply is already being written (the user wrote, or the agent reports on its own): its end decides next.
    if (conversation.runtime?.is_processing) return;
    if (await this.isSuperseded(conversationId, conversation)) return this.leave(conversationId);
    await this.post(`/api/conversations/${encodeURIComponent(conversationId)}/runtime/ensure`, {}).catch(() => false);
    const sentAt = Date.now();
    this.ledger[conversationId] = { ...entry, sentAt, state: 'running', updatedAt: sentAt };
    this.write();
    const ok = await this.post(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
      content: message,
    }).catch(() => false);
    if (!ok) return retry();
    console.log('[TaskLoop] Follow-up sent to', conversationId, `(attempt ${attempt})`);
    // The agent must actually start (its echo clears `sentAt`); otherwise try again.
    const verify = setTimeout(() => {
      const current = this.ledger[conversationId];
      if (current?.sentAt === sentAt && !current.turnOpen) retry();
    }, VERIFY_MS);
    verify.unref?.();
  }

  private connect(): void {
    if (this.stopped) return;
    const socket = new WebSocket(`ws://127.0.0.1:${this.backendPort}/ws`);
    this.socket = socket;
    socket.on('message', (data) => {
      let event: BackendEvent;
      try {
        event = JSON.parse(String(data)) as BackendEvent;
      } catch {
        return;
      }
      void this.handleEvent(event).catch((error) => console.error('[TaskLoop] event failed:', error));
    });
    socket.on('error', () => socket.close());
    socket.on('close', () => {
      if (this.stopped) return;
      this.reconnectTimer = setTimeout(() => this.connect(), 3000);
    });
  }

  /** `null` = conversation gone, `undefined` = backend unreachable. */
  private async getConversation(conversationId: string): Promise<ConversationInfo | null | undefined> {
    const response = await fetch(this.url(`/api/conversations/${encodeURIComponent(conversationId)}`)).catch(
      (): undefined => undefined
    );
    if (!response) return undefined;
    if (response.status === 404) return null;
    if (!response.ok) return undefined;
    const body = (await response.json()) as { data?: ConversationInfo } & ConversationInfo;
    return body.data ?? body;
  }

  /** Every conversation, or none when the list could not be read to its end. */
  private async listConversations(): Promise<ListedConversation[]> {
    const rows = new Map<string, ListedConversation>();
    let cursor = '';
    for (;;) {
      const response = await fetch(this.url(`/api/conversations?limit=${LIST_PAGE}${cursor}`)).catch(
        (): undefined => undefined
      );
      if (!response?.ok) return [];
      const { data } = (await response.json()) as { data?: { items?: ListedConversation[]; has_more?: boolean } };
      if (!Array.isArray(data?.items)) return [];
      const before = rows.size;
      for (const row of data.items) rows.set(row.id, row);
      if (!data.has_more) return [...rows.values()];
      if (rows.size === before) return [];
      cursor = '&cursor=' + encodeURIComponent(data.items.at(-1)!.id);
    }
  }

  private async getMessages(conversationId: string): Promise<Array<Record<string, unknown>> | null> {
    const response = await fetch(
      this.url(`/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=80`)
    ).catch((): undefined => undefined);
    if (!response?.ok) return null;
    const body = (await response.json()) as { data?: { items?: unknown } };
    return Array.isArray(body.data?.items) ? (body.data.items as Array<Record<string, unknown>>) : null;
  }

  private async post(pathname: string, payload: unknown): Promise<boolean> {
    const response = await fetch(this.url(pathname), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return response.ok;
  }

  private url(pathname: string): string {
    return `http://127.0.0.1:${this.backendPort}${pathname}`;
  }

  private read(): TaskLedger {
    for (const file of [this.ledgerFile, path.join(path.dirname(this.ledgerFile), 'running-turns.json')]) {
      try {
        const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Partial<TaskEntry>>;
        if (file === this.ledgerFile) return value as TaskLedger;
        // The old ledger only knew replies cut off mid-way: carry them over as open tasks once.
        return Object.fromEntries(
          Object.values(value)
            .filter((turn) => typeof turn.conversationId === 'string')
            .map((turn) => [
              turn.conversationId!,
              {
                conversationId: turn.conversationId!,
                state: 'running' as const,
                startedAt: Number(turn.startedAt) || Date.now(),
                updatedAt: Number(turn.startedAt) || Date.now(),
                turnOpen: true,
                autoContinues: 0,
                progress: 0,
              },
            ])
        );
      } catch {
        /* Try the next file. */
      }
    }
    return {};
  }

  private write(): void {
    try {
      fs.mkdirSync(path.dirname(this.ledgerFile), { recursive: true });
      const temporary = this.ledgerFile + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify(this.ledger, null, 2));
      fs.renameSync(temporary, this.ledgerFile);
    } catch (error) {
      console.error('[TaskLoop] Failed to write ledger:', error);
    }
    // Every change of the ledger goes through here.
    this.emitChange();
  }
}

let service: TaskLoopService | null = null;
const changeListeners = new Set<TaskChangeListener>();

/**
 * Subscribes to ledger changes of the task follow-up, also when it starts later (it starts once the backend is
 * ready); returns the unsubscribe function.
 */
export function onTaskLoopChange(listener: TaskChangeListener): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

/** Starts once per process when the backend is ready. Workbarn desktop only. */
export function startTaskLoop(backendPort: number, notify?: TaskNotify): void {
  const root = process.env.WORKBARN_PROJECT_ROOT;
  if (service || !root || process.env.WORKBARN_E2E_TEST === '1') return;
  service = new TaskLoopService(path.join(root, 'data', 'platform', 'tasks.json'), backendPort, notify);
  service.onChange((turn) => {
    for (const listener of changeListeners) listener(turn);
  });
  void service.start().catch((error) => console.error('[TaskLoop] start failed:', error));
}

export function stopTaskLoop(): void {
  service?.stop();
  service = null;
}

/** The running service, for the desktop bridge's task actions. */
export const taskLoop = (): TaskLoopService | null => service;
