/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 *
 * Regression test for ELECTRON-1K6: pasting/dropping files into the Guid input
 * must not clear the user-selected workspace dir. Drag and paste both flow
 * through `handleFilesPasted` (see `useDragUpload({ onFilesAdded: handleFilesPasted })`).
 */

import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useGuidInput } from '@/renderer/pages/guid/hooks/useGuidInput';
import { installFileDropForwarder, nearestDropTarget } from '@/renderer/utils/ui/fileDropForwarder';

vi.mock('@/renderer/hooks/file/useDragUpload', () => ({
  useDragUpload: () => ({ isFileDragging: false, dragHandlers: {} }),
}));

vi.mock('@/renderer/hooks/file/usePasteService', () => ({
  usePasteService: () => ({ onPaste: vi.fn(), onFocus: vi.fn() }),
}));

// Drafts are kept in localStorage; every test starts without one.
beforeEach(() => {
  localStorage.clear();
});

describe('useGuidInput — ELECTRON-1K6', () => {
  it('handleFilesPasted preserves the selected workspace dir', () => {
    const { result } = renderHook(() => useGuidInput({ locationState: null }));

    act(() => {
      result.current.setDir('/Users/me/projects/my-project');
    });
    expect(result.current.dir).toBe('/Users/me/projects/my-project');

    act(() => {
      result.current.handleFilesPasted([
        // FileMetadata only needs `path` for this hook's purposes.
        { path: '/tmp/a.png' } as never,
        { path: '/tmp/b.txt' } as never,
      ]);
    });

    // Paste/drag bytes are uploaded to the managed dir → `upload` refs.
    expect(result.current.files).toEqual([
      { kind: 'upload', path: '/tmp/a.png' },
      { kind: 'upload', path: '/tmp/b.txt' },
    ]);
    expect(result.current.dir).toBe('/Users/me/projects/my-project');
  });

  it('handleFilesUploaded also preserves the selected workspace dir', () => {
    const { result } = renderHook(() => useGuidInput({ locationState: null }));

    act(() => {
      result.current.setDir('/Users/me/projects/my-project');
      result.current.handleFilesUploaded(['/tmp/c.pdf']);
    });

    expect(result.current.files).toEqual([{ kind: 'upload', path: '/tmp/c.pdf' }]);
    expect(result.current.dir).toBe('/Users/me/projects/my-project');
  });
});

describe('useGuidInput — source-tagged file kinds', () => {
  // Tripwire: the Guid "Add files" entry (backend-machine picker) must produce
  // `local` refs, while device uploads/paste produce `upload`. If handleFilesPicked
  // is ever wired to uploadFileRef, this flips to `upload` and fails.
  it('handleFilesPicked tags backend-machine picks as local refs', () => {
    const { result } = renderHook(() => useGuidInput({ locationState: null }));

    act(() => {
      result.current.handleFilesPicked(['/backend/abs/a.ts', '/backend/abs/b.ts']);
    });

    expect(result.current.files).toEqual([
      { kind: 'local', path: '/backend/abs/a.ts' },
      { kind: 'local', path: '/backend/abs/b.ts' },
    ]);
  });

  it('keeps local (picked) and upload (device) kinds distinct in one list', () => {
    const { result } = renderHook(() => useGuidInput({ locationState: null }));

    act(() => {
      result.current.handleFilesPicked(['/backend/local.ts']);
      result.current.handleFilesUploaded(['/tmp/upload.png']);
    });

    expect(result.current.files).toEqual([
      { kind: 'local', path: '/backend/local.ts' },
      { kind: 'upload', path: '/tmp/upload.png' },
    ]);
  });

  it('handleRemoveFile removes by the ref path regardless of kind', () => {
    const { result } = renderHook(() => useGuidInput({ locationState: null }));

    act(() => {
      result.current.handleFilesPicked(['/backend/local.ts']);
      result.current.handleFilesUploaded(['/tmp/upload.png']);
    });
    act(() => {
      result.current.handleRemoveFile('/backend/local.ts');
    });

    expect(result.current.files).toEqual([{ kind: 'upload', path: '/tmp/upload.png' }]);
  });
});

