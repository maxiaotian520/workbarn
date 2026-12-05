/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MarkdownView from '@/renderer/components/Markdown';
import { LocalFileLinkModeContext } from '@/renderer/components/Markdown/LocalFileLink';

const copyTextMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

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
  openExternalUrl: vi.fn(),
}));

vi.mock('@/renderer/utils/ui/clipboard', () => ({
  copyText: copyTextMock,
}));

vi.mock('@arco-design/web-react', () => ({
  Button: ({
    children,
    icon,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { icon?: React.ReactNode }) => (
    <button type='button' {...props}>
      {icon}
      {children}
    </button>
  ),
  Message: {
    error: vi.fn(),
    success: vi.fn(),
  },
  Tooltip: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@icon-park/react', () => ({
  Copy: () => <span data-testid='copy-icon' />,
  Download: () => <span data-testid='download-icon' />,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

describe('MarkdownView local file links', () => {
  beforeEach(() => {
    copyTextMock.mockClear();
  });

  it('renders local file links as app controls instead of browser anchors', () => {
    const onLocalFileLink = vi.fn();

    render(
      <MarkdownView onLocalFileLink={onLocalFileLink}>
        {'[report.xlsx](/C:/Users/Administrator/AppData/Roaming/Workbarn/report.xlsx)'}
      </MarkdownView>
    );

    expect(screen.queryByRole('link')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'report.xlsx' }));
    expect(onLocalFileLink).toHaveBeenCalledWith(
      'C:/Users/Administrator/AppData/Roaming/Workbarn/report.xlsx',
      expect.objectContaining({
        filePath: 'C:/Users/Administrator/AppData/Roaming/Workbarn/report.xlsx',
      })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(copyTextMock).toHaveBeenCalledWith('C:/Users/Administrator/AppData/Roaming/Workbarn/report.xlsx');
  });

  it('renders line references as file chips and copies the full reference', () => {
    const onLocalFileLink = vi.fn();

    render(
      <MarkdownView onLocalFileLink={onLocalFileLink}>
        {'[2026-06-19.log](C:/Users/Administrator/AppData/Roaming/Workbarn/logs/2026-06-19.log:1421)'}
      </MarkdownView>
    );

    const fileButton = screen.getByRole('button', { name: /2026-06-19\.log\s+L1421/ });
    fireEvent.click(fileButton);

    expect(onLocalFileLink).toHaveBeenCalledWith(
      'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/2026-06-19.log',
      expect.objectContaining({
        filePath: 'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/2026-06-19.log',
        rawReference: 'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/2026-06-19.log:1421',
        line: 1421,
      })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(copyTextMock).toHaveBeenCalledWith(
      'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/2026-06-19.log:1421'
    );
  });

  it('renders line and column references as file chips and copies the full reference', () => {
    const onLocalFileLink = vi.fn();

    render(
      <MarkdownView onLocalFileLink={onLocalFileLink}>
        {'[app.log](C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log:1421:7)'}
      </MarkdownView>
    );

    const fileButton = screen.getByRole('button', { name: /app\.log\s+L1421:7/ });
    fireEvent.click(fileButton);

    expect(onLocalFileLink).toHaveBeenCalledWith(
      'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log',
      expect.objectContaining({
        filePath: 'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log',
        rawReference: 'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log:1421:7',
        line: 1421,
        column: 7,
      })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(copyTextMock).toHaveBeenCalledWith('C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log:1421:7');
  });

  it('renders hash range references as file chips and copies normalized local references', () => {
    const onLocalFileLink = vi.fn();

    render(
      <MarkdownView onLocalFileLink={onLocalFileLink}>
        {'[user.js 1-260行](/Users/demo/project/user.js#L1-L260)'}
      </MarkdownView>
    );

    expect(screen.queryByRole('link', { name: /user\.js/ })).not.toBeInTheDocument();

    const fileButton = screen.getByRole('button', { name: /user\.js 1-260行\s+L1-L260/ });
    fireEvent.click(fileButton);

    expect(onLocalFileLink).toHaveBeenCalledWith(
      '/Users/demo/project/user.js',
      expect.objectContaining({
        filePath: '/Users/demo/project/user.js',
        rawReference: '/Users/demo/project/user.js#L1-L260',
        line: 1,
        endLine: 260,
      })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(copyTextMock).toHaveBeenCalledWith('/Users/demo/project/user.js#L1-L260');
  });

  describe('downloading', () => {
    const request = vi.fn();
    const filePath = 'D:/Projects/WorkbarnPlatform/data/artifacts/mail/outputs/report.xlsx';

    beforeEach(() => {
      request.mockReset().mockResolvedValue('C:/Users/me/Downloads/report.xlsx');
      (window as unknown as { workbarnAPI?: unknown }).workbarnAPI = { request };
    });

    afterEach(() => {
      delete (window as unknown as { workbarnAPI?: unknown }).workbarnAPI;
    });

    it('downloads when no local file handler is provided instead of rendering a no-op button', () => {
      render(<MarkdownView>{`[report.xlsx](${filePath})`}</MarkdownView>);

      fireEvent.click(screen.getByRole('button', { name: 'report.xlsx' }));
      expect(request).toHaveBeenCalledWith('saveFileAs', { path: filePath });

      fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
      expect(copyTextMock).toHaveBeenCalledWith(filePath);
    });

    it('downloads on click on pages without a preview panel, even with a preview handler', () => {
      const onLocalFileLink = vi.fn();
      render(
        <LocalFileLinkModeContext.Provider value='download'>
          <MarkdownView onLocalFileLink={onLocalFileLink}>{`[下载已填模板](${filePath})`}</MarkdownView>
        </LocalFileLinkModeContext.Provider>
      );

      fireEvent.click(screen.getByRole('button', { name: '下载已填模板' }));
      expect(onLocalFileLink).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledWith('saveFileAs', { path: filePath });
    });

    it('offers a download button next to previewable links', () => {
      const onLocalFileLink = vi.fn();
      render(<MarkdownView onLocalFileLink={onLocalFileLink}>{`[report.xlsx](${filePath})`}</MarkdownView>);

      fireEvent.click(screen.getByRole('button', { name: 'Download' }));
      expect(onLocalFileLink).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledWith('saveFileAs', { path: filePath });
    });
  });

  it('opens workspace-relative links and images from the conversation folder', () => {
    const onLocalFileLink = vi.fn();
    const workspace = String.raw`D:\ws\codex-temp`;

    render(
      <MarkdownView onLocalFileLink={onLocalFileLink} localFileBaseDir={workspace}>
        {
          '[融合终版 PPT](Nian_Gao_Final.pptx) · [Claude 版](claude-version/BakedNianGao_Claude.pptx)\n\n![preview](Nian_Gao_Final.png)'
        }
      </MarkdownView>
    );

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '融合终版 PPT' }));
    expect(onLocalFileLink).toHaveBeenCalledWith(String.raw`${workspace}\Nian_Gao_Final.pptx`, expect.anything());
    fireEvent.click(screen.getByRole('button', { name: 'Claude 版' }));
    expect(onLocalFileLink).toHaveBeenCalledWith(
      String.raw`${workspace}\claude-version\BakedNianGao_Claude.pptx`,
      expect.anything()
    );
    expect(screen.getByAltText('preview')).toHaveAttribute('src', String.raw`${workspace}\Nian_Gao_Final.png`);
  });

  it('keeps ordinary http links as browser anchors', () => {
    render(<MarkdownView>{'[docs](https://example.com/docs)'}</MarkdownView>);

    const link = screen.getByRole('link', { name: 'docs' });
    expect(link).toHaveAttribute('href', 'https://example.com/docs');
  });

  it('keeps http hash links as browser anchors', () => {
    render(<MarkdownView>{'[docs](https://example.com/docs#L10)'}</MarkdownView>);

    const link = screen.getByRole('link', { name: 'docs' });
    expect(link).toHaveAttribute('href', 'https://example.com/docs#L10');
  });

  it('adds empty alt text to external raw HTML images without alt text', () => {
    const { container } = render(
      <MarkdownView allowHtml>{'<img src="https://example.com/generated.png" />'}</MarkdownView>
    );

    const image = container.querySelector('img');
    expect(image).toHaveAttribute('src', 'https://example.com/generated.png');
    expect(image).toHaveAttribute('alt', '');
  });
});
