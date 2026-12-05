/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect } from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMessageAcpToolCall, TMessage } from '@/common/chat/chatLib';
import { WORKBARN_CONTEXT_END, WORKBARN_CONTEXT_START } from '@/common/platformTypes';
import {
  buildOptimisticUserMessage,
  findOptimisticUserMessage,
  mergeLoadedPageWithCurrent,
  MessageListProvider,
  settleOptimisticUserMessage,
  useAddOrUpdateMessage,
  useMessageList,
  useOptimisticUserMessage,
  useSettleStepsAfterTurn,
} from '@/renderer/pages/conversation/Messages/hooks';
import { ipcBridge } from '@/common';

const createImageToolCall = (id: string): IMessageAcpToolCall => ({
  id,
  msg_id: id,
  conversation_id: 'conv-1',
  type: 'acp_tool_call',
  content: {
    sessionId: 'sess-1',
    update: {
      sessionUpdate: 'tool_call_update',
      tool_call_id: id,
      status: 'completed',
      title: 'Image generation',
      kind: 'execute',
      rawOutput: {
        saved_path: `/Users/test/.codex/generated_images/session/${id}.png`,
        result: `iVBORw0KGgo${'A'.repeat(128 * 1024)}`,
      },
    },
  },
});

const existingTextMessage: TMessage = {
  id: 'text-1',
  msg_id: 'text-1',
  conversation_id: 'conv-1',
  type: 'text',
  position: 'left',
  content: {
    content: 'hello',
  },
};

const MessageListProbe: React.FC<{ message: TMessage; add?: boolean }> = ({ message, add = false }) => {
  const addOrUpdateMessage = useAddOrUpdateMessage();
  const messages = useMessageList();

  useEffect(() => {
    addOrUpdateMessage(message, add);
  }, [add, addOrUpdateMessage, message]);

  const acpMessage = messages.find((item): item is IMessageAcpToolCall => item.type === 'acp_tool_call');
  const rawOutput = acpMessage?.content.update.rawOutput;

  return (
    <div>
      <div data-testid='message-count'>{messages.length}</div>
      <div data-testid='last-message-type'>{messages.at(-1)?.type ?? ''}</div>
      <div data-testid='has-result'>{String(Boolean(rawOutput?.result))}</div>
      <div data-testid='image-path'>{rawOutput?.image?.path ?? ''}</div>
    </div>
  );
};

const renderMessageListProbe = (message: TMessage, options?: { add?: boolean; initial?: TMessage[] }) =>
  render(
    <MessageListProvider value={options?.initial ?? []}>
      <MessageListProbe message={message} add={options?.add} />
    </MessageListProvider>
  );

const flushNextMessageUpdate = () => {
  act(() => {
    vi.advanceTimersToNextTimer();
  });
};

describe('conversation message hooks ACP sanitization', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sanitizes an ACP image message inserted into an empty list', () => {
    renderMessageListProbe(createImageToolCall('ig_first_image'));

    flushNextMessageUpdate();

    expect(screen.getByTestId('message-count')).toHaveTextContent('1');
    expect(screen.getByTestId('has-result')).toHaveTextContent('false');
    expect(screen.getByTestId('image-path')).toHaveTextContent(
      '/Users/test/.codex/generated_images/session/ig_first_image.png'
    );
  });

  it('sanitizes an ACP image message without msg_id inserted into an empty list', () => {
    const message = createImageToolCall('ig_first_image_without_msg_id') as IMessageAcpToolCall & {
      msg_id?: string;
    };
    delete message.msg_id;

    renderMessageListProbe(message);

    flushNextMessageUpdate();

    expect(screen.getByTestId('message-count')).toHaveTextContent('1');
    expect(screen.getByTestId('has-result')).toHaveTextContent('false');
    expect(screen.getByTestId('image-path')).toHaveTextContent(
      '/Users/test/.codex/generated_images/session/ig_first_image_without_msg_id.png'
    );
  });

  it('sanitizes an ACP image message inserted with add=true', () => {
    renderMessageListProbe(createImageToolCall('ig_added_image'), {
      add: true,
      initial: [existingTextMessage],
    });

    flushNextMessageUpdate();

    expect(screen.getByTestId('message-count')).toHaveTextContent('2');
    expect(screen.getByTestId('has-result')).toHaveTextContent('false');
    expect(screen.getByTestId('image-path')).toHaveTextContent(
      '/Users/test/.codex/generated_images/session/ig_added_image.png'
    );
  });

  it('sanitizes a new ACP image message appended to a non-empty list', () => {
    renderMessageListProbe(createImageToolCall('ig_appended_image'), {
      initial: [existingTextMessage],
    });

    flushNextMessageUpdate();

    expect(screen.getByTestId('message-count')).toHaveTextContent('2');
    expect(screen.getByTestId('last-message-type')).toHaveTextContent('acp_tool_call');
    expect(screen.getByTestId('has-result')).toHaveTextContent('false');
    expect(screen.getByTestId('image-path')).toHaveTextContent(
      '/Users/test/.codex/generated_images/session/ig_appended_image.png'
    );
  });

  it('keeps non-ACP messages unchanged when inserted with add=true', () => {
    renderMessageListProbe(
      {
        ...existingTextMessage,
        id: 'text-2',
        msg_id: 'text-2',
        content: {
          content: 'world',
        },
      },
      {
        add: true,
        initial: [existingTextMessage],
      }
    );

    flushNextMessageUpdate();

    expect(screen.getByTestId('message-count')).toHaveTextContent('2');
    expect(screen.getByTestId('last-message-type')).toHaveTextContent('text');
    expect(screen.getByTestId('has-result')).toHaveTextContent('false');
  });
});

