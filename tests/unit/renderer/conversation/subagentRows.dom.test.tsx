import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMessageThinking, IMessageToolCall, TMessage } from '@/common/chat/chatLib';
import type { AutoTaskView, TurnSetting } from '@/common/platformTypes';
import { MessageListProvider } from '@/renderer/pages/conversation/Messages/hooks';
import { useBackgroundSteps } from '@/renderer/pages/conversation/platforms/acp/useBackgroundSteps';
import { latestUserRequest, workerSteps } from '@/renderer/pages/conversation/platforms/acp/useBusySend';
import type { AcpConfigOptionDto } from '@/common/types/platform/acpTypes';
import MessageToolGroupSummary from '@/renderer/pages/conversation/Messages/components/MessageToolGroupSummary';
import {
  autoMismatch,
  choiceLabel,
  combineSettings,
  foreignModel,
  formatSetting,
  noteAutoPick,
  settingAt,
  settingFromExtra,
  settingFromOptions,
  takeAutoPick,
  thinkingBrief,
  trustedSetting,
} from '@/renderer/pages/conversation/Messages/acp/turnSettings';
import {
  resetTurnStore,
  useLatestTurnSetting,
  useTurnRecorder,
  useTurnSettings,
} from '@/renderer/pages/conversation/Messages/acp/useTurnSettings';
import BackgroundStepList from '@/renderer/components/layout/Navigation/BackgroundActivity/BackgroundStepList';
import {
  autoRequestOf,
  noteLatestAutoDecision,
  runAutoTurn,
  useLatestAutoDecision,
} from '@/renderer/components/agentThread/autoAgent';
import AutoReasonTag, { latestDecisionText } from '@/renderer/components/agentThread/AutoReasonTag';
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

const conversationGet = vi.hoisted(() => vi.fn());
vi.mock('@/common', () => ({
  ipcBridge: {
    database: { getConversationMessage: { invoke: vi.fn() } },
    conversation: { get: { invoke: conversationGet } },
  },
}));

const liveOptions = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock('@/renderer/hooks/agent/useAcpConfigOptions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/renderer/hooks/agent/useAcpConfigOptions')>()),
  getLatestConfigOptions: () => liveOptions.value,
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
    const labels = screen
      .getAllByTestId('subagent-row-header')
      .map((header) => header.querySelector('.tool-group-summary__label')?.textContent ?? '');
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

const OPTIONS = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    current_value: 'default',
    options: [
      { value: 'default', name: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
      { value: 'sonnet', name: 'Sonnet 5.5', description: 'Fast' },
    ],
  },
  {
    id: 'reasoning_effort',
    name: 'Effort',
    category: 'thought_level',
    type: 'select',
    current_value: 'high',
    options: [
      { value: 'low', name: 'low' },
      { value: 'high', name: 'high' },
    ],
  },
] as unknown as AcpConfigOptionDto[];

const turn = (patch: Partial<TurnSetting>): TurnSetting => ({
  at: 1000,
  backend: 'claude',
  model: 'default',
  modelLabel: 'Opus 5.5',
  effort: 'high',
  effortLabel: 'high',
  source: 'agent',
  ...patch,
});

const thinking = (content: string, subject?: string, status: 'thinking' | 'done' = 'done'): IMessageThinking =>
  ({
    id: `t-${content}`,
    msg_id: `t-${content}`,
    conversation_id: 'conversation-1',
    type: 'thinking',
    position: 'left',
    created_at: 2000,
    content: { content, subject, status, duration: 2000 },
  }) as unknown as IMessageThinking;

