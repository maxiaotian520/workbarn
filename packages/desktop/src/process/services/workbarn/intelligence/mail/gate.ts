import fs from 'node:fs';
import path from 'node:path';
import type { IntelMailPermission } from '@/common/types/intelligence';
import { dayOf } from '../clock';

/**
 * Reads the user's permission the way the mail gate does (`connectors/gmail-mcp/autosend.mjs`). The gate decides; this
 * only avoids drafts it would refuse and shows the permission on the page. Unreadable files mean "not allowed".
 */
export const SENDER = 'intelligence';
export const SUBJECT_PREFIX = '[Intelligence]';
export const DAILY_PREFIX = '[Intelligence] 每日总结';

type Rule = {
  account?: unknown;
  subjectPrefix?: unknown;
  sender?: unknown;
  from?: unknown;
  expires?: unknown;
  dailyLimit?: unknown;
};

export function readPermission(platformData: string, account: string, now: Date): IntelMailPermission | null {
  if (!account) return null;
  let rules: Rule[];
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(platformData, 'gmail-auto-send-rules.json'), 'utf8')
    ) as unknown;
    rules = Array.isArray(parsed) ? (parsed as Rule[]) : [];
  } catch {
    return null;
  }
  const rule = rules.find(
    (item) =>
      item?.sender === SENDER &&
      item.subjectPrefix === SUBJECT_PREFIX &&
      String(item.account).toLowerCase() === account &&
      Number.isInteger(item.dailyLimit) &&
      Number.isFinite(Date.parse(String(item.expires)))
  );
  if (!rule) return null;
  const dailyLimit = Number(rule.dailyLimit);
  const { sent, dailySent } = sentToday(path.join(platformData, 'gmail-auto-send.log'), account, now);
  const expires = String(rule.expires);
  const active = now.getTime() < Date.parse(expires);
  // One place a day is kept for the evening report until that is out.
  const left = Math.max(0, dailyLimit - (dailySent ? 0 : 1) - sent);
  return {
    account,
    from: typeof rule.from === 'string' ? rule.from : null,
    expires,
    dailyLimit,
    sentToday: Number.isFinite(sent) ? sent : dailyLimit,
    flashLeft: active ? left : 0,
    active,
  };
}

/** Every send without confirmation of this account counts, whoever made it. The gate counts in the computer's zone. */
function sentToday(file: string, account: string, now: Date): { sent: number; dailySent: boolean } {
  let lines: string[];
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n');
  } catch (error) {
    return { sent: (error as { code?: string }).code === 'ENOENT' ? 0 : Infinity, dailySent: false };
  }
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = dayOf(now, zone);
  let sent = 0;
  let dailySent = false;
  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as { at?: string; account?: string; subject?: string };
      if (entry.account !== account || dayOf(new Date(String(entry.at)), zone) !== today) continue;
      sent++;
      if (entry.subject?.startsWith(DAILY_PREFIX)) dailySent = true;
    } catch {
      /* A half-written or empty line. */
    }
  }
  return { sent, dailySent };
}