type OptimisticApi = ReturnType<typeof useOptimisticUserMessage> & {
  merge: ReturnType<typeof useAddOrUpdateMessage>;
};

const OptimisticProbe: React.FC<{ api: { current?: OptimisticApi } }> = ({ api }) => {
  api.current = { ...useOptimisticUserMessage(), merge: useAddOrUpdateMessage() };
  const messages = useMessageList();
  return (
    <ul>
      {messages.map((message) => (
        <li key={message.id} data-testid={`row-${message.position}`} data-msg-id={message.msg_id}>
          {message.type === 'text' ? message.content.content : message.type}
        </li>
      ))}
    </ul>
  );
};

const renderOptimisticProbe = (initial: TMessage[] = []) => {
  const api: { current?: OptimisticApi } = {};
  render(
    <MessageListProvider value={initial}>
      <OptimisticProbe api={api} />
    </MessageListProvider>
  );
  return api as { current: OptimisticApi };
};

/** The backend's copy of a sent user message, as `message.userCreated` delivers it. */
const echoOf = (content: string, msgId = 'server-1', createdAt = Date.now()): TMessage => ({
  id: msgId,
  msg_id: msgId,
  conversation_id: 'conv-1',
  type: 'text',
  position: 'right',
  created_at: createdAt,
  content: { content },
});

describe('optimistic user bubble', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows only what the user typed, immediately', () => {
    const api = renderOptimisticProbe();
    act(() => {
      api.current.show({
        conversation_id: 'conv-1',
        input: `hi\n\n${WORKBARN_CONTEXT_START}\nhidden\n${WORKBARN_CONTEXT_END}`,
      });
    });
    expect(screen.getAllByTestId('row-right')).toHaveLength(1);
    expect(screen.getByTestId('row-right').textContent).toBe('hi');
  });

  it('is taken over by the backend echo without a second bubble, even with appended blocks', () => {
    const api = renderOptimisticProbe();
    act(() => {
      api.current.show({
        conversation_id: 'conv-1',
        input: 'Hello there',
        files: [{ kind: 'local', path: 'D:/a.txt' }],
      });
    });
    act(() => {
      api.current.merge(echoOf('Hello there\n\n[[WORKBARN_FILES]]\nD:/a.txt\n[[WORKBARN_SESSIONS]]\nconv_x'));
    });
    flushNextMessageUpdate();
    const rows = screen.getAllByTestId('row-right');
    expect(rows).toHaveLength(1);
    expect(rows[0].getAttribute('data-msg-id')).toBe('server-1');
  });

  it('adopts the server id when the send resolves first, so the late echo is not added again', () => {
    const api = renderOptimisticProbe();
    let clientId = '';
    act(() => {
      clientId = api.current.show({ conversation_id: 'conv-1', input: 'Hello' });
      api.current.settle(clientId, 'server-1');
    });
    act(() => {
      // Text that would not match by content: only the adopted server id prevents the duplicate.
      api.current.merge(echoOf('Expanded: Hello'));
    });
    flushNextMessageUpdate();
    expect(screen.getAllByTestId('row-right')).toHaveLength(1);
    expect(screen.getByTestId('row-right').getAttribute('data-msg-id')).toBe('server-1');
  });

  it('is removed when the send fails', () => {
    const api = renderOptimisticProbe();
    act(() => {
      const clientId = api.current.show({ conversation_id: 'conv-1', input: 'Hello' });
      api.current.discard(clientId);
    });
    expect(screen.queryAllByTestId('row-right')).toHaveLength(0);
  });

  it('does not take over an unrelated user message', () => {
    const api = renderOptimisticProbe();
    act(() => {
      api.current.show({ conversation_id: 'conv-1', input: 'Hello' });
    });
    act(() => {
      api.current.merge(echoOf('Something else', 'server-2'));
    });
    flushNextMessageUpdate();
    expect(screen.getAllByTestId('row-right')).toHaveLength(2);
  });
});

