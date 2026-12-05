import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ipcBridge } from '@/common';
import type { TMessage } from '@/common/chat/chatLib';
import type { ToolMessage } from '@/common/chat/normalizeToolCall';
import MessageToolGroupSummary, {
  type ActivityMessage,
} from '@/renderer/pages/conversation/Messages/components/MessageToolGroupSummary';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { num?: number }) => (options?.num === undefined ? key : `${key}:${options.num}`),
  }),
}));

const thinking = (id: string, subject: string, status: 'thinking' | 'done'): ActivityMessage =>
  ({
    id,
    msg_id: id,
    conversation_id: 'conversation-1',
    type: 'thinking',
    position: 'left',
    created_at: 1,
    content: { content: `${subject} details`, subject, status, duration: 3000 },
  }) as unknown as ActivityMessage;

const acpTool = (id: string, title: string, status: 'in_progress' | 'completed'): ActivityMessage =>
  ({
    id,
    conversation_id: 'conversation-1',
    type: 'acp_tool_call',
    created_at: 2,
    content: { update: { session_update: 'tool_call', tool_call_id: id, status, title, kind: 'search' } },
  }) as unknown as ActivityMessage;

vi.mock('@/common', () => ({
  ipcBridge: {
    database: {
      getConversationMessage: {
        invoke: vi.fn(),
      },
    },
  },
}));

describe('MessageToolGroupSummary', () => {
  it('loads full tool content when expanding a compact history item', async () => {
    const invoke = vi.mocked(ipcBridge.database.getConversationMessage.invoke);
    invoke.mockResolvedValue({
      id: 'message-1',
      conversation_id: 'conversation-1',
      type: 'acp_tool_call',
      content: {
        update: {
          session_update: 'tool_call',
          tool_call_id: 'tool-1',
          status: 'completed',
          title: 'rg',
          kind: 'search',
          raw_input: { pattern: 'needle', path: '.' },
          content: [{ type: 'content', content: { type: 'text', text: 'full output' } }],
        },
      },
    } as unknown as TMessage);

    render(
      <MessageToolGroupSummary
        messages={[
          {
            id: 'message-1',
            conversation_id: 'conversation-1',
            type: 'acp_tool_call',
            content: {
              _compact: {
                truncated: true,
                original_size: 90000,
                preview_chars: 4096,
              },
              update: {
                session_update: 'tool_call',
                tool_call_id: 'tool-1',
                status: 'completed',
                title: 'rg',
                kind: 'search',
                raw_input: { pattern: 'needle', path: '.' },
                content: [{ type: 'content', content: { type: 'text', text: 'preview' } }],
              },
            },
          } as unknown as ToolMessage,
        ]}
      />
    );

    fireEvent.click(screen.getByTestId('activity-summary-header'));
    fireEvent.click(screen.getByText('rg'));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith({
        conversation_id: 'conversation-1',
        message_id: 'message-1',
      });
    });
    expect(await screen.findByText('full output')).toBeInTheDocument();
  });

  it('shows only the latest step on one collapsed line while working', () => {
    render(
      <MessageToolGroupSummary
        messages={[thinking('think-1', 'Planning the change', 'done'), acpTool('tool-1', 'rg', 'in_progress')]}
      />
    );

    const header = screen.getByTestId('activity-summary-header');
    expect(header.textContent).toContain('rg');
    expect(header.textContent).not.toContain('Planning the change');
    expect(screen.queryByText('Planning the change details')).not.toBeInTheDocument();
  });

  it('summarizes finished thinking and steps and expands them in order on click', () => {
    render(
      <MessageToolGroupSummary
        messages={[thinking('think-1', 'Planning the change', 'done'), acpTool('tool-1', 'rg', 'completed')]}
      />
    );

    const header = screen.getByTestId('activity-summary-header');
    expect(header.textContent).toContain('conversation.activity.thoughtFor');
    expect(header.textContent).toContain('conversation.activity.steps:1');
    expect(screen.queryByText('rg')).not.toBeInTheDocument();

    fireEvent.click(header);

    expect(screen.getByText('rg')).toBeInTheDocument();
    expect(screen.getByText('Planning the change details')).toBeInTheDocument();
  });
});
