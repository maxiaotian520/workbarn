import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { cleanWorkbarnMessages } from '@/common/platformTypes';
import type { MemoryStore } from '../MemoryStore';
import { atomicWrite, object, readJson, redact, safePath } from '../io';
import { textContent } from '../context';
import { cliEnvironment, runCommand } from '../../processTools';
import { codingDirectory } from './rules';
import { currentLessons, mergeLessons, writeLessons } from './skill';
import { reviewPrompt, reviewSchema, validateReview, type EpisodeMessage } from './review';

/** How often the worker looks for finished coding work (the worker loop itself ticks every 3 s). */
export const CHECK_INTERVAL_MS = 60_000;
/** A stretch of work is reviewed once the conversation has been quiet this long. */
export const IDLE_MS = 10 * 60_000;
/** Conversations older than this are never picked up (the feature only learns from new work). */
const LOOKBACK_MS = 7 * 24 * 3600_000;
const MAX_REVIEWS_PER_HOUR = 4;
const MAX_ATTEMPTS = 3;
/** Already-reviewed messages shown before the new ones, so the reviewer understands what the user reacted to. */
const CONTEXT_MESSAGES = 6;

export type ReviewJudge = (prompt: string) => Promise<unknown>;
type ConversationState = { reviewedUntil: number; attempts?: number; lastError?: string };
type LearnerState = { lastCheck: number; runs: number[]; conversations: Record<string, ConversationState> };
type SqliteDatabase = {
  prepare: (sql: string) => { all: (...values: (string | number)[]) => Record<string, unknown>[] };
  close: () => void;
};

function claudeProgram(): string {
  if (process.env.CLAUDE_CLI_PATH) return process.env.CLAUDE_CLI_PATH;
  const installed = path.join(os.homedir(), '.local', 'bin', 'claude.exe');
  return fs.existsSync(installed) ? installed : 'claude';
}

/**
 * The default reviewer: one headless Claude Code call with no tools, no MCP, no hooks and no saved session, whose
 * answer is constrained to `reviewSchema`.
 */
