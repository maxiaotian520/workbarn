/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MarkdownView from '@/renderer/components/Markdown';
import { PreviewHostContext } from '@/renderer/pages/conversation/Preview/context/previewHost';

const openExternalUrlMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const openBrowserTabMock = vi.hoisted(() => vi.fn());

vi.mock('@/renderer/pages/conversation/Preview/context/PreviewContext', () => ({
  // The preview context exists app-wide (PreviewProvider sits at the root).
  useOptionalPreviewContext: () => ({ openBrowserTab: openBrowserTabMock }),
}));

vi.mock('@/renderer/components/Markdown/ShadowView', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/renderer/components/Markdown/CodeBlock', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <code>{children}</code>,
}));

vi.mock('@/renderer/components/media/LocalImageView', () => ({
  __esModule: true,
  default: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
}));

vi.mock('@/renderer/utils/chat/latexDelimiters', () => ({
  convertLatexDelimiters: (text: string) => text,
}));

vi.mock('@/renderer/utils/platform', () => ({
  openExternalUrl: openExternalUrlMock,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

const LINK = 'https://outlook.office365.com/owa/?ItemID=AAMk%3D&viewmodel=ReadMessageItem';

describe('MarkdownView external links', () => {
  beforeEach(() => {
    openExternalUrlMock.mockClear();
    openBrowserTabMock.mockClear();
  });

  it('opens links in the system browser on pages without a preview panel (e.g. inbox assistant)', () => {
    render(<MarkdownView>{`[Open mail](${LINK})`}</MarkdownView>);

    fireEvent.click(screen.getByText('Open mail'));

    expect(openBrowserTabMock).not.toHaveBeenCalled();
    expect(openExternalUrlMock).toHaveBeenCalledWith(LINK);
  });

  it('opens links in the in-app browser tab inside a conversation layout', () => {
    render(
      <PreviewHostContext.Provider value={true}>
        <MarkdownView>{`[Open mail](${LINK})`}</MarkdownView>
      </PreviewHostContext.Provider>
    );

    fireEvent.click(screen.getByText('Open mail'));

    expect(openBrowserTabMock).toHaveBeenCalledWith(LINK);
    expect(openExternalUrlMock).not.toHaveBeenCalled();
  });
});