describe('optimistic bubble and history reloads', () => {
  it('drops the local bubble when the reloaded page already has its persisted copy', () => {
    const local = buildOptimisticUserMessage({ conversation_id: 'conv-1', input: 'Hello' });
    const merged = mergeLoadedPageWithCurrent('conv-1', [echoOf('Hello', 'server-1', Date.now() + 10)], [local]);
    expect(merged.map((message) => message.msg_id)).toEqual(['server-1']);
  });

  it('keeps the local bubble when only an older message with the same text is in history', () => {
    const local = buildOptimisticUserMessage({ conversation_id: 'conv-1', input: 'ok' });
    const older = echoOf('ok', 'server-old', Date.now() - 60_000);
    const merged = mergeLoadedPageWithCurrent('conv-1', [older], [local]);
    expect(merged.map((message) => message.msg_id)).toEqual(['server-old', local.msg_id]);
  });

  it('matches an echo by text only when the bubble is a local, unsent one', () => {
    const local = buildOptimisticUserMessage({ conversation_id: 'conv-1', input: 'Hello' });
    expect(findOptimisticUserMessage([local], echoOf('Hello'))).toBe(0);
    expect(findOptimisticUserMessage([{ ...local, msg_id: 'server-0' }], echoOf('Hello'))).toBe(-1);
    expect(settleOptimisticUserMessage([local], local.msg_id ?? '', 'server-9')[0].msg_id).toBe('server-9');
  });
});

describe('settling steps after the turn ends', () => {
  const step = (status: string): TMessage =>
    ({
      id: 'exec-1',
      msg_id: 'exec-1',
      conversation_id: 'conv-1',
      type: 'tool_call',
      position: 'left',
      content: { call_id: 'exec-1', name: 'Run Get-Item', status },
    }) as unknown as TMessage;

  const SettleProbe: React.FC<{ processing: boolean }> = ({ processing }) => {
    const messages = useMessageList();
    useSettleStepsAfterTurn('conv-1', processing, messages);
    const status = (messages[0]?.content as { status?: string } | undefined)?.status ?? '';
    return <div data-testid='step-status'>{status}</div>;
  };

  const renderSettle = (processing: boolean) =>
    render(
      <MessageListProvider value={[step('running')]}>
        <SettleProbe processing={processing} />
      </MessageListProvider>
    );

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('replaces a step still shown as running with the stored, finished row', async () => {
    const invoke = vi.spyOn(ipcBridge.database.getConversationMessage, 'invoke').mockResolvedValue(step('completed'));
    renderSettle(false);

    expect(await screen.findByText('completed')).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith({ conversation_id: 'conv-1', message_id: 'exec-1' });
  });

  it('keeps showing a step as running when the backend still reports it running', async () => {
    const invoke = vi.spyOn(ipcBridge.database.getConversationMessage, 'invoke').mockResolvedValue(step('running'));
    renderSettle(false);

    await act(async () => {
      await Promise.resolve();
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('step-status').textContent).toBe('running');
  });

  it('does not re-read steps while the turn is still running', () => {
    const invoke = vi.spyOn(ipcBridge.database.getConversationMessage, 'invoke');
    renderSettle(true);

    expect(invoke).not.toHaveBeenCalled();
    expect(screen.getByTestId('step-status').textContent).toBe('running');
  });
});
