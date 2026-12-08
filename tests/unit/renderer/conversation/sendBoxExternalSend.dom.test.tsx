import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    fs: {
      listAvailableSkills: { invoke: vi.fn().mockResolvedValue([]) },
      listWorkspaceFiles: { invoke: vi.fn().mockResolvedValue([]) },
    },
  },
}));

vi.mock('@/renderer/hooks/chat/useInputFocusRing', () => ({
  useInputFocusRing: () => ({
    activeBorderColor: 'var(--color-primary-6)',
    inactiveBorderColor: 'var(--color-border-2)',
    activeShadow: 'none',
  }),
}));

vi.mock('@/renderer/hooks/context/ConversationContext', () => ({
  useConversationContextSafe: () => ({ conversation_id: 'conv-1', type: 'acp' }),
}));

vi.mock('@/renderer/hooks/context/LayoutContext', () => ({
  useLayoutContext: () => ({ isMobile: false }),
}));

vi.mock('@/renderer/pages/conversation/Preview', () => ({
  usePreviewContext: () => ({
    setSendBoxHandler: vi.fn(),
    domSnippets: [],
    removeDomSnippet: vi.fn(),
    clearDomSnippets: vi.fn(),
  }),
}));

vi.mock('@/renderer/pages/conversation/Messages/hooks', () => ({
  useMessageList: () => [],
}));

vi.mock('@/renderer/hooks/file/useConversationExport', () => ({
  useConversationExport: () => ({
    isOpen: false,
    showMenu: false,
    step: 'menu',
    filename: '',
    pathPreview: '',
    menuItems: [],
    activeIndex: 0,
    loading: false,
    openExportFlow: vi.fn(),
    closeExportFlow: vi.fn(),
    handleKeyDown: vi.fn(),
    onSelectMenuItem: vi.fn(),
    setActiveIndex: vi.fn(),
    setFilename: vi.fn(),
    submitFilename: vi.fn(),
  }),
}));

