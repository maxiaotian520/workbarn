/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { DatabaseSync } from 'node:sqlite';
import type { AgentSettings } from './agents';

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (value && typeof value === 'object' ? (value as Json) : {});
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const settings = (model: string, effort: string): AgentSettings => ({
  ...(model ? { model } : {}),
  ...(effort ? { effort } : {}),
});

/** What a running agent is set to, from the answer of `runtime/ensure`. */
export function liveSettings(runtime: unknown): AgentSettings {
  const options = object(runtime).config_options;
  const value = (category: string): string =>
    text((Array.isArray(options) ? options : []).map(object).find((row) => row.category === category)?.current_value);
  return settings(value('model'), value('thought_level'));
}

/**
 * What an agent that is not running will start with: WorkbarnCore keeps that with the session, and has no request that
 * tells it without starting the agent. The conversation itself only knows what it was created with.
 */
export function storedSettings(database: string, conversationId: string): AgentSettings {
  try {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      const row = db.prepare('SELECT session_config FROM acp_session WHERE conversation_id = ?').get(conversationId);
      const runtime = object(object(JSON.parse(text(row?.session_config) || '{}')).runtime);
      return settings(text(runtime.current_model_id), text(object(runtime.config_selections).effort));
    } finally {
      db.close();
    }
  } catch (error) {
    console.warn('[PhoneRemote] The session settings could not be read:', error);
    return {};
  }
}
