/**
 * @license
 * Copyright 2026 The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import { OPENUI_FENCE } from '@/common/chat/openui/library';

/** A piece of a reply: Markdown, or the program of one ```openui-lang block. */
export type OpenUiSegment =
  | { kind: 'markdown'; text: string }
  /** `closed` is false while the block is still being written (its closing fence has not arrived yet). */
  | { kind: 'openui'; code: string; closed: boolean };

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** Whether a reply has an OpenUI block at all (cheap test before splitting). */
export const hasOpenUiBlock = (text: string): boolean => text.includes(OPENUI_FENCE);

/**
 * Splits a reply into Markdown and OpenUI blocks. Only top-level fences whose info string is exactly `openui-lang`
 * count: the same text inside another code block (for example a reply that shows the syntax) stays Markdown. An
 * OpenUI block without its closing fence runs to the end and is marked as not closed.
 */
export function splitOpenUi(text: string): OpenUiSegment[] {
  if (!hasOpenUiBlock(text)) return [{ kind: 'markdown', text }];
  const segments: OpenUiSegment[] = [];
  const lines = text.split('\n');
  let markdown: string[] = [];
  /** The fence of the code block the scan is in: its character and length. */
  let open: { char: string; length: number; openUi: boolean } | null = null;
  let code: string[] = [];
  const flushMarkdown = (): void => {
    if (markdown.length && markdown.join('\n').trim()) segments.push({ kind: 'markdown', text: markdown.join('\n') });
    markdown = [];
  };
  for (const line of lines) {
    const fence = FENCE.exec(line);
    if (!open) {
      if (fence) {
        const marker = fence[1];
        const info = fence[2].trim();
        // A backtick fence cannot have backticks in its info string (CommonMark); such a line is not a fence.
        if (!(marker[0] === '`' && info.includes('`'))) {
          open = { char: marker[0], length: marker.length, openUi: info === OPENUI_FENCE };
          if (open.openUi) {
            flushMarkdown();
            code = [];
            continue;
          }
        }
      }
      markdown.push(line);
      continue;
    }
    const closes = fence && fence[1][0] === open.char && fence[1].length >= open.length && !fence[2].trim();
    if (open.openUi) {
      if (closes) {
        segments.push({ kind: 'openui', code: code.join('\n'), closed: true });
        open = null;
      } else code.push(line);
      continue;
    }
    markdown.push(line);
    if (closes) open = null;
  }
  if (open?.openUi) segments.push({ kind: 'openui', code: code.join('\n'), closed: false });
  flushMarkdown();
  return segments;
}
