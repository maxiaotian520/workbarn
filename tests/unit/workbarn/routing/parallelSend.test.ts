/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  judgeByRules,
  parallelJudgeInput,
  parallelPrompt,
  validateParallelJudgement,
  type ParallelJudgeInput,
} from '@process/services/workbarn/updates/routing/parallelJudge';
import type { BrainCandidate } from '@process/services/workbarn/updates/routing/brain';
import { BUSY_PERCENT, parseGpuLines } from '@process/services/workbarn/auto/resources';
import { backgroundOutputPath, parseFileHolders } from '@process/services/workbarn/processTools';
import { busySend } from '@process/services/workbarn/auto';

const base: ParallelJudgeInput = {
  running: 'refactor the mail sync module',
  text: 'write a short poem about autumn for my card',
  backend: 'claude',
  model: 'opus',
  effort: 'high',
  midTurn: true,
  git: true,
};

const candidates: BrainCandidate[] = [
  {
    brand: 'claude',
    models: [
      { value: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high'] },
      { value: 'sonnet', label: 'Sonnet' },
    ],
    efforts: ['low', 'medium', 'high'],
  },
  { brand: 'codex', models: [{ value: 'gpt-5.5', label: 'GPT-5.5' }], efforts: ['low', 'medium', 'high'] },
] as BrainCandidate[];

describe('parallel judge rules', () => {
  it('sends a progress question to the busy agent, or queues it without mid-turn delivery', () => {
    expect(judgeByRules({ ...base, text: '进度怎么样了' })?.mode).toBe('now');
    expect(judgeByRules({ ...base, text: '进度怎么样了', midTurn: false })?.mode).toBe('queue');
  });

  it('queues follow-ups and very short messages', () => {
    expect(judgeByRules({ ...base, text: 'xyz12' })?.mode).toBe('queue');
    expect(judgeByRules({ ...base, text: '好' })?.mode).toBe('queue');
    expect(judgeByRules(base)).toBeNull();
  });
});

describe('parallel judge answers', () => {
  it('starts a separate job with the chosen brand, model and effort', () => {
    const judged = validateParallelJudgement(
      {
        mode: 'parallel',
        changesFiles: false,
        title: '写诗',
        brand: 'claude',
        model: 'sonnet',
        effort: 'low',
        reason: '另一件事',
      },
      base,
      candidates
    );
    expect(judged).toMatchObject({
      mode: 'parallel',
      reason: '另一件事',
      task: { title: '写诗', brand: 'claude', model: 'sonnet', effort: 'low', kind: 'other' },
    });
  });

  it('queues a job that changes files outside git, and "now" without mid-turn delivery', () => {
    const parallel = { mode: 'parallel', changesFiles: true, title: 't', brand: 'claude', model: 'opus', effort: '' };
    expect(validateParallelJudgement(parallel, { ...base, git: false }, candidates)).toMatchObject({
      mode: 'queue',
      rule: 'noGit',
    });
    expect(validateParallelJudgement(parallel, base, candidates).task?.kind).toBe('code');
    expect(validateParallelJudgement({ mode: 'now' }, { ...base, midTurn: false }, candidates).mode).toBe('queue');
    expect(validateParallelJudgement({ mode: 'now' }, base, candidates).mode).toBe('now');
    expect(validateParallelJudgement('nonsense', base, candidates).mode).toBe('queue');
  });

  it('keeps the conversation brand for an unknown one and drops an effort the model lacks', () => {
    const judged = validateParallelJudgement(
      { mode: 'parallel', changesFiles: false, title: '', brand: 'gemini', model: 'x', effort: 'ultra' },
      base,
      candidates
    );
    expect(judged.task).toMatchObject({ brand: 'claude', model: '' });
    expect(judged.task?.effort).toBeUndefined();
    expect(judged.task?.title).toBe(base.text.slice(0, 30));
  });

  it('never gives Gemini a job that changes files', () => {
    const three = [
      ...candidates,
      { brand: 'antigravity', models: [{ value: 'gemini-4-neon-medium' }], efforts: [] },
    ] as BrainCandidate[];
    const answer = { mode: 'parallel', title: 't', brand: 'antigravity', model: 'gemini-4-neon-medium', effort: '' };
    expect(validateParallelJudgement({ ...answer, changesFiles: false }, base, three).task?.brand).toBe('antigravity');
    expect(validateParallelJudgement({ ...answer, changesFiles: true }, base, three).task).toMatchObject({
      brand: 'claude',
      kind: 'code',
    });
    const inGemini = { ...base, backend: 'antigravity' };
    expect(validateParallelJudgement({ ...answer, changesFiles: true }, inGemini, three).task?.brand).toBe('claude');
  });

  it('gives the brain both texts and the worker the running task as context', () => {
    const brainInput = JSON.parse(parallelJudgeInput(base, candidates, {})) as Record<string, unknown>;
    expect(brainInput).toMatchObject({ midTurn: true, running: base.running, new: base.text });
    const prompt = parallelPrompt(base.text, base.running);
    expect(prompt.startsWith(base.text)).toBe(true);
    expect(prompt).toContain(base.running);
  });
});

describe('machine load', () => {
  it('reads the busiest GPU from nvidia-smi lines (utilization or memory)', () => {
    expect(parseGpuLines('12, 2000, 8000\n40, 7000, 8000\n')).toBe(88);
    expect(parseGpuLines('')).toBeNull();
    expect(parseGpuLines('[N/A], 1, 2')).toBeNull();
    expect(BUSY_PERCENT).toBe(85);
  });
});

describe('busy send', () => {
  it('queues when the judge says so, without starting anything', async () => {
    const result = await busySend(
      { ...base, conversationId: 'c1', rootId: 'c1' },
      { judge: async () => ({ mode: 'queue', reason: '接着做', rule: null }), scopeOf: () => undefined }
    );
    expect(result).toEqual({ mode: 'queue', reason: '接着做' });
  });

  it('queues a parallel job when the worker queue is not running', async () => {
    const result = await busySend(
      { ...base, conversationId: 'c1', rootId: 'c1' },
      {
        judge: async () => ({
          mode: 'parallel',
          reason: '独立',
          rule: null,
          task: { title: 't', brand: 'claude', model: 'opus', kind: 'other' },
        }),
        scopeOf: () => undefined,
      }
    );
    expect(result.mode).toBe('queue');
    expect(result.reason).toContain('并行功能没有运行');
  });
});

describe('background commands that outlived their agent', () => {
  let dir = '';
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('accepts only existing .output files under the CLI temp folder', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'survivor-'));
    const root = path.join(dir, 'claude');
    const file = path.join(root, 'h', 's', 'tasks', 'b1.output');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    expect(backgroundOutputPath(file, root)).toBe(path.resolve(file));
    expect(backgroundOutputPath(path.join(root, 'h', 's', 'tasks', 'missing.output'), root)).toBeUndefined();
    expect(backgroundOutputPath(path.join(dir, 'outside.output'), root)).toBeUndefined();
    expect(backgroundOutputPath(file.replace('.output', '.txt'), root)).toBeUndefined();
    expect(backgroundOutputPath(`${file}'`, root)).toBeUndefined();
    expect(backgroundOutputPath(42, root)).toBeUndefined();
  });

  it('parses the holders and never reports the app itself', () => {
    const holders = parseFileHolders('[{"path":"a.output","pids":[10,20,7]},{"path":"b.output","pids":[]}]', [7]);
    expect(holders.get('a.output')).toEqual([10, 20]);
    expect(holders.get('b.output')).toEqual([]);
    expect(parseFileHolders('{"path":"c.output","pids":5}', []).get('c.output')).toEqual([5]);
    expect(parseFileHolders('').size).toBe(0);
  });
});