export function claudeJudge(workRoot: string, model = process.env.WORKBARN_CODING_MODEL || 'sonnet'): ReviewJudge {
  return async (prompt) => {
    const folder = safePath(workRoot, 'runs', randomUUID());
    fs.mkdirSync(folder, { recursive: true });
    try {
      const env = {
        ...cliEnvironment(safePath(workRoot, 'cache')),
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      };
      const raw = await runCommand(
        claudeProgram(),
        [
          '-p',
          '--output-format',
          'json',
          '--tools',
          '',
          '--strict-mcp-config',
          '--mcp-config',
          '{"mcpServers":{}}',
          '--settings',
          '{"disableAllHooks":true}',
          '--no-session-persistence',
          '--json-schema',
          JSON.stringify(reviewSchema),
          '--model',
          model,
        ],
        folder,
        { env, input: prompt, timeout: 300_000 }
      );
      const response = JSON.parse(raw) as { is_error?: boolean; result?: string; structured_output?: unknown };
      if (response.is_error) throw new Error(response.result || 'The coding review failed.');
      return response.structured_output ?? JSON.parse(response.result || '{}');
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  };
}

/**
 * Rule 2 of Code mode: a background reviewer watches coding conversations in Code projects. When a conversation has
 * gone quiet, it reviews the new stretch of work, keeps only approaches that were proven right, and merges them into
 * the `coding` skill. Runs inside the archive worker, so it keeps working after the window is closed.
 */
export class CodingLearner {
  private readonly directory: string;
  private busy = false;
  constructor(
    private readonly store: MemoryStore,
    private readonly coreDatabase: string,
    private readonly judge: ReviewJudge = claudeJudge(codingDirectory(store.base))
  ) {
    this.directory = codingDirectory(store.base);
  }
  private stateFile(): string {
    return safePath(this.directory, 'learner.json');
  }
  private state(): LearnerState {
    return readJson<LearnerState>(this.stateFile(), { lastCheck: 0, runs: [], conversations: {} });
  }
  /** Review at most one finished stretch of coding work. Returns the number of lessons written. */
  async runOnce(now = Date.now()): Promise<number> {
    if (this.busy) return 0;
    const state = this.state();
    if (now - state.lastCheck < CHECK_INTERVAL_MS) return 0;
    state.lastCheck = now;
    state.runs = state.runs.filter((at) => now - at < 3600_000);
    atomicWrite(this.stateFile(), state);
    if (state.runs.length >= MAX_REVIEWS_PER_HOUR) return 0;
    if (!this.store.projects().some((project) => project.code) || !fs.existsSync(this.coreDatabase)) return 0;
    this.busy = true;
    try {
      return await this.reviewNext(state, now);
    } finally {
      this.busy = false;
    }
  }
  private async reviewNext(state: LearnerState, now: number): Promise<number> {
    const sqlite = (await import('node:sqlite')) as unknown as {
      DatabaseSync: new (file: string, options: { readOnly: boolean; timeout: number }) => SqliteDatabase;
    };
    const connection = new sqlite.DatabaseSync(this.coreDatabase, { readOnly: true, timeout: 2000 });
    let target: { id: string; last: number; rows: Record<string, unknown>[] } | undefined;
    try {
      const candidates = connection
        .prepare(
          'SELECT c.id AS id, c.extra AS extra, c.status AS status, MAX(m.created_at) AS last FROM conversations c JOIN messages m ON m.conversation_id=c.id GROUP BY c.id HAVING last>? ORDER BY last ASC'
        )
        .all(now - LOOKBACK_MS);
      for (const row of candidates) {
        const id = String(row.id);
        const last = Number(row.last || 0);
        if (row.status === 'running' || now - last < IDLE_MS) continue;
        if (last <= (state.conversations[id]?.reviewedUntil ?? 0)) continue;
        const workspace = object(JSON.parse(String(row.extra || '{}'))).workspace;
        if (typeof workspace !== 'string' || !workspace || !fs.existsSync(workspace)) continue;
        if (!(await this.store.register(workspace)).code) continue;
        target = {
          id,
          last,
          rows: connection
            .prepare(
              'SELECT type, position, hidden, content, created_at FROM messages WHERE conversation_id=? ORDER BY created_at ASC'
            )
            .all(id),
        };
        break;
      }
    } finally {
      connection.close();
    }
    if (!target) return 0;
    const previous = state.conversations[target.id] ?? { reviewedUntil: 0 };
    const messages = episode(target.rows, previous.reviewedUntil);
    const done = (extra: Partial<ConversationState> = {}): void => {
      const latest = this.state();
      latest.conversations[target.id] = { reviewedUntil: target.last, ...extra };
      atomicWrite(this.stateFile(), latest);
    };
    if (!messages.some((message) => !message.earlier && message.role === 'user')) {
      done();
      return 0;
    }
    state.runs.push(now);
    atomicWrite(this.stateFile(), { ...this.state(), runs: state.runs });
    try {
      const existing = currentLessons(this.store.base, this.coreDatabase);
      const drafts = validateReview(redact(await this.judge(reviewPrompt(messages, existing))), existing);
      if (drafts.length)
        writeLessons(
          this.store.base,
          this.coreDatabase,
          mergeLessons(existing, drafts, new Date(now).toISOString().slice(0, 10))
        );
      done();
      this.store.audit({ action: 'coding-lessons', conversation: target.id, lessons: drafts.length });
      return drafts.length;
    } catch (error) {
      const attempts = (previous.attempts ?? 0) + 1;
      const message = (error as Error)?.message || String(error);
      // After a few failures the stretch is skipped, so one broken conversation cannot block the queue forever.
      if (attempts >= MAX_ATTEMPTS) done({ lastError: message });
      else {
        const latest = this.state();
        latest.conversations[target.id] = { ...previous, attempts, lastError: message };
        atomicWrite(this.stateFile(), latest);
      }
      this.store.audit({ action: 'coding-lessons-error', conversation: target.id, error: message.slice(0, 300) });
      return 0;
    }
  }
}

/** Visible text messages of a conversation: the ones after `reviewedUntil`, plus a little earlier context. */
export function episode(rows: Record<string, unknown>[], reviewedUntil: number): EpisodeMessage[] {
  const messages: EpisodeMessage[] = [];
  for (const row of rows) {
    if (row.type !== 'text' || row.hidden === 1 || row.hidden === true) continue;
    let content: unknown;
    try {
      content = JSON.parse(String(row.content));
    } catch {
      content = row.content;
    }
    const text = textContent(cleanWorkbarnMessages(content)).trim();
    if (!text) continue;
    const at = Number(row.created_at || 0);
    messages.push({ role: row.position === 'right' ? 'user' : 'assistant', at, text, earlier: at <= reviewedUntil });
  }
  const firstNew = messages.findIndex((message) => !message.earlier);
  if (firstNew < 0) return [];
  return messages.slice(Math.max(0, firstNew - CONTEXT_MESSAGES));
}
