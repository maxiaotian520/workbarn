import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import FilePreview from '@/renderer/components/media/FilePreview';

const mocks = vi.hoisted(() => ({ metadata: vi.fn(), image: vi.fn() }));

vi.mock('@/common', () => ({
  ipcBridge: {
    fs: {
      getFileMetadata: { invoke: mocks.metadata },
      getImageBase64: { invoke: mocks.image },
    },
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));

beforeEach(() => {
  mocks.metadata.mockReset().mockResolvedValue({ size: 1024 });
  mocks.image.mockReset().mockResolvedValue('data:image/png;base64,AA==');
});

afterEach(cleanup);

describe('file attachment preview', () => {
  it('opens a Chinese Markdown attachment through its accessible button', async () => {
    const path = 'D:\\Projects\\Docs\\项目1_示例\\商业计划书.md';
    const onOpen = vi.fn();
    render(<FilePreview path={path} onRemove={vi.fn()} onOpen={onOpen} readonly />);

    fireEvent.click(screen.getByRole('button', { name: '商业计划书.md' }));

    expect(onOpen).toHaveBeenCalledExactlyOnceWith(path);
    expect(screen.getByRole('button')).toHaveAttribute('title', 'preview.openInPanelTooltip');
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith({ path }));
  });

  it('keeps the attachment selectable when size metadata cannot be read', async () => {
    mocks.metadata.mockRejectedValue(new Error('Unavailable'));
    const onOpen = vi.fn();
    render(<FilePreview path='/missing/系统设计.md' onRemove={vi.fn()} onOpen={onOpen} readonly />);
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: '系统设计.md' }));

    expect(onOpen).toHaveBeenCalledExactlyOnceWith('/missing/系统设计.md');
  });

  it('keeps draft attachment cards passive when the host has no document preview', async () => {
    render(<FilePreview path='/draft/report.md' onRemove={vi.fn()} readonly />);

    expect(screen.queryByRole('button')).toBeNull();
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalled());
  });

  it('uses the existing image viewer for image attachments', async () => {
    const onOpen = vi.fn();
    render(<FilePreview path='/images/photo.png' onRemove={vi.fn()} onOpen={onOpen} readonly />);
    const image = await screen.findByRole('img', { name: 'photo.png' });

    fireEvent.click(image);

    expect(onOpen).not.toHaveBeenCalled();
    expect(mocks.image).toHaveBeenCalledWith({ path: '/images/photo.png' });
  });
});