describe('turn settings', () => {
  it('reads the model and effort the agent reports, naming the model behind "Default"', () => {
    expect(settingFromOptions(OPTIONS, 5, 'claude')).toEqual({
      at: 5,
      backend: 'claude',
      model: 'default',
      modelLabel: 'Opus 5.5',
      effort: 'high',
      effortLabel: 'high',
      source: 'agent',
    });
    expect(settingFromOptions([], 5)).toBeNull();
    expect(choiceLabel({ value: 'sonnet', name: 'Sonnet 5.5', description: 'Fast · cheap' }, 'sonnet')).toBe(
      'Sonnet 5.5'
    );
    expect(choiceLabel(undefined, 'gpt-6.2-sol')).toBe('gpt-6.2-sol');
    expect(settingFromExtra({ current_model_id: 'opus', thought_level: 'low', backend: 'claude' }, 9)).toEqual({
      at: 9,
      backend: 'claude',
      model: 'opus',
      effort: 'low',
      source: 'stored',
    });
    expect(formatSetting(turn({}))).toBe('Opus 5.5 · high');
  });

  it('knows which models belong to the other brand', () => {
    expect(foreignModel('claude', 'gpt-6.1-sol')).toBe(true);
    expect(foreignModel('claude', 'default')).toBe(false);
    expect(foreignModel('claude', 'opus')).toBe(false);
    expect(foreignModel('codex', 'claude-opus-5-5')).toBe(true);
    expect(foreignModel('codex', 'gpt-6.1-sol')).toBe(false);
    expect(foreignModel('gemini', 'gpt-6.1-sol')).toBe(false);
    expect(foreignModel(undefined, 'gpt-6.1-sol')).toBe(false);
    expect(trustedSetting(turn({ model: 'gpt-6.2-sol' }))).toBe(false);
    expect(trustedSetting(turn({}))).toBe(true);
    expect(settingFromExtra({ backend: 'claude', current_model_id: 'gpt-6.1-sol', thought_level: 'high' }, 9)).toEqual({
      at: 9,
      backend: 'claude',
      model: undefined,
      effort: 'high',
      source: 'stored',
    });
  });

  it('finds the turn a row belongs to', () => {
    const turns = [turn({ at: 10_000 }), turn({ at: 20_000, model: 'sonnet' })];
    expect(settingAt(turns, 5000)).toBeUndefined();
    expect(settingAt(turns, 15_000)?.at).toBe(10_000);
    // A step logged a moment before its turn's record still belongs to that turn.
    expect(settingAt(turns, 18_000)?.at).toBe(20_000);
    expect(settingAt(turns, 90_000)?.model).toBe('sonnet');
  });

  it('names what Auto chose only when the turn did not start with it', () => {
    expect(autoMismatch(turn({}))).toBeUndefined();
    expect(autoMismatch(turn({ auto: { backend: 'claude', model: 'default', effort: 'high', reason: '' } }))).toBe(
      undefined
    );
    expect(autoMismatch(turn({ auto: { backend: 'claude', reason: 'short' } }))).toBeUndefined();
    expect(autoMismatch(turn({ auto: { backend: 'claude', model: 'sonnet', effort: 'low', reason: '' } }))).toBe(
      'sonnet · low'
    );
    expect(autoMismatch(turn({ auto: { backend: 'codex', model: 'gpt-6.2-sol', reason: '' } }))).toBe(
      'codex · gpt-6.2-sol'
    );
  });

  it('hands an Auto choice to the turn it was made for, once', () => {
    noteAutoPick({ backend: 'claude', model: 'sonnet', reason: 'a', at: 1000, conversationId: 'part-1', rootId: 'r' });
    noteAutoPick({ backend: 'codex', model: 'gpt', reason: 'b', at: 1000, rootId: 'r' });
    expect(takeAutoPick('part-2', 'other-root', 'codex', 2000)).toBeUndefined();
    expect(takeAutoPick('part-2', 'r', 'codex', 2000)?.reason).toBe('b');
    expect(takeAutoPick('part-1', 'r', 'claude', 10 * 60 * 1000)).toBeUndefined();
    expect(takeAutoPick('part-1', 'r', 'claude', 2000)?.reason).toBe('a');
    expect(takeAutoPick('part-1', 'r', 'claude', 2000)).toBeUndefined();
  });

  it('gives a short line on what a thinking step is about', () => {
    expect(thinkingBrief(thinking('ignored', 'Checking the cost light'))).toBe('Checking the cost light');
    expect(thinkingBrief(thinking('\n**Now the cost yellow light.** Read it\nmore'))).toBe(
      'Now the cost yellow light. Read it'
    );
    expect(thinkingBrief(thinking('x'.repeat(60)))).toBe(`${'x'.repeat(40)}…`);
    expect(thinkingBrief(thinking(''))).toBe('');
  });
});

