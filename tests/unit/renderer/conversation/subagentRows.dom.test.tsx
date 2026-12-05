import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { IMessageToolCall, TMessage } from '@/common/chat/chatLib';
import MessageSubagentGroup from '@/renderer/pages/conversation/Messages/acp/MessageSubagentGroup';
import {
  clockSeconds,
  collectParentCallIds,
  describeSubagent,
  isSubagentLaunch,
  parentCallIdOf,
  subagentStatus,
  type SubagentRun,
} from '@/renderer/pages/conversation/Messages/acp/subagentRuns';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { num?: number; defaultValue?: string }) =>
      options?.num === undefined ? (options?.defaultValue ?? key) : `${key}:${options.num}`,
  }),
}));

vi.mock('@/common', () => ({
  ipcBridge: { database: { getConversationMessage: { invoke: vi.fn() } } },
}));

const call = (id: string, content: Record<string, unknown>, created_at = 1000): IMessageToolCall =>
  ({
    id: `m-${id}`,
    msg_id: `m-${id}`,
    conversation_id: 'conversation-1',
    type: 'tool_call',
    position: 'left',
    created_at,
    content: { call_id: id, name: id, args: {}, ...content },
  }) as unknown as IMessageToolCall;

const launch = (id: string, status: string, extra: Record<string, unknown> = {}, created_at = 1000): IMessageToolCall =>
  call(
    id,
    {
      name: `Task ${id}`,
      status,
      args: { description: `Task ${id}`, subagent_type: 'general-purpose', model: 'opus', prompt: `Do ${id}` },
      ...extra,
    },
    created_at
  );

const step = (id: string, parent: string, status = 'completed', created_at = 2000): IMessageToolCall =>
  call(id, { name: `Read ${id}.ts`, status, parent_call_id: parent, output: `out ${id}` }, created_at);

describe('subagentRuns', () => {
  it('recognises a launch by its arguments or by the steps that point at it', () => {
    const byArgs = launch('A', 'running');
    const byChildren = call('B', { name: 'spawn', status: 'running' });
    const child = step('b1', 'B');
    const plain = call('C', { name: 'Read x.ts', status: 'completed' });
    const list = [byArgs, byChildren, child, plain] as TMessage[];
    const parents = collectParentCallIds(list);

    expect([...parents]).toEqual(['B']);
    expect(parentCallIdOf(child)).toBe('B');
    expect(parentCallIdOf(plain)).toBeUndefined();
    expect(isSubagentLaunch(byArgs, parents)).toBe(true);
    expect(isSubagentLaunch(byChildren, parents)).toBe(true);
    expect(isSubagentLaunch(plain, parents)).toBe(false);
    expect(isSubagentLaunch(child, parents)).toBe(false);
  });

  it('treats a launch still marked running from before the last stop as stopped', () => {
    const run: SubagentRun = { key: 'A', launch: launch('A', 'running', {}, 1000), steps: [] };
    expect(subagentStatus(run, 0)).toBe('running');
    expect(subagentStatus(run, 1000)).toBe('canceled');
    expect(subagentStatus({ ...run, launch: launch('A', 'error') }, 0)).toBe('error');
    expect(subagentStatus({ ...run, launch: launch('A', 'completed') }, 5000)).toBe('completed');
  });

  it('reads the elapsed clock the backend appends to the description', () => {
    expect(clockSeconds('subagent a898921baece330e7 · 35:10')).toBe(2110);
    expect(clockSeconds('Build things · subagent ab12 · 1:02:03')).toBe(3723);
    expect(clockSeconds('subagent ab12')).toBeUndefined();
    expect(clockSeconds(undefined)).toBeUndefined();
  });

  it('describes a sub-agent and never shows the background launch notice as its answer', () => {
    const background: SubagentRun = {
      key: 'A',
      launch: launch('A', 'completed', {
        description: 'subagent a1 · 02:05',
        output: 'Async agent launched successfully. (internal metadata)',
      }),
      steps: [step('a1', 'A')],
    };
    expect(describeSubagent(background)).toEqual({
      name: 'Task A',
      agentType: 'general-purpose',
      model: 'opus',
      prompt: 'Do A',
      result: undefined,
      durationSeconds: 125,
    });

    const foreground: SubagentRun = {
      key: 'B',
      launch: launch('B', 'completed', { output: 'Final report' }, 1000),
      steps: [step('b1', 'B', 'completed', 4000), step('b2', 'B', 'completed', 31000)],
    };
    expect(describeSubagent(foreground)).toMatchObject({ result: 'Final report', durationSeconds: 30 });
  });
});

describe('MessageSubagentGroup', () => {
  const running: SubagentRun = {
    key: 'A',
    launch: launch('A', 'running', {}, Date.now() - 5000),
    steps: [step('a1', 'A'), step('a2', 'A', 'running')],
  };
  const finished: SubagentRun = {
    key: 'B',
    launch: launch('B', 'completed', { description: 'subagent b1 · 01:05', output: 'All done' }),
    steps: [step('b1', 'B')],
  };
  const failed: SubagentRun = { key: 'C', launch: launch('C', 'error'), steps: [] };

  it('shows one collapsed line per sub-agent: the current step while running, a summary once done', () => {
    render(<MessageSubagentGroup runs={[running, finished, failed]} stoppedAt={0} />);

    const rows = screen.getAllByTestId('subagent-row');
    expect(rows.map((row) => row.getAttribute('data-status'))).toEqual(['running', 'completed', 'error']);
    const labels = screen.getAllByTestId('subagent-row-header').map((header) => header.textContent ?? '');
    expect(labels[0]).toContain('conversation.subagent.label · Task A · Read a2.ts');
    expect(labels[1]).toBe('conversation.subagent.label · Task B · conversation.activity.steps:1 · 1m 5s');
    expect(labels[2]).toContain('Task C · conversation.subagent.failed');
    expect(screen.queryByTestId('subagent-row-body')).not.toBeInTheDocument();
  });

  it('expands one sub-agent to its task, its steps and its answer', () => {
    render(<MessageSubagentGroup runs={[running, finished]} stoppedAt={0} />);

    fireEvent.click(screen.getAllByTestId('subagent-row-header')[1]);

    const bodies = screen.getAllByTestId('subagent-row-body');
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toHaveTextContent('general-purpose · opus');
    expect(bodies[0]).toHaveTextContent('Do B');
    expect(bodies[0]).toHaveTextContent('Read b1.ts');
    expect(bodies[0]).toHaveTextContent('All done');
    expect(bodies[0]).not.toHaveTextContent('Read a1.ts');

    fireEvent.click(screen.getAllByTestId('subagent-row-header')[1]);
    expect(screen.queryByTestId('subagent-row-body')).not.toBeInTheDocument();
  });

  it('says so when a sub-agent has not taken a step yet, and shows a stopped one as stopped', () => {
    const fresh: SubagentRun = { key: 'D', launch: launch('D', 'running', {}, 500), steps: [] };
    const { rerender } = render(<MessageSubagentGroup runs={[fresh]} stoppedAt={0} />);
    expect(screen.getByTestId('subagent-row-header')).toHaveTextContent('conversation.subagent.starting');

    rerender(<MessageSubagentGroup runs={[fresh]} stoppedAt={600} />);
    expect(screen.getByTestId('subagent-row')).toHaveAttribute('data-status', 'canceled');
    expect(screen.getByTestId('subagent-row-header')).toHaveTextContent('conversation.subagent.stopped');

    fireEvent.click(screen.getByTestId('subagent-row-header'));
    expect(screen.getByTestId('subagent-row-body')).toHaveTextContent('conversation.subagent.noSteps');
  });
});
