import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TMessage } from '@/common/chat/chatLib';
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { completed?: number; total?: number }) =>
      options?.total !== undefined ? `${key}:${options.completed}/${options.total}` : key,
  }),
}));
import PlanChecklist from '@/renderer/pages/conversation/PlanBar/PlanChecklist';
import { isPlanToolCall, planItemsFromMessage } from '@/renderer/pages/conversation/PlanBar/planEntries';

const base = { id: 'm', msg_id: 'm', conversation_id: 'c', position: 'left' as const, created_at: 1 };
const toolCall = (name: string, args: unknown) =>
  ({ ...base, type: 'tool_call', content: { call_id: 'x', name, args } }) as unknown as TMessage;

afterEach(() => cleanup());

describe('plan extraction', () => {
  it('reads plan_update calls from both CLIs and normalizes statuses', () => {
    expect(isPlanToolCall(toolCall('mcp__workbarn_project_memory__plan_update', {}))).toBe(true);
    expect(isPlanToolCall(toolCall('workbarn_project_memory.plan_update', {}))).toBe(true);
    expect(isPlanToolCall(toolCall('mcp__workbarn_project_memory__memory_remember', {}))).toBe(false);
    expect(
      planItemsFromMessage(
        toolCall('mcp__workbarn_project_memory__plan_update', {
          items: [
            { content: 'A', status: 'completed' },
            { title: 'B', status: 'running' },
            { step: 'C', status: 'weird' },
            { content: '   ', status: 'pending' },
          ],
        })
      )
    ).toEqual([
      { content: 'A', status: 'completed' },
      { content: 'B', status: 'in_progress' },
      { content: 'C', status: 'pending' },
    ]);
  });
  it('reads ACP raw input, string arguments and Codex plan updates', () => {
    const acp = {
      ...base,
      type: 'acp_tool_call',
      content: {
        update: {
          title: 'workbarn_project_memory/plan_update',
          rawInput: { items: [{ content: 'X', status: 'done' }] },
        },
      },
    } as unknown as TMessage;
    expect(planItemsFromMessage(acp)).toEqual([{ content: 'X', status: 'completed' }]);
    expect(
      planItemsFromMessage(
        toolCall('x__plan_update', JSON.stringify({ items: [{ content: 'Y', status: 'in_progress' }] }))
      )
    ).toEqual([{ content: 'Y', status: 'in_progress' }]);
    const plan = {
      ...base,
      type: 'plan',
      content: { entries: [{ content: 'Z', status: 'pending', priority: 'high' }] },
    } as unknown as TMessage;
    expect(planItemsFromMessage(plan)).toEqual([{ content: 'Z', status: 'pending' }]);
    expect(planItemsFromMessage(toolCall('Bash', { items: [{ content: 'no' }] }))).toBeNull();
    expect(planItemsFromMessage(toolCall('x__plan_update', { items: [] }))).toBeNull();
  });
});

describe('PlanChecklist', () => {
  const items = [
    { content: 'Read the code', status: 'completed' as const },
    { content: 'Change the UI', status: 'in_progress' as const },
    { content: 'Build and install', status: 'pending' as const },
  ];
  it('checks finished steps, spins the current one and counts progress', () => {
    render(<PlanChecklist items={items} live />);
    const rows = screen.getAllByRole('listitem');
    expect(rows.map((row) => row.getAttribute('data-status'))).toEqual(['completed', 'in_progress', 'pending']);
    expect(rows[1].querySelector('.arco-spin')).toBeTruthy();
    expect(screen.getByText('conversation.planBar.progress:1/3')).toBeTruthy();
  });
  it('stops spinning once the turn is over', () => {
    render(<PlanChecklist items={items} live={false} />);
    const rows = screen.getAllByRole('listitem');
    expect(rows[1].getAttribute('data-status')).toBe('pending');
    expect(rows[1].querySelector('.arco-spin')).toBeNull();
  });
});