vi.mock('@/renderer/components/chat/BtwOverlay/useBtwCommand', () => ({
  useBtwCommand: () => ({
    answer: '',
    question: '',
    isLoading: false,
    isOpen: false,
    ask: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

vi.mock('@/renderer/hooks/file/useDragUpload', () => ({
  useDragUpload: () => ({ isFileDragging: false, dragHandlers: {} }),
}));

vi.mock('@/renderer/hooks/file/usePasteService', () => ({
  usePasteService: () => ({ onPaste: vi.fn(), onFocus: vi.fn() }),
}));

vi.mock('@/renderer/hooks/file/useUploadState', () => ({
  useUploadState: () => ({ isUploading: false }),
}));

vi.mock('@/renderer/hooks/file/useAbortUploadsOnConversationChange', () => ({
  useAbortUploadsOnConversationChange: vi.fn(),
}));

vi.mock('@/renderer/components/chat/BtwOverlay', () => ({ default: () => null }));
vi.mock('@/renderer/components/chat/SpeechInputButton', () => ({ default: () => null }));
vi.mock('@/renderer/components/media/UploadProgressBar', () => ({ default: () => null }));

import SendBox from '@/renderer/components/chat/SendBox';
import { sendThroughSendBox } from '@/renderer/pages/conversation/Messages/question/askCard';
import { CHAT_SURFACE_CONTAINER_CLASS } from '@/renderer/pages/conversation/utils/chatSurfaceWidth';
import { emitter } from '@/renderer/utils/emitter';

type OnSend = (message: string) => Promise<void | false>;

const Box = ({ onSend, disabled }: { onSend: OnSend; disabled?: boolean }) => {
  const [value, setValue] = useState('a draft in progress');
  return <SendBox value={value} onChange={setValue} onSend={onSend} disabled={disabled} active={false} />;
};

/** One chat on screen: its messages (where a question card sits) and its send box. */
const Chat = ({ name, onSend, disabled }: { name: string; onSend: OnSend; disabled?: boolean }) => (
  <div className={CHAT_SURFACE_CONTAINER_CLASS}>
    <div data-testid={`messages-${name}`} />
    <Box onSend={onSend} disabled={disabled} />
  </div>
);

const draft = (): string => (screen.getByTestId('sendbox-input') as HTMLTextAreaElement).value;

afterEach(cleanup);

describe('a message sent for the user through the send box (an ask card’s answer)', () => {
  it('goes out through the box’s own send path and leaves the draft being typed alone', async () => {
    const onSend = vi.fn<OnSend>().mockResolvedValue(undefined);
    render(<Chat name='a' onSend={onSend} />);

    let outcome: string | undefined;
    await act(async () => {
      outcome = await sendThroughSendBox('conv-1', '【回答】\nA? → yes', screen.getByTestId('messages-a'));
    });

    expect(outcome).toBe('sent');
    expect(onSend).toHaveBeenCalledWith('【回答】\nA? → yes');
    expect(draft()).toBe('a draft in progress');
  });

  it('reports a send the box refused (the agent is busy, a group round is running)', async () => {
    const onSend = vi.fn<OnSend>().mockResolvedValue(false);
    render(<Chat name='a' onSend={onSend} />);

    let outcome: string | undefined;
    await act(async () => {
      outcome = await sendThroughSendBox('conv-1', 'answer', screen.getByTestId('messages-a'));
    });

    expect(outcome).toBe('refused');
  });

  it('reports a failed send instead of throwing', async () => {
    const onSend = vi.fn<OnSend>().mockRejectedValue(new Error('backend down'));
    render(<Chat name='a' onSend={onSend} />);

    let outcome: string | undefined;
    await act(async () => {
      outcome = await sendThroughSendBox('conv-1', 'answer');
    });

    expect(outcome).toBe('refused');
  });

  it('is not taken by the send box of another conversation, or by one that is switched off', async () => {
    const onSend = vi.fn<OnSend>().mockResolvedValue(undefined);
    const view = render(<Chat name='a' onSend={onSend} />);

    expect(await sendThroughSendBox('conv-2', 'answer')).toBe('unavailable');
    view.rerender(<Chat name='a' onSend={onSend} disabled />);
    expect(await sendThroughSendBox('conv-1', 'answer')).toBe('unavailable');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('is sent once, by the send box of the chat the card is in, when the conversation is on screen twice', async () => {
    const first = vi.fn<OnSend>().mockResolvedValue(undefined);
    const second = vi.fn<OnSend>().mockResolvedValue(undefined);
    render(
      <>
        <Chat name='a' onSend={first} />
        <Chat name='b' onSend={second} />
      </>
    );

    await act(async () => {
      await sendThroughSendBox('conv-1', 'answer', screen.getByTestId('messages-b'));
    });

    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it('falls back to any send box of the conversation when the card is outside every chat surface', async () => {
    const onSend = vi.fn<OnSend>().mockResolvedValue(undefined);
    render(
      <>
        <div data-testid='elsewhere' />
        <Chat name='a' onSend={onSend} />
      </>
    );

    await act(async () => {
      await sendThroughSendBox('conv-1', 'answer', screen.getByTestId('elsewhere'));
    });

    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('takes the cursor when asked to', async () => {
    render(<Chat name='a' onSend={vi.fn<OnSend>().mockResolvedValue(undefined)} />);
    const input = screen.getByTestId('sendbox-input');
    expect(input).not.toHaveFocus();

    act(() => {
      emitter.emit('sendbox.focus', { conversation_id: 'conv-2' });
    });
    expect(input).not.toHaveFocus();
    act(() => {
      emitter.emit('sendbox.focus', { conversation_id: 'conv-1', origin: screen.getByTestId('messages-a') });
    });
    await waitFor(() => expect(input).toHaveFocus());
  });
});
