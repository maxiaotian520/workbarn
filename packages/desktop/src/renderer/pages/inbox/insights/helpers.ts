import type React from 'react';

/** How long the other side has been waiting, in the largest whole unit. */
export type Waited = { unit: 'now' | 'minutes' | 'hours' | 'days'; n: number };

/** Time since `since` (ISO); under a minute, a time in the future or an unreadable date count as "just now". */
export const waitedFor = (since: string, now: number = Date.now()): Waited => {
  const minutes = Math.floor((now - Date.parse(since)) / 60_000);
  if (!(minutes >= 1)) return { unit: 'now', n: 0 };
  if (minutes < 60) return { unit: 'minutes', n: minutes };
  if (minutes < 24 * 60) return { unit: 'hours', n: Math.floor(minutes / 60) };
  return { unit: 'days', n: Math.floor(minutes / (24 * 60)) };
};

const two = (value: number): string => String(value).padStart(2, '0');

/** The local calendar day of `iso` as YYYY-MM-DD; the text itself when it is not a date. */
export const isoDay = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
};

/** Local date and time of `iso` as the system writes them; the text itself when it is not a date. */
export const dateTime = (iso: string): string => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
};

/**
 * Props that make a block act as a button (click, Enter, Space). Keys pressed on a control inside the block (its own
 * button) are left to that control.
 */
export const pressable = (
  onPress: () => void
): Pick<React.HTMLAttributes<HTMLElement>, 'role' | 'tabIndex' | 'onClick' | 'onKeyDown'> => ({
  role: 'button',
  tabIndex: 0,
  onClick: onPress,
  onKeyDown: (event) => {
    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    onPress();
  },
});
