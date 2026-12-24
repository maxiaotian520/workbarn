/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

/** The time today, otherwise the day. */
export function formatDateTime(at: number, language: string, now = new Date()): string {
  const date = new Date(at);
  const today = date.toDateString() === now.toDateString();
  return new Intl.DateTimeFormat(
    language,
    today ? { hour: '2-digit', minute: '2-digit' } : { month: 'numeric', day: 'numeric' }
  ).format(date);
}

const INTERACTIVE = /^```openui-lang[^\n]*\n[\s\S]*?(?:^```[ \t]*$|(?![\s\S]))/gm;

/** Interactive views (OpenUI) are drawn on the computer only; here a note stands in for their source text. */
export const withoutInteractive = (text: string, note: string): string => text.replace(INTERACTIVE, `*${note}*`);
