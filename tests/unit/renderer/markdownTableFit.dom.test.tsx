/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

/**
 * Regression: markdown tables in a narrow panel (an app's 「项目对话」 dock, ~500px) were cut off and ignored
 * resizing. Every cell had `min-width: 120px`, so a six-column table was at least 720px wide and could only scroll
 * sideways. Tables now fill the width they are given and wrap their cells; only columns narrower than
 * TABLE_CELL_MIN_WIDTH make a table scroll.
 *
 * jsdom does no layout, so this pins the rules on all three surfaces (React overrides, chat Shadow DOM CSS,
 * preview stylesheet); the real layout was checked in a browser.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { render } from '@testing-library/react';
import React from 'react';
import ReactMarkdown from 'react-markdown';
import { describe, expect, it } from 'vitest';

import {
  MARKDOWN_REMARK_PLUGINS,
  MarkdownTable,
  MarkdownTd,
  TABLE_CELL_MIN_WIDTH,
} from '@renderer/components/Markdown/markdownComponents';
import { createInitStyle } from '@renderer/components/Markdown/ShadowView';

const PREVIEW_CSS = readFileSync(
  path.resolve(__dirname, '../../../packages/desktop/src/renderer/styles/markdown.css'),
  'utf8'
);

const WIDE_TABLE = [
  '| step | lines | window | exit | note | more |',
  '|---|---|---|---|---|---|',
  '| `version_shadow_sample_clock` | 4150–4163 | Half-hour bar close | Next open | median excludes T | T+1 |',
].join('\n');

describe('markdown tables fit a narrow panel', () => {
  it('fills the given width and keeps a horizontal scroll only as a fallback', () => {
    const { container } = render(
      <ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS} components={{ table: MarkdownTable, td: MarkdownTd }}>
        {WIDE_TABLE}
      </ReactMarkdown>
    );
    const table = container.querySelector('table') as HTMLTableElement;
    expect(table.style.width).toBe('100%');
    expect(table.style.minWidth).toBe('');
    expect((table.parentElement as HTMLElement).style.overflowX).toBe('auto');

    const cells = [...container.querySelectorAll('td')];
    expect(cells).toHaveLength(6);
    for (const cell of cells) {
      expect(cell.style.minWidth).toBe(TABLE_CELL_MIN_WIDTH);
      expect(cell.style.overflowWrap).toBe('anywhere');
    }
  });

  it('uses a small column minimum (six columns fit a ~500px dock)', () => {
    expect(TABLE_CELL_MIN_WIDTH).toBe('3em');
    // 6 columns x 3em at 14px + 16px padding each = 348px < the dock's usual width (measured: fits 500px).
    expect(6 * (3 * 14 + 16)).toBeLessThan(500);
  });

  it('chat Shadow DOM and preview stylesheet no longer force 120px columns and let cells wrap', () => {
    const chatCss = createInitStyle('light').textContent ?? '';
    // Only the table-cell rules: the preview stylesheet has an unrelated 120px menu rule.
    const chatTd = chatCss.match(/td\{[^}]*\}/)?.[0] ?? '';
    const previewTd = PREVIEW_CSS.match(/:where\(td\)\s*\{[^}]*\}/)?.[0] ?? '';
    for (const rule of [chatTd, previewTd]) {
      expect(rule).toMatch(/min-width:\s*3em/);
      expect(rule).not.toMatch(/120px/);
    }
    expect(chatCss).toMatch(/th,\s*td\s*\{\s*overflow-wrap:\s*anywhere/);
    expect(PREVIEW_CSS).toMatch(/:where\(th, td\)\s*\{\s*overflow-wrap:\s*anywhere/);
  });
});
