import type { DeskAssistantState } from '@/common/platformTypes';

type Translate = (key: string, options?: Record<string, unknown>) => string;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long ago, short enough for the edge of a row: "5 min", "3 h", "2 d"; "just now" under a minute. */
export function timeAgo(since: number | string, now: number, t: Translate): string {
  const at = typeof since === 'number' ? since : Date.parse(since);
  if (!Number.isFinite(at)) return '';
  const passed = Math.max(0, now - at);
  if (passed < MINUTE) return t('desk.time.justNow');
  if (passed < HOUR) return t('desk.time.minutes', { count: Math.floor(passed / MINUTE) });
  if (passed < DAY) return t('desk.time.hours', { count: Math.floor(passed / HOUR) });
  return t('desk.time.days', { count: Math.floor(passed / DAY) });
}

/** How long something has been running: "12 min", "1 h 5 min". */
export function runningFor(since: number, now: number, t: Translate): string {
  const minutes = Math.max(0, Math.floor((now - since) / MINUTE));
  if (minutes < 60) return t('desk.duration.minutes', { count: Math.max(1, minutes) });
  return t('desk.duration.hours', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

const startOfDay = (ms: number): number => {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
};

/**
 * A point in time for a status line: "today 18:00", "tomorrow 08:00", "yesterday 21:30", any other day as its date
 * and time. Empty for a time that cannot be read.
 */
export function whenText(at: number, now: number, t: Translate): string {
  if (!Number.isFinite(at)) return '';
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  // Whole days between the two dates (rounded: a day with a clock change is not exactly 24 hours).
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY);
  if (days === 0) return t('desk.when.today', { time });
  if (days === 1) return t('desk.when.tomorrow', { time });
  if (days === -1) return t('desk.when.yesterday', { time });
  return `${date.toLocaleDateString([], { month: 'numeric', day: 'numeric' })} ${time}`;
}

/** How a usage bar is drawn: calm, as a warning from 75 %, as danger from 90 % (the same steps as the usage page). */
export function usageTone(percent: number): 'normal' | 'warning' | 'danger' {
  if (percent >= 90) return 'danger';
  return percent >= 75 ? 'warning' : 'normal';
}

/** The number on the ball: messages awaiting a reply plus conversations waiting for the user ("" when none). */
export function badgeText(state: Pick<DeskAssistantState, 'tasks' | 'reminders'>): string {
  const count = state.reminders.length + state.tasks.filter((task) => task.state === 'waiting_user').length;
  if (count <= 0) return '';
  return count > 99 ? '99+' : String(count);
}

/** One line of a longer text for a status row. */
export function oneLine(text: string, length = 120): string {
  const line = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
}
