/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import path from 'node:path';
import { WORKBARN_FILES_MARKER } from '@/common/config/constants';
import { parseAskBlock, stripTaskMarker, stripWorkbarnContext, type AskBlockQuestion } from '@/common/platformTypes';
import type { PhoneErrorCode, PhoneMessage } from '@/common/types/phoneRemote';

/** WorkbarnCore's rows as the phone entrance reads them. */

export class PhoneError extends Error {
  constructor(readonly code: PhoneErrorCode) {
    super(code);
  }
}

export type Json = Record<string, unknown>;
export type Row = {
  id: string;
  name?: string;
  status?: string;
  modified_at?: number;
  created_at?: number;
  assistant?: { id?: string; name?: string; backend?: string } | null;
  source?: string | null;
  extra?: Json | null;
  runtime?: {
    /** The agent is running, also when it has nothing to do. */
    has_task?: boolean;
    is_processing?: boolean;
    pending_confirmations?: number;
    turn_id?: string | null;
    supports_midturn_delivery?: boolean;
  } | null;
};
export type MessageRow = {
  id: string;
  type?: string;
  position?: string;
  hidden?: boolean;
  created_at?: number;
  content?: unknown;
};
export type MessagePage = { items?: MessageRow[]; oldest_cursor?: string | null; has_more_before?: boolean };

export const object = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
export const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export const rootOf = (row: Row): string => text(object(row.extra).workbarn_thread) || row.id;

/** Root first: switching agents continues a conversation in a new part (see renderer `agentThread`). */
export function partIds(root: Row): string[] {
  const later = object(root.extra).workbarn_thread_parts;
  return [root.id, ...(Array.isArray(later) ? later.filter((id): id is string => typeof id === 'string') : [])];
}

const SETTLED: ReadonlySet<string> = new Set(['completed', 'error', 'canceled']);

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

/** The user's words without the list of attached files WorkbarnCore puts at their end; the files by name. */
export function withFiles(message: PhoneMessage): PhoneMessage {
  const [said, list, ...more] = message.role === 'user' ? message.text.split(`\n\n${WORKBARN_FILES_MARKER}\n`) : [];
  const files = (list ?? '').split('\n').filter((line) => line.trim());
  // Words that only mention the marker stay as they are.
  if (said === undefined || more.length || !files.length || !files.every((file) => path.isAbsolute(file)))
    return message;
  return { ...message, text: said.trimEnd(), files: files.map((file) => path.basename(file.trim())) };
}

/**
 * Steps that go on after the reply: sub-agents and background commands. What a sub-agent does itself is part of it, and
 * its rows can stay "running" after a stop, which settles only what the agent itself had started.
 */
export const runningSteps = (rows: MessageRow[]): number =>
  rows
    .filter((row) => row.type === 'tool_call')
    .map((row) => object(row.content))
    .filter((step) => !SETTLED.has(text(step.status)) && !text(step.parent_call_id)).length;

/** The questions the latest reply ends with; gone once anything was said after it. */
export function openQuestions(rows: MessageRow[]): AskBlockQuestion[] {
  const last = rows.findLast((row) => row.type === 'text' && !row.hidden && text(object(row.content).content).trim());
  if (!last || last.position === 'right') return [];
  return parseAskBlock(text(object(last.content).content))?.questions ?? [];
}
