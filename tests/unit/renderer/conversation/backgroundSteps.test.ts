import { describe, expect, it } from 'vitest';
import type { TMessage } from '@/common/chat/chatLib';
import {
  backgroundStepsOf,
  listRunningSteps,
  survivorCandidates,
} from '@/renderer/pages/conversation/platforms/acp/useBackgroundSteps';

const step = (id: string, status: string, created_at: number, content: Record<string, unknown> = {}): TMessage =>
  ({
    id,
    msg_id: id,
    conversation_id: 'c',
    type: 'tool_call',
    position: 'left',
    created_at,
    content: { call_id: id, name: 'Agent', status, ...content },
  }) as unknown as TMessage;
const text = (id: string): TMessage =>
  ({
    id,
    msg_id: id,
    conversation_id: 'c',
    type: 'text',
    position: 'left',
    created_at: 5,
    content: { content: 'hi' },
  }) as unknown as TMessage;

describe('listRunningSteps', () => {
  it('counts steps still running and ignores finished steps and text', () => {
    const list = [step('a', 'running', 10), step('b', 'completed', 11), text('t')];
    expect(listRunningSteps(list, 0).map((item) => item.key)).toEqual(['a']);
  });

  it('leaves out steps created before the user stopped everything', () => {
    const list = [step('old', 'running', 100), step('new', 'running', 300)];
    expect(listRunningSteps(list, 200).map((item) => item.key)).toEqual(['new']);
    expect(listRunningSteps(list, 400)).toEqual([]);
  });

  // As stored for a real background command: the call stays "running" and its answer says where the output goes.
  const command = step('cmd', 'running', 10, {
    name: 'PowerShell',
    description: 'Run all tests · bg task b1 · 06:51',
    args: { command: 'pytest -q tests', description: 'Run all tests', run_in_background: true },
    output: 'Command running in background with ID: b1. Output is being written to: D:/b1.output',
  });
  const launch = step('sub', 'running', 20, {
    args: {
      subagent_type: 'Explore',
      description: 'Check prices',
      prompt: 'Compare the shops',
      run_in_background: true,
    },
  });

  it('says what a background command is and where its output goes', () => {
    expect(listRunningSteps([command], 0)).toEqual([
      {
        key: 'cmd',
        kind: 'command',
        title: 'Run all tests',
        text: 'pytest -q tests',
        notice: 'Command running in background with ID: b1. Output is being written to: D:/b1.output',
        startedAt: 10,
        detached: true,
      },
    ]);
  });

  it('lists a sub-agent once, with its own running step as what it is doing now', () => {
    const search = step('s1', 'running', 30, {
      name: 'WebSearch',
      description: 'printer price',
      parent_call_id: 'sub',
    });
    expect(listRunningSteps([launch, search], 0)).toEqual([
      expect.objectContaining({
        key: 'sub',
        kind: 'subagent',
        title: 'Check prices',
        text: 'Compare the shops',
        latest: 'WebSearch printer price',
      }),
    ]);
  });

  it('still lists a step whose sub-agent is no longer running', () => {
    const done = step('sub', 'completed', 20, { args: { subagent_type: 'Explore' } });
    const left = step('s1', 'running', 30, { name: 'Bash', parent_call_id: 'sub' });
    expect(listRunningSteps([done, left], 0).map((item) => item.key)).toEqual(['s1']);
  });

  it('does not call the step an answer is waiting for background work', () => {
    const reading = step('read', 'running', 40, { name: 'Read', args: { file_path: 'a.ts' } });
    const steps = listRunningSteps([command, launch, reading], 0);
    expect(backgroundStepsOf(steps, true).map((item) => item.key)).toEqual(['cmd', 'sub']);
    expect(backgroundStepsOf(steps, false).map((item) => item.key)).toEqual(['cmd', 'sub', 'read']);
  });
});

describe('survivorCandidates', () => {
  const bg = (id: string, status: string, created_at: number, file = `D:\\t\\claude\\h\\s\\tasks\\${id}.output`) =>
    step(id, status, created_at, {
      name: 'Bash',
      args: { command: 'sleep 99', description: 'Wait', run_in_background: true },
      output: `Command running in background with ID: ${id}. Output is being written to: ${file}. You will be notified`,
    });
  const now = 10 * 24 * 60 * 60 * 1000;

  it('lists settled background commands with their output file, not running or finished ones', () => {
    const list = [
      bg('canceled', 'canceled', now - 1000),
      bg('error', 'error', now - 1000),
      bg('running', 'running', now - 1000),
      bg('done', 'completed', now - 1000),
      step('fg', 'canceled', now - 1000, {
        args: { command: 'ls' },
        output: 'Output is being written to: D:\\x.output',
      }),
    ];
    expect(survivorCandidates(list, 0, now).map((item) => [item.message.id, item.path])).toEqual([
      ['canceled', 'D:\\t\\claude\\h\\s\\tasks\\canceled.output'],
      ['error', 'D:\\t\\claude\\h\\s\\tasks\\error.output'],
    ]);
  });

  it('skips commands older than two days or started before the user stopped everything', () => {
    const list = [bg('old', 'canceled', now - 3 * 24 * 60 * 60 * 1000), bg('stopped', 'canceled', now - 5000)];
    expect(survivorCandidates(list, 0, now).map((item) => item.message.id)).toEqual(['stopped']);
    expect(survivorCandidates(list, now - 1000, now)).toEqual([]);
  });
});
