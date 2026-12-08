import path from 'node:path';
import type { TurnSetting } from '@/common/platformTypes';
import { atomicWrite, readJson } from '../../memory/io';

/** Turns kept per conversation (the newest). */
export const MAX_TURN_SETTINGS = 200;
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const TEXT_LIMIT = 120;

const text = (value: unknown, limit = TEXT_LIMIT): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : undefined;

/** A turn setting from untrusted input, or null when it has no usable start time. */
export function cleanTurnSetting(input: unknown): TurnSetting | null {
  const row = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const at = Number(row.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  const autoRow = row.auto && typeof row.auto === 'object' ? (row.auto as Record<string, unknown>) : undefined;
  const autoBackend = text(autoRow?.backend);
  return {
    at: Math.round(at),
    backend: text(row.backend),
    model: text(row.model),
    modelLabel: text(row.modelLabel),
    effort: text(row.effort),
    effortLabel: text(row.effortLabel),
    source: row.source === 'stored' ? 'stored' : 'agent',
    ...(autoRow && autoBackend
      ? {
          auto: {
            backend: autoBackend,
            model: text(autoRow.model),
            effort: text(autoRow.effort),
            reason: text(autoRow.reason, 300) ?? '',
          },
        }
      : {}),
  };
}

/**
 * The model and effort each turn of a conversation started with (Workbarn's own record, one small JSON file per
 * conversation under `data/platform/turns`). Written by the renderer when a turn starts, read by the message list.
 */
export class TurnSettingsStore {
  constructor(private readonly directory: string) {}

  read(conversationId: string): TurnSetting[] {
    const file = this.file(conversationId);
    if (!file) return [];
    let rows: unknown;
    try {
      rows = readJson<unknown>(file, []);
    } catch {
      return [];
    }
    return (Array.isArray(rows) ? rows : []).map(cleanTurnSetting).filter((row): row is TurnSetting => row !== null);
  }

  /** Adds one turn (a turn with the same start replaces the earlier entry); returns the conversation's turns. */
  note(conversationId: string, entry: unknown): TurnSetting[] {
    const file = this.file(conversationId);
    const clean = cleanTurnSetting(entry);
    if (!file || !clean) return this.read(conversationId);
    const rows = [...this.read(conversationId).filter((row) => row.at !== clean.at), clean]
      .toSorted((a, b) => a.at - b.at)
      .slice(-MAX_TURN_SETTINGS);
    atomicWrite(file, rows);
    return rows;
  }

  private file(conversationId: string): string | null {
    return SAFE_ID.test(conversationId) ? path.join(this.directory, `${conversationId}.json`) : null;
  }
}
