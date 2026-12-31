import type { TFunction } from 'i18next';

/** The collector's own reasons are fixed words; what a mail service answered is shown as it came. */
const CAUSES: Record<string, string> = {
  'daily limit': 'intelligence.mail.cause.limit',
  'no permission': 'intelligence.mail.cause.permission',
  'permission ended': 'intelligence.mail.cause.ended',
  'too old to send': 'intelligence.mail.cause.old',
};

export const mailReason = (t: TFunction, error: string): string => (CAUSES[error] ? t(CAUSES[error]) : error);
