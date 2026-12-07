import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TMessage } from '@/common/chat/chatLib';
import type { AutoTasksView } from '@/common/platformTypes';
const autoListeners = vi.hoisted(() => new Set<(view: AutoTasksView) => void>());
vi.mock('@/common', () => ({
  ipcBridge: {
    autoTasks: {
      changed: {
        on: (listener: (view: AutoTasksView) => void) => {
          autoListeners.add(listener);
          return () => autoListeners.delete(listener);
        },
      },
    },
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { completed?: number; total?: number }) =>
      options?.total !== undefined ? `${key}:${options.completed}/${options.total}` : key,
  }),
}));
import PlanChecklist from '@/renderer/pages/conversation/PlanBar/PlanChecklist';
import { isPlanToolCall, planItemsFromMessage } from '@/renderer/pages/conversation/PlanBar/planEntries';
import AutoTaskCard from '@/renderer/pages/conversation/PlanBar/AutoTaskCard';
import { formatElapsed } from '@/renderer/pages/conversation/PlanBar/useAutoTasks';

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

describe('Auto task progress card', () => {
  const task = (id: string, state: AutoTasksView['tasks'][number]['state'], extra = {}) => ({
    id,
    title: `Task ${id}`,
    brand: 'codex' as const,
    model: 'gpt-6.2-sol',
    kind: 'other' as const,
    state,
    createdAt: 1,
    startedAt: Date.now() - 65_000,
    ...extra,
  });
  afterEach(() => {
    autoListeners.clear();
    delete window.workbarnAPI;
  });

  it('shows the running tasks, expands to an answer and folds when all are finished', async () => {
    const request = vi.fn(async () => ({
      rootId: 'root',
      tasks: [task('a', 'running'), task('b', 'done', { result: 'The answer of b', endedAt: Date.now() })],
    }));
    window.workbarnAPI = { request };
    render(<AutoTaskCard rootId='root' />);
    expect(await screen.findByText('conversation.autoTasks.inProgress')).toBeTruthy();
    expect(request).toHaveBeenCalledWith('autoTasks', { rootId: 'root' });
    const rows = screen.getAllByTestId('auto-task-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('codex · gpt-6.2-sol');
    expect(rows[0].textContent).toContain('conversation.autoTasks.state.running');
    expect(rows[0].textContent).toMatch(/1:0\d/);
    fireEvent.click(screen.getByText('Task b'));
    expect(await screen.findByText('The answer of b')).toBeTruthy();
    // Another conversation's tasks are not shown; this one's last task ends and the card folds.
    act(() => {
      for (const listener of autoListeners) listener({ rootId: 'other', tasks: [] });
      for (const listener of autoListeners)
        listener({ rootId: 'root', tasks: [task('a', 'done', { endedAt: Date.now() }), task('b', 'done')] });
    });
    expect(screen.getByText('conversation.autoTasks.finished')).toBeTruthy();
    expect(screen.queryAllByTestId('auto-task-row')).toHaveLength(0);
  });

  it('asks the user on the card: "Allow merge" / "Don’t merge" go to the main process', async () => {
    const waiting = task('w', 'waiting_user', {
      kind: 'code',
      endedAt: Date.now(),
      pending: { kind: 'review_changes', reasons: ['security', 'untested'], findings: 'The token never expires' },
    });
    const request = vi.fn(async (action: string) =>
      action === 'autoTasks' ? { rootId: 'root', tasks: [task('d', 'done', { endedAt: Date.now() }), waiting] } : {}
    );
    window.workbarnAPI = { request };
    render(<AutoTaskCard rootId='root' />);
    // Nothing runs, but a decision is open: the card stays open and says so.
    expect(await screen.findByText('conversation.autoTasks.waitingDecision')).toBeTruthy();
    const decision = screen.getByTestId('auto-task-decision');
    expect(decision.textContent).toContain('conversation.autoTasks.decision.reviewChanges');
    expect(decision.textContent).toContain('The token never expires');
    fireEvent.click(screen.getByText('conversation.autoTasks.decision.allow'));
    expect(request).toHaveBeenCalledWith('autoTaskDecision', { id: 'w', decision: 'allow' });
    await act(async () => {});
    fireEvent.click(screen.getByText('conversation.autoTasks.decision.decline'));
    expect(request).toHaveBeenCalledWith('autoTaskDecision', { id: 'w', decision: 'decline' });
    await act(async () => {});
    // Once the task is merged the decision disappears.
    act(() => {
      for (const listener of autoListeners)
        listener({ rootId: 'root', tasks: [{ ...waiting, state: 'merged', pending: undefined }] });
    });
    expect(screen.queryByTestId('auto-task-decision')).toBeNull();
  });

  it('shows why a decision could not be applied', async () => {
    const waiting = task('w', 'waiting_user', { pending: { kind: 'needs_user', reasons: ['erp'] } });
    const request = vi.fn(async (action: string) => {
      if (action === 'autoTasks') return { rootId: 'root', tasks: [waiting] };
      throw new Error('Task w does not wait for a decision.');
    });
    window.workbarnAPI = { request };
    render(<AutoTaskCard rootId='root' />);
    fireEvent.click(await screen.findByText('conversation.autoTasks.decision.allow'));
    expect(await screen.findByText('conversation.autoTasks.decision.failed')).toBeTruthy();
    expect(screen.getByTestId('auto-task-decision').textContent).toContain('conversation.autoTasks.decision.needsUser');
  });

  it('renders nothing without tasks or outside the desktop', () => {
    const { container } = render(<AutoTaskCard rootId='root' />);
    expect(container.innerHTML).toBe('');
  });

  it('formats elapsed time', () => {
    expect(formatElapsed(65_000)).toBe('1:05');
    expect(formatElapsed(3_725_000)).toBe('1:02:05');
    expect(formatElapsed(-1)).toBe('0:00');
  });
});
