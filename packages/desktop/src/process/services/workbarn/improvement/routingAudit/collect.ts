import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { claudeUsage, codexUsage, indexSessionFiles, type UsageEvent } from './sessions';

/** One user message and everything the agent did until the next one. */
export type AuditTurn = {
  conversation: string;
  title: string;
  agent: string;
  at: string;
  user: string;
  reply: string;
  /** The user's next message in the same conversation (the best sign of whether this answer worked). */
  next?: string;
  models: string[];
  efforts: string[];
  /** Fresh input (uncached + cache writes), cache reads and output tokens; undefined when no session file matched. */
  tokens?: { fresh: number; cacheRead: number; output: number; calls: number };
  seconds?: number;
  tools: number;
  /** Who sent the message: the user, Workbarn's task follow-up ("continue"), a scheduled task or another conversation. */
  origin: TurnOrigin;
  /** A complaint, retry or "still broken" in the user's next message. */
  complaint: boolean;
  /** The next message is Workbarn's automatic follow-up: this answer ended without finishing or saying so. */
  unfinished: boolean;
  /**
   * Who set the model and effort of this turn: `auto` = Workbarn's Auto agent chose them (the allocation rules apply),
   * `conversation` = the conversation's own setting, picked by the user or left at the default (Auto was off), or
   * `unknown` when no turn record matched.
   */
  chosenBy?: TurnChooser;
};
export type TurnChooser = 'auto' | 'conversation' | 'unknown';
/** A turn record this far from the message start still belongs to it. */
const TURN_RECORD_SLACK_MS = 120_000;

/** Start times of the turns of one conversation that Auto chose, and of all recorded turns (`data/platform/turns`). */
function readTurnRecords(directory: string | undefined, conversationId: string): Array<{ at: number; auto: boolean }> {
  if (!directory || !/^[A-Za-z0-9_-]{1,80}$/.test(conversationId)) return [];
  try {
    const rows = JSON.parse(fs.readFileSync(`${directory}/${conversationId}.json`, 'utf8')) as unknown;
    return (Array.isArray(rows) ? rows : [])
      .map((row) => row as { at?: unknown; auto?: unknown })
      .filter((row) => Number.isFinite(Number(row.at)))
      .map((row) => ({ at: Number(row.at), auto: Boolean(row.auto && typeof row.auto === 'object') }));
  } catch {
    return [];
  }
}

/** The chooser of the turn that started at `start`: the nearest turn record within the slack. */
export function chooserAt(records: Array<{ at: number; auto: boolean }>, start: number): TurnChooser {
  let best: { at: number; auto: boolean } | undefined;
  for (const row of records)
    if (
      Math.abs(row.at - start) <= TURN_RECORD_SLACK_MS &&
      (!best || Math.abs(row.at - start) < Math.abs(best.at - start))
    )
      best = row;
  return best ? (best.auto ? 'auto' : 'conversation') : 'unknown';
}
export type TurnOrigin = 'user' | 'followUp' | 'scheduled' | 'session' | 'team';

export type AuditGroup = { key: string; turns: number; fresh: number; cacheRead: number; output: number };
export type AuditStats = {
  conversations: number;
  turns: number;
  turnsWithTokens: number;
  complaints: number;
  /** Answers Workbarn had to follow up with "continue" (no finished status). */
  unfinished: number;
  fresh: number;
  cacheRead: number;
  output: number;
  /** Per "agent · model · effort". */
  groups: AuditGroup[];
};
export type AuditDay = { date: string; stats: AuditStats; turns: AuditTurn[] };

type ConversationRow = { id: string; name: string; extra: string };
type MessageRow = { conversation_id: string; type: string; position: string; created_at: number; content: string };

const COMPLAINT =
  /不对|不是这样|错了|有错|重新(做|来|改|弄)|再试|没用|还是不行|不行啊|没(解决|修好|做完|改好|生效)|怎么还|你没有?|返工|漏了|看不懂|太长了|redo|wrong|still (broken|not)|doesn'?t work|not working/i;