describe('model and effort on the rows', () => {
  it('shows the turn settings and the short task on the step line, and warns when Auto was not followed', () => {
    const { rerender } = render(
      <MessageToolGroupSummary messages={[thinking('Reading the report')]} setting={turn({})} />
    );
    expect(screen.getByTestId('activity-summary-header')).toHaveTextContent('Reading the report');
    expect(screen.getByTestId('turn-setting-tag')).toHaveTextContent('Opus 5.5 · high');
    expect(screen.getByTestId('turn-setting-tag')).not.toHaveClass('tool-group-summary__setting--warning');

    rerender(
      <MessageToolGroupSummary
        messages={[thinking('Reading the report')]}
        setting={turn({ auto: { backend: 'claude', model: 'sonnet', effort: 'low', reason: 'small job' } })}
      />
    );
    expect(screen.getByTestId('turn-setting-tag')).toHaveTextContent('Auto · Opus 5.5 · high');
    expect(screen.getByTestId('turn-setting-tag')).toHaveClass('tool-group-summary__setting--warning');

    rerender(<MessageToolGroupSummary messages={[thinking('Reading the report')]} />);
    expect(screen.queryByTestId('turn-setting-tag')).not.toBeInTheDocument();
  });

  it('shows what a sub-agent runs with: its own settings, else the parent turn, else its type default', () => {
    const own: SubagentRun = {
      key: 'E',
      launch: call('E', {
        status: 'completed',
        args: { description: 'Own', subagent_type: 'general-purpose', model: 'sonnet', effort: 'low' },
      }),
      steps: [],
    };
    const inherited: SubagentRun = {
      key: 'F',
      launch: call('F', { status: 'completed', args: { description: 'Inherited', subagent_type: 'general-purpose' } }),
      steps: [],
    };
    const typed: SubagentRun = {
      key: 'G',
      launch: call('G', { status: 'completed', args: { description: 'Typed', subagent_type: 'Explore' } }),
      steps: [],
    };
    render(<MessageSubagentGroup runs={[own, inherited, typed]} stoppedAt={0} parent={turn({})} />);
    expect(screen.getAllByTestId('turn-setting-tag').map((tag) => tag.textContent)).toEqual([
      'sonnet · low',
      'Opus 5.5 · high · conversation.turnSetting.inherited',
      'conversation.turnSetting.typeDefault · high · conversation.turnSetting.inherited',
    ]);
  });
});

