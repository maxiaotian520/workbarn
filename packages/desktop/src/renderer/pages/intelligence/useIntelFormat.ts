import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDate, formatDateTime, formatNumber } from '@renderer/services/i18n/format';
import { formatRelativeTime } from '@renderer/utils/chat/relativeTime';

const HOUR = 60;
const DAY = 24 * HOUR;

export type IntelFormat = {
  /** Date and time in the user's own time zone; empty for a missing or unreadable time. */
  time: (iso: string | null | undefined) => string;
  relative: (iso: string | null | undefined) => string;
  /** A calendar day (`YYYY-MM-DD`) stays that day in every time zone; a full time is shown with its hour. */
  day: (value: string) => string;
  /** "35 minutes", "2.5 hours", "3 days". */
  minutes: (minutes: number) => string;
  number: (value: number) => string;
};

/** Times and numbers of the Intelligence page in the app language. */
export function useIntelFormat(): IntelFormat {
  const { i18n } = useTranslation();
  const language = i18n?.language;
  return useMemo(() => {
    const parse = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : Number.NaN);
    const time = (iso: string | null | undefined): string => {
      const at = parse(iso);
      return Number.isNaN(at) ? '' : formatDateTime(at, language, { dateStyle: 'medium', timeStyle: 'short' });
    };
    const unit = (value: number, name: 'minute' | 'hour' | 'day'): string =>
      formatNumber(value, language, { style: 'unit', unit: name, unitDisplay: 'long', maximumFractionDigits: 1 });
    return {
      time,
      relative: (iso) => {
        const at = parse(iso);
        return Number.isNaN(at) ? '' : formatRelativeTime(at, language || 'en-US');
      },
      day: (value) => {
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
        if (!match) return time(value) || value;
        const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
        return formatDate(date, language, { dateStyle: 'medium' });
      },
      minutes: (minutes) => {
        if (minutes >= 2 * DAY) return unit(minutes / DAY, 'day');
        if (minutes >= 2 * HOUR) return unit(minutes / HOUR, 'hour');
        return unit(Math.round(minutes), 'minute');
      },
      number: (value) => formatNumber(value, language),
    };
  }, [language]);
}