/** Messages Workbarn writes itself; they are never complaints. */
export function originOf(text: string): TurnOrigin {
  const head = text.trimStart().slice(0, 200);
  if (/^\[Workbarn (任务跟进|自动续跑)/.test(head)) return 'followUp';
  // Group chat turns Workbarn writes itself: "请审核并补充 X 的回答", "请结合 X 的意见，给出最终答案".
  if (/^请(审核并补充 .{1,40}的回答|结合 .{1,40}的意见，给出最终答案)/.test(head)) return 'team';
  if (/^\[Scheduled Task Execution\]/i.test(head)) return 'scheduled';
  if (/\[\[WORKBARN_SESSION_MESSAGE\]\]/.test(head)) return 'session';
  return 'user';
}

const clip = (value: string, limit: number): string => {
  const clean = value
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length <= limit ? clean : clean.slice(0, limit) + '…';
};
const headTail = (value: string, head: number, tail: number): string => {
  const clean = value
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length <= head + tail ? clean : clean.slice(0, head) + ' … ' + clean.slice(-tail);
};
/** Text Workbarn appends to a user message (group-chat brief, memory blocks, attachments); not the user's words. */
const INJECTED = ['Group chat is on.', 'Workbarn memory (incremental)', '<!--workbarn', '[[WORKBARN_FILES]]'];
const body = (content: string): string => {
  let text = '';
  try {
    const value = JSON.parse(content) as { content?: unknown };
    text = typeof value?.content === 'string' ? value.content : '';
  } catch {
    return '';
  }
  const cut = Math.min(...INJECTED.map((marker) => text.indexOf(marker)).filter((index) => index >= 0), text.length);
  return text.slice(0, cut);
};

/** Local midnight of `date` (YYYY-MM-DD) and of the day after. */
export function dayRange(date: string): { from: number; to: number } {
  const [year, month, day] = date.split('-').map(Number);
  const from = new Date(year, month - 1, day).getTime();
  return { from, to: new Date(year, month - 1, day + 1).getTime() };
}

/**
 * Reads one local day of conversations: user messages and replies from the WorkbarnCore database, model / effort / token
 * use from the CLI session file of each conversation (matched by its current session id; turns of an earlier
 * session of the same conversation have no token data).
 */
export async function collectDay(options: {
  date: string;
  database: string;
  sessionRoots: string[];
  /** `data/platform/turns`: per-turn settings, with `auto` set when the Auto agent chose them. */
  turnsDirectory?: string;
}): Promise<AuditDay> {
  const { from, to } = dayRange(options.date);
  const conversations: ConversationRow[] = [];
  const messages = new Map<string, MessageRow[]>();
  const sessions = new Map<string, string>();
  if (fs.existsSync(options.database)) {
    const db = new DatabaseSync(options.database, { readOnly: true });
    try {
      conversations.push(
        ...(db
          .prepare('SELECT id, name, extra FROM conversations WHERE updated_at >= ? AND created_at < ?')
          .all(from, to) as ConversationRow[])
      );
      const rows = db
        .prepare(
          "SELECT conversation_id, type, position, created_at, CASE WHEN type = 'text' THEN content ELSE '' END AS content FROM messages WHERE created_at >= ? AND created_at < ? AND type IN ('text', 'tool_call', 'tool_group') ORDER BY created_at"
        )
        .all(from, to) as MessageRow[];
      for (const row of rows) {
        const list = messages.get(row.conversation_id) ?? [];
        list.push(row);
        messages.set(row.conversation_id, list);
      }
      for (const row of db.prepare('SELECT conversation_id, session_id FROM acp_session').all() as Array<{
        conversation_id: string;
        session_id: string | null;
      }>)
        if (row.session_id) sessions.set(row.conversation_id, row.session_id.toLowerCase());
      // Next-day messages answer the last turn of the day.
      const after = db
        .prepare(
          "SELECT conversation_id, type, position, created_at, content FROM messages WHERE created_at >= ? AND created_at < ? AND type = 'text' AND position = 'right' ORDER BY created_at"
        )
        .all(to, to + 86_400_000) as MessageRow[];
      for (const row of after) {
        const list = messages.get(row.conversation_id);
        if (list && !list.some((item) => item.created_at >= to)) list.push(row);
      }
    } finally {
      db.close();
    }
  }
  const files = indexSessionFiles(options.sessionRoots, from);
  const turns: AuditTurn[] = [];
  const active = new Set<string>();
  for (const conversation of conversations) {
    const rows = messages.get(conversation.id) ?? [];
    const starts = rows.filter((row) => row.type === 'text' && row.position === 'right');
    if (!starts.some((row) => row.created_at < to)) continue;
    let extra: Record<string, unknown> = {};
    try {
      extra = JSON.parse(conversation.extra || '{}') as Record<string, unknown>;
    } catch {
      /* Keep defaults. */
    }
    const agent = String(extra.backend ?? extra.workbarn_engine ?? 'unknown');
    const sessionId = sessions.get(conversation.id);
    const file = sessionId ? files.get(sessionId) : undefined;
    const records = readTurnRecords(options.turnsDirectory, conversation.id);
    let usage: UsageEvent[] | undefined;
    if (file)
      try {
        usage = await (agent === 'codex' ? codexUsage : claudeUsage)(file, from, to + 86_400_000);
      } catch {
        usage = undefined;
      }
    for (let index = 0; index < starts.length; index++) {
      const start = starts[index];
      if (start.created_at >= to) break;
      const end = starts[index + 1]?.created_at ?? to;
      const inside = rows.filter((row) => row.created_at > start.created_at && row.created_at < end);
      const replies = inside
        .filter((row) => row.type === 'text' && row.position === 'left')
        .map((row) => body(row.content));
      const reply = replies.filter(Boolean).at(-1) ?? '';
      const next = starts[index + 1] ? body(starts[index + 1].content) : undefined;
      const calls = usage?.filter((event) => event.at >= start.created_at && event.at < end) ?? [];
      const last = inside.at(-1)?.created_at;
      turns.push({
        conversation: conversation.id,
        title: clip(conversation.name || '', 60),
        agent,
        at: new Date(start.created_at).toISOString(),
        user: headTail(body(start.content), 360, 120),
        reply: headTail(reply, 300, 160),
        ...(next !== undefined ? { next: clip(next, 220) } : {}),
        models: [
          ...new Set(
            calls
              .map((event) => event.model)
              .filter((value): value is string => Boolean(value) && value !== '<synthetic>')
          ),
        ],
        efforts: [...new Set(calls.map((event) => event.effort).filter((value): value is string => Boolean(value)))],
        ...(usage
          ? {
              tokens: {
                fresh: calls.reduce((sum, event) => sum + event.input + event.cacheWrite, 0),
                cacheRead: calls.reduce((sum, event) => sum + event.cacheRead, 0),
                output: calls.reduce((sum, event) => sum + event.output, 0),
                calls: calls.length,
              },
            }
          : {}),
        ...(last ? { seconds: Math.round((last - start.created_at) / 1000) } : {}),
        tools: inside.filter((row) => row.type !== 'text').length,
        origin: originOf(body(start.content)),
        complaint: next !== undefined && originOf(next) === 'user' && COMPLAINT.test(next),
        unfinished: next !== undefined && originOf(next) === 'followUp',
        chosenBy: chooserAt(records, start.created_at),
      });
      active.add(conversation.id);
    }
  }
  return { date: options.date, stats: summarize(turns, active.size), turns };
}

export function summarize(turns: AuditTurn[], conversations: number): AuditStats {
  const groups = new Map<string, AuditGroup>();
  for (const turn of turns) {
    if (!turn.tokens) continue;
    const key = `${turn.agent} · ${turn.models.join('+') || '?'} · ${turn.efforts.join('+') || '?'}`;
    const group = groups.get(key) ?? { key, turns: 0, fresh: 0, cacheRead: 0, output: 0 };
    group.turns += 1;
    group.fresh += turn.tokens.fresh;
    group.cacheRead += turn.tokens.cacheRead;
    group.output += turn.tokens.output;
    groups.set(key, group);
  }
  const sum = (pick: (turn: AuditTurn) => number): number => turns.reduce((total, turn) => total + pick(turn), 0);
  return {
    conversations,
    turns: turns.length,
    turnsWithTokens: turns.filter((turn) => turn.tokens).length,
    complaints: turns.filter((turn) => turn.complaint).length,
    unfinished: turns.filter((turn) => turn.unfinished).length,
    fresh: sum((turn) => turn.tokens?.fresh ?? 0),
    cacheRead: sum((turn) => turn.tokens?.cacheRead ?? 0),
    output: sum((turn) => turn.tokens?.output ?? 0),
    groups: [...groups.values()].sort((a, b) => b.fresh + b.output * 5 - (a.fresh + a.output * 5)),
  };
}

/** Rough cost weight of a turn: output costs about five times fresh input, a cache read a tenth. */
export const weight = (turn: AuditTurn): number =>
  turn.tokens ? turn.tokens.fresh + turn.tokens.output * 5 + turn.tokens.cacheRead * 0.1 : 0;

/**
 * The turns worth a reviewer's time, at most `limit`: every complaint, the most expensive turns, and a few cheap
 * ones (a strong model on a trivial message is waste too), in time order.
 */
export function pickTurns(turns: AuditTurn[], limit = 60, random: () => number = Math.random): AuditTurn[] {
  const picked = new Set<AuditTurn>(
    turns.filter((turn) => turn.complaint || turn.unfinished).slice(0, Math.floor(limit / 3))
  );
  for (const turn of [...turns].sort((a, b) => weight(b) - weight(a))) {
    if (picked.size >= limit - 8) break;
    picked.add(turn);
  }
  const rest = turns.filter((turn) => !picked.has(turn));
  while (picked.size < limit && rest.length) picked.add(rest.splice(Math.floor(random() * rest.length), 1)[0]);
  return [...picked].sort((a, b) => a.at.localeCompare(b.at));
}