describe('useTurnSettings', () => {
  const request = vi.fn();
  const user = (created_at: number): TMessage =>
    ({ id: `u${created_at}`, type: 'text', position: 'right', created_at, content: { content: 'hi' } }) as TMessage;

  beforeEach(() => {
    resetTurnStore();
    request.mockReset();
    request.mockImplementation(async (action: string) => (action === 'turnSettings' ? [] : null));
    (window as unknown as { workbarnAPI: unknown }).workbarnAPI = { request };
    conversationGet.mockResolvedValue({ extra: { backend: 'claude', workbarn_thread: 'root-1' } });
    liveOptions.value = OPTIONS;
  });
  afterEach(() => {
    delete (window as unknown as { workbarnAPI?: unknown }).workbarnAPI;
  });

  it('records the settings and the Auto choice when a turn starts, and finds them for its rows', async () => {
    const list = [user(Date.now() - 60_000)];
    const { result, rerender } = renderHook(
      ({ processing }: { processing: boolean }) => useTurnSettings('part-1', processing, list),
      { initialProps: { processing: false } }
    );
    await waitFor(() => expect(conversationGet).toHaveBeenCalled());
    await act(async () => {});
    noteAutoPick({
      backend: 'claude',
      model: 'default',
      effort: 'high',
      reason: 'brain',
      at: Date.now(),
      rootId: 'root-1',
    });
    rerender({ processing: true });

    await waitFor(() => expect(request).toHaveBeenCalledWith('turnSettingsNote', expect.anything()));
    const entry = request.mock.calls.find(([action]) => action === 'turnSettingsNote')?.[1].entry as TurnSetting;
    expect(entry).toMatchObject({
      model: 'default',
      modelLabel: 'Opus 5.5',
      effort: 'high',
      source: 'agent',
      auto: { backend: 'claude', reason: 'brain' },
    });
    expect(result.current.settingFor(Date.now() + 1000)).toMatchObject({
      modelLabel: 'Opus 5.5',
      auto: { reason: 'brain' },
    });
  });

  it('never labels a Claude turn with the Codex model of another part of its thread', async () => {
    // What a sibling Codex part reports: its model, no effort yet.
    liveOptions.value = [
      {
        id: 'model',
        category: 'model',
        option_type: 'select',
        current_value: 'gpt-6.1-sol',
        options: [{ value: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' }],
      } as AcpConfigOptionDto,
    ];
    conversationGet.mockResolvedValue({
      extra: { backend: 'claude', workbarn_thread: 'root-1', current_model_id: 'default', thought_level: 'high' },
    });
    const { rerender } = renderHook(
      ({ processing }: { processing: boolean }) => useTurnSettings('part-9', processing, []),
      { initialProps: { processing: false } }
    );
    await waitFor(() => expect(conversationGet).toHaveBeenCalled());
    await act(async () => {});
    rerender({ processing: true });
    await waitFor(() => expect(request).toHaveBeenCalledWith('turnSettingsNote', expect.anything()));
    const entry = request.mock.calls.find(([action]) => action === 'turnSettingsNote')?.[1].entry as TurnSetting;
    expect(entry).toMatchObject({ backend: 'claude', model: 'default', effort: 'high', source: 'stored' });
    expect(entry.modelLabel).toBeUndefined();
  });

  it('hides records saved earlier with another brand model', async () => {
    const now = Date.now();
    request.mockImplementation(async (action: string) =>
      action === 'turnSettings'
        ? [
            turn({ at: now - 20_000 }),
            turn({ at: now - 10_000, model: 'gpt-6.1-sol', modelLabel: 'GPT-6.1-Sol', source: 'stored' }),
          ]
        : null
    );
    const list = [user(now - 20_000), user(now - 10_000), user(now)];
    const { result } = renderHook(() => useTurnSettings('part-10', false, list));
    await waitFor(() => expect(result.current.settingFor(now - 19_000)?.modelLabel).toBe('Opus 5.5'));
    expect(result.current.settingFor(now - 9000)).toBeUndefined();
  });

  it('shows nothing for an older turn without a record, and the current settings for the newest one', async () => {
    const list = [user(1000), user(50_000)];
    const { result } = renderHook(() => useTurnSettings('part-2', false, list));
    await waitFor(() => expect(conversationGet).toHaveBeenCalled());
    await act(async () => {});
    expect(result.current.settingFor(2000)).toBeUndefined();
    expect(result.current.settingFor(60_000)).toMatchObject({ model: 'default', source: 'agent' });

    liveOptions.value = undefined;
    expect(result.current.settingFor(60_000)).toBeUndefined();
  });

  it('records a turn once when both the message list and the send box watch the conversation', async () => {
    const list = [user(Date.now() - 60_000)];
    const { rerender } = renderHook(
      ({ processing }: { processing: boolean }) => {
        useTurnRecorder('part-3', processing);
        return useTurnSettings('part-3', processing, list);
      },
      { initialProps: { processing: false } }
    );
    await waitFor(() => expect(conversationGet).toHaveBeenCalled());
    await act(async () => {});
    rerender({ processing: true });
    await waitFor(() => expect(request).toHaveBeenCalledWith('turnSettingsNote', expect.anything()));
    await act(async () => {});
    expect(request.mock.calls.filter(([action]) => action === 'turnSettingsNote')).toHaveLength(1);
  });

  it('reads the stored settings again when a turn starts, and takes the agent ones once it reports them', async () => {
    // Loaded while a worker still carried the model of the brand it switched away from; corrected later.
    conversationGet.mockResolvedValueOnce({ extra: { backend: 'claude', current_model_id: 'gpt-6.2-sol' } });
    conversationGet.mockResolvedValue({ extra: { backend: 'claude', current_model_id: 'opus', thought_level: 'low' } });
    liveOptions.value = undefined;
    const notes = (): TurnSetting[] =>
      request.mock.calls.filter(([action]) => action === 'turnSettingsNote').map(([, payload]) => payload.entry);
    const { rerender } = renderHook(
      ({ processing }: { processing: boolean }) => useTurnRecorder('worker-1', processing),
      {
        initialProps: { processing: false },
      }
    );
    await waitFor(() => expect(conversationGet).toHaveBeenCalledWith({ id: 'worker-1' }));
    await act(async () => {});
    rerender({ processing: true });
    await waitFor(() => expect(notes()).toHaveLength(1));
    expect(notes()[0]).toMatchObject({ model: 'opus', effort: 'low', source: 'stored' });

    liveOptions.value = OPTIONS;
    rerender({ processing: false });
    await waitFor(() => expect(notes()).toHaveLength(2));
    expect(notes()[1]).toMatchObject({ at: notes()[0].at, model: 'default', modelLabel: 'Opus 5.5', source: 'agent' });
  });

  it('gives the newest turn to what runs now, and the sub-agent line above the send box shows it', async () => {
    request.mockImplementation(async (action: string) =>
      action === 'turnSettings'
        ? [{ at: 5000, model: 'gpt-6.1-sol', modelLabel: 'GPT-6.1-Sol', effort: 'xhigh', source: 'agent' }]
        : null
    );
    const { result } = renderHook(() => useLatestTurnSetting('part-4'));
    await waitFor(() => expect(result.current?.modelLabel).toBe('GPT-6.1-Sol'));

    const steps = [
      {
        key: 'S1',
        kind: 'subagent' as const,
        title: 'Check the margin',
        agentType: 'general-purpose',
        startedAt: Date.now() - 1000,
        detached: false,
      },
      {
        key: 'S2',
        kind: 'subagent' as const,
        title: 'Search',
        agentType: 'Explore',
        model: 'haiku',
        startedAt: Date.now() - 1000,
        detached: false,
      },
      { key: 'C1', kind: 'command' as const, title: 'Build', startedAt: Date.now(), detached: true },
    ];
    render(<BackgroundStepList steps={steps} conversationId='part-4' />);
    await waitFor(() =>
      expect(screen.getAllByTestId('turn-setting-tag').map((tag) => tag.textContent)).toEqual([
        'GPT-6.1-Sol · xhigh · conversation.turnSetting.inherited',
        'haiku · xhigh · conversation.turnSetting.inherited',
      ])
    );
  });

  it('lists the main agent first while it answers, with the model and effort of its turn', async () => {
    request.mockImplementation(async (action: string) =>
      action === 'turnSettings'
        ? [{ at: 5000, model: 'default', modelLabel: 'Opus 5.5', effort: 'high', source: 'agent' }]
        : null
    );
    render(<BackgroundStepList steps={[]} conversationId='part-5' main='Claude Code' />);
    expect(screen.getByTestId('background-main-agent')).toHaveTextContent(
      'conversation.backgroundActivity.mainAgent · Claude Code'
    );
    await waitFor(() => expect(screen.getByTestId('turn-setting-tag')).toHaveTextContent('Opus 5.5 · high'));
  });

  it('shows no setting on background lines when the conversation is not given', () => {
    render(
      <BackgroundStepList
        steps={[
          { key: 'S1', kind: 'subagent', title: 'Check', agentType: 'general-purpose', startedAt: 1, detached: false },
        ]}
      />
    );
    expect(screen.queryByTestId('turn-setting-tag')).not.toBeInTheDocument();
  });
});

describe('Auto routing request', () => {
  it('asks Auto with the model and effort the agent reports, not the stored ones manual switches leave stale', () => {
    const part = {
      id: 'part-1',
      backend: 'claude',
      conversation: { extra: { current_model_id: 'opus', thought_level: 'low' } },
    } as never;
    liveOptions.value = OPTIONS;
    expect(autoRequestOf('root', part, 'hi', [])).toMatchObject({ model: 'default', effort: 'high' });
    liveOptions.value = undefined;
    expect(autoRequestOf('root', part, 'hi', [])).toMatchObject({ model: 'opus', effort: 'low' });
  });
});

describe('useTurnSettings outside a conversation', () => {
  it('shows nothing and does not fail when the list has no conversation', () => {
    const { result } = renderHook(() => useTurnSettings(undefined, true, []));
    expect(result.current.settingFor(1000)).toBeUndefined();
  });
});

describe('combineSettings', () => {
  it('fills what the agent leaves out from the stored settings and says so', () => {
    const live = turn({ effort: undefined, effortLabel: undefined, model: 'gpt-6.1-sol', modelLabel: 'GPT-6.1-Sol' });
    const stored = settingFromExtra({ current_model_id: 'gpt-6.1-sol', thought_level: 'high' }, 1000);
    expect(combineSettings(live, stored)).toMatchObject({
      modelLabel: 'GPT-6.1-Sol',
      effort: 'high',
      source: 'stored',
    });
    expect(combineSettings(turn({}), stored)).toMatchObject({ effort: 'high', source: 'agent' });
    expect(combineSettings(null, stored)).toBe(stored);
    expect(combineSettings(turn({}), null)?.source).toBe('agent');
  });
});

describe('the latest Auto decision', () => {
  const words = (key: string, options?: Record<string, unknown>): string =>
    options ? `${key}:${JSON.stringify(options)}` : key;

  it('says what Auto chose and why, or that it could not choose and why not', () => {
    const t = words as never;
    expect(
      latestDecisionText(
        { backend: 'codex', model: 'gpt-6.1-sol', effort: 'medium', reason: 'x', ruleHit: 'image', at: 1 },
        t
      )
    ).toBe(
      'conversation.auto.latest.chose:{"choice":"codex · gpt-6.1-sol · medium","reason":"conversation.auto.rule.image"}'
    );
    expect(latestDecisionText({ backend: 'claude', reason: 'k', ruleHit: 'short', at: 1 }, t)).toContain(
      'conversation.auto.rule.short'
    );
    expect(
      latestDecisionText({ backend: 'claude', reason: 'Command timed out: claude.exe', ruleHit: 'fallback', at: 1 }, t)
    ).toBe('conversation.auto.latest.fallback:{"why":"conversation.auto.why.timeout"}');
    expect(latestDecisionText({ backend: 'claude', reason: '', ruleHit: 'fallback', at: 1 }, t)).toContain(
      'conversation.auto.why.noAnswer'
    );
  });

  it('remembers a message Auto could not decide on, and the tag turns to a warning', async () => {
    delete (window as unknown as { workbarnAPI?: unknown }).workbarnAPI;
    const part = { id: 'root-7', name: 'Claude Code', backend: 'claude', conversation: { extra: {} } } as never;
    const handOff = vi.fn();
    expect(await runAutoTurn({ rootId: 'root-7', part, agents: [], input: 'hi', files: [], handOff })).toBe(false);
    const { result } = renderHook(() => useLatestAutoDecision('root-7'));
    expect(result.current).toMatchObject({ backend: 'claude', ruleHit: 'fallback' });

    render(<AutoReasonTag parts={[part]} active />);
    expect(screen.getByTestId('auto-reason-tag')).toHaveAttribute('data-failed', 'true');
    act(() => noteLatestAutoDecision('root-7', { backend: 'claude', reason: 'k', ruleHit: 'followUp', at: 2 }));
    expect(screen.getByTestId('auto-reason-tag')).not.toHaveAttribute('data-failed');
    expect(handOff).not.toHaveBeenCalled();
  });

  it('shows the Auto tag only while Auto answers, even after Auto chose a part', () => {
    const part = { id: 'root-8', name: 'Claude Code 2', conversation: { extra: { workbarn_auto_rule: 'short' } } };
    const { rerender } = render(<AutoReasonTag parts={[part]} active />);
    expect(screen.getByTestId('auto-reason-tag')).toBeInTheDocument();
    rerender(<AutoReasonTag parts={[part]} active={false} />);
    expect(screen.queryByTestId('auto-reason-tag')).toBeNull();
  });
});

describe('background work that outlives its agent, and parallel agents', () => {
  const request = vi.fn();
  beforeEach(() => {
    request.mockReset();
    (window as unknown as { workbarnAPI?: unknown }).workbarnAPI = { request };
  });
  afterEach(() => {
    delete (window as unknown as { workbarnAPI?: unknown }).workbarnAPI;
  });

  const survivor = (id: string, file: string): TMessage =>
    call(
      id,
      {
        name: 'Bash',
        status: 'canceled',
        args: { command: 'bun run build', description: 'Build', run_in_background: true },
        output: `Command running in background with ID: ${id}. Output is being written to: ${file}. You will be notified`,
      },
      Date.now() - 60_000
    ) as unknown as TMessage;

  it('lists a command from before a restart while a process still writes its output, and stops it', async () => {
    const file = 'D:\\t\\claude\\h\\s\\tasks\\keep1.output';
    request.mockImplementation(async (action: string) =>
      action === 'backgroundSurvivors' ? { [file]: [4242] } : { stopped: 1, left: 0 }
    );
    const list = [survivor('keep1', file)];
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <MessageListProvider value={list}>{children}</MessageListProvider>
    );
    // No agent process exists after the restart (live = false), yet the command is listed.
    const { result } = renderHook(() => useBackgroundSteps('conv-survivor', false, false), { wrapper });
    await waitFor(() => expect(result.current.steps).toHaveLength(1));
    expect(result.current.steps[0]).toMatchObject({ kind: 'command', title: 'Build', survivorPath: file });
    expect(request).toHaveBeenCalledWith('backgroundSurvivors', { paths: [file] });
    let stopped = false;
    await act(async () => {
      stopped = await result.current.stopSurvivors();
    });
    expect(stopped).toBe(true);
    expect(request).toHaveBeenCalledWith('backgroundStopSurvivors', { paths: [file] });
    expect(result.current.steps).toEqual([]);
  });

  it('lists nothing (and never asks again) once no process writes the output any more', async () => {
    const file = 'D:\\t\\claude\\h\\s\\tasks\\gone1.output';
    request.mockResolvedValue({ [file]: [] });
    const list = [survivor('gone1', file)];
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <MessageListProvider value={list}>{children}</MessageListProvider>
    );
    const first = renderHook(() => useBackgroundSteps('conv-gone', false, false), { wrapper });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(first.result.current.steps).toEqual([]);
    first.unmount();
    renderHook(() => useBackgroundSteps('conv-gone', false, false), { wrapper });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('shows running and waiting parallel agents with their own brand, model and effort', () => {
    const task = (id: string, state: AutoTaskView['state'], model = ''): AutoTaskView => ({
      id,
      title: `task ${id}`,
      brand: 'codex',
      model,
      effort: 'medium',
      kind: 'other',
      state,
      createdAt: 5,
      startedBy: 'user',
    });
    const steps = workerSteps([task('a', 'running', 'gpt-5.5'), task('b', 'queued'), task('c', 'done')]);
    expect(steps.map((step) => [step.key, step.worker, step.model])).toEqual([
      ['auto-worker:a', 'running', 'gpt-5.5'],
      ['auto-worker:b', 'queued', undefined],
    ]);
    render(<BackgroundStepList steps={steps} />);
    expect(screen.getAllByTestId('background-step-header').map((line) => line.textContent)).toEqual([
      expect.stringContaining('codex · gpt-5.5 · medium'),
      expect.stringContaining('codex · conversation.autoTasks.defaultModel · medium'),
    ]);
  });

  it('tells the judge what the busy agent works on: the latest user request', () => {
    const user = (id: string, text: string): TMessage =>
      ({
        id,
        msg_id: id,
        conversation_id: 'c',
        type: 'text',
        position: 'right',
        content: { content: text },
      }) as TMessage;
    const reply = { ...user('r', 'answer'), position: 'left' } as TMessage;
    expect(latestUserRequest([user('1', 'first'), user('2', 'second'), reply])).toBe('second');
    expect(latestUserRequest([reply])).toBe('');
  });
});