describe('window-wide file dropping into chat inputs', () => {
  const placed = (left: number, top: number, hidden = false): HTMLDivElement => {
    const element = document.createElement('div');
    element.setAttribute('data-file-drop', 'true');
    element.getClientRects = () => (hidden ? [] : [{}]) as unknown as DOMRectList;
    element.getBoundingClientRect = () =>
      ({ left, top, right: left + 100, bottom: top + 50, width: 100, height: 50 }) as DOMRect;
    document.body.appendChild(element);
    return element;
  };
  const fileDrag = (type: string, x = 0, y = 0): DragEvent => {
    const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: [], dropEffect: 'none' } });
    Object.defineProperty(event, 'clientX', { value: x });
    Object.defineProperty(event, 'clientY', { value: y });
    return event;
  };
  let uninstall: (() => void) | undefined;
  afterEach(() => {
    uninstall?.();
    uninstall = undefined;
    document.body.innerHTML = '';
  });

  it('chat inputs taking files are marked as drop targets', async () => {
    const { useDragUpload } = await vi.importActual<typeof import('@/renderer/hooks/file/useDragUpload')>(
      '@/renderer/hooks/file/useDragUpload'
    );
    const { result } = renderHook(() => useDragUpload({ onFilesAdded: vi.fn() }));
    expect(result.current.dragHandlers['data-file-drop']).toBe('true');
  });

  it('picks the nearest visible input', () => {
    const left = placed(0, 500);
    const right = placed(800, 500);
    placed(400, 500, true);
    expect(nearestDropTarget(document, 120, 100)).toBe(left);
    expect(nearestDropTarget(document, 700, 520)).toBe(right);
    expect(nearestDropTarget(document.createElement('div'), 0, 0)).toBeUndefined();
  });

  it('forwards a drop that landed elsewhere to the nearest input, and keeps the window from opening the file', () => {
    const input = placed(0, 500);
    const received = vi.fn();
    input.addEventListener('drop', received);
    uninstall = installFileDropForwarder(document);
    const over = fileDrag('dragover');
    document.body.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);

    const drop = fileDrag('drop', 10, 10);
    document.body.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    expect(received).toHaveBeenCalledTimes(1);
  });

  it('leaves drops alone that a component already handled, or that carry no files', () => {
    const input = placed(0, 500);
    const received = vi.fn();
    input.addEventListener('drop', received);
    const tree = document.createElement('div');
    tree.addEventListener('drop', (event) => event.preventDefault());
    document.body.appendChild(tree);
    uninstall = installFileDropForwarder(document);
    tree.dispatchEvent(fileDrag('drop'));
    const text = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(text, 'dataTransfer', { value: { types: ['text/plain'] } });
    document.body.dispatchEvent(text);
    expect(text.defaultPrevented).toBe(false);
    // A drop right on the input is the input's own business: it is not dispatched a second time.
    input.dispatchEvent(fileDrag('drop'));
    expect(received).toHaveBeenCalledTimes(1);
  });
});

describe('unsent drafts are kept when the input is unmounted', () => {
  it('brings back the start page text and attachments after leaving the page, and forgets them once emptied', () => {
    const first = renderHook(() => useGuidInput({ locationState: null }));
    act(() => {
      first.result.current.setInput('half-written request');
      first.result.current.handleFilesUploaded(['/uploads/shot.png']);
    });
    first.unmount();

    const again = renderHook(() => useGuidInput({ locationState: null }));
    expect(again.result.current.input).toBe('half-written request');
    expect(again.result.current.files).toEqual([{ kind: 'upload', path: '/uploads/shot.png' }]);

    // Sending clears the input: nothing is brought back after that.
    act(() => {
      again.result.current.setInput('');
      again.result.current.setFiles([]);
    });
    again.unmount();
    const afterSend = renderHook(() => useGuidInput({ locationState: null }));
    expect(afterSend.result.current.input).toBe('');
    expect(afterSend.result.current.files).toEqual([]);
  });

  it('keeps Code mode and the start page drafts apart', () => {
    const guid = renderHook(() => useGuidInput({ locationState: null, draftKey: 'guid' }));
    act(() => guid.result.current.setInput('for a new chat'));
    const code = renderHook(() => useGuidInput({ locationState: null, draftKey: 'code' }));
    expect(code.result.current.input).toBe('');
  });

  it('restores a conversation draft after the app restarts (in-memory drafts are gone)', async () => {
    // What the earlier window left behind: only localStorage survives a restart, the in-memory store is fresh.
    localStorage.setItem(
      'workbarn.draft.acp:conv-1',
      JSON.stringify({ _type: 'acp', content: 'reply in progress', atPath: [], uploadFile: [] })
    );
    vi.resetModules();
    const restarted = await import('@/renderer/hooks/chat/useSendBoxDraft');
    const useRestored = restarted.getSendBoxDraftHook('acp', { _type: 'acp', atPath: [], content: '', uploadFile: [] });
    const reopened = renderHook(() => useRestored('conv-1'), {
      wrapper: ({ children }) => React.createElement(SWRConfig, { value: { provider: () => new Map() } }, children),
    });
    await waitFor(() => expect(reopened.result.current.data?.content).toBe('reply in progress'));

    // Typing more is kept again.
    act(() => reopened.result.current.mutate((prev) => ({ ...prev, content: 'reply in progress, more' })));
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('workbarn.draft.acp:conv-1') ?? '{}').content).toBe(
        'reply in progress, more'
      )
    );

    // Sent (emptied): the stored draft is removed.
    act(() => reopened.result.current.mutate((prev) => ({ ...prev, content: '' })));
    await waitFor(() => expect(localStorage.getItem('workbarn.draft.acp:conv-1')).toBeNull());
  });
});
