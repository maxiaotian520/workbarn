/** Calendar arithmetic in a named time zone (daylight saving included). */

const parts = (at: Date, timeZone: string): Record<string, string> =>
  Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value])
  );

/** The calendar day of a moment, YYYY-MM-DD. */
export function dayOf(at: Date, timeZone: string): string {
  const p = parts(at, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** YYYY-MM-DD HH:MM as read on a clock in that zone. */
export function wallTime(at: Date, timeZone: string): string {
  const p = parts(at, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

export function shiftDay(day: string, days: number): string {
  const date = new Date(day + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** The moment a clock in `timeZone` shows `day` `time` (HH:MM). */
export function atWallTime(day: string, time: string, timeZone: string): Date {
  const wanted = Date.parse(`${day}T${time}:00Z`);
  let guess = wanted;
  // The offset at the guess may differ from the offset at the answer around a clock change: settle in two steps.
  for (let step = 0; step < 3; step++) {
    const p = parts(new Date(guess), timeZone);
    const shown = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
    if (shown === wanted) break;
    guess += wanted - shown;
  }
  return new Date(guess);
}

/** The latest report moment at or before `now`, with the day it belongs to. */
export function lastReport(now: Date, time: string, timeZone: string): { day: string; at: Date } {
  const today = dayOf(now, timeZone);
  const at = atWallTime(today, time, timeZone);
  if (at.getTime() <= now.getTime()) return { day: today, at };
  const day = shiftDay(today, -1);
  return { day, at: atWallTime(day, time, timeZone) };
}

export function nextReport(now: Date, time: string, timeZone: string): Date {
  const last = lastReport(now, time, timeZone);
  return atWallTime(shiftDay(last.day, 1), time, timeZone);
}
