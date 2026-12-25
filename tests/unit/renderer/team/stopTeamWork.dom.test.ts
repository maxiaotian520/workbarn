import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TMessage } from '@/common/chat/chatLib';

const { stopWork, getTeam } = vi.hoisted(() => ({ stopWork: vi.fn(), getTeam: vi.fn() }));
vi.mock('@/common', () => ({
  ipcBridge: { team: { stopWork: { invoke: stopWork }, get: { invoke: getTeam } } },
}));

import { readStoppedAt } from '@/renderer/pages/conversation/platforms/acp/useBackgroundSteps';
import { beginGroupRound } from '@/renderer/pages/team/groupChat/groupChatStore';
import { rememberTeamSource } from '@/renderer/pages/team/groupChat/teamSource';
import { membersBackgroundSteps } from '@/renderer/pages/team/utils/membersBackgroundSteps';
import { stopTeamWork, stopTeamWorkOf } from '@/renderer/pages/team/utils/stopTeamWork';

const request = vi.fn();
const lead = { slot_id: 'lead', conversation_id: 'c-lead', role: 'leader' };
const worker = { slot_id: 'worker', conversation_id: 'c-worker', role: 'teammate' };

beforeEach(() => {
  localStorage.clear();
  stopWork.mockReset().mockResolvedValue(undefined);
  getTeam.mockReset().mockResolvedValue({ id: 't1', assistants: [lead, worker] });
  request.mockReset().mockResolvedValue(0);
  (window as unknown as { workbarnAPI: unknown }).workbarnAPI = { request };
});

describe('stopTeamWork', () => {
  it('ends the round, every member, and the parallel agents of the members and of the original conversation', async () => {
    rememberTeamSource('t1', { conversationId: 'c-source', name: 'Chat' });
    const round = beginGroupRound('t1', 'lead')!;

    await stopTeamWork('t1', [lead, worker]);

    expect(round.signal.aborted).toBe(true);
    round.release();
    expect(stopWork).toHaveBeenCalledWith({ team_id: 't1', slot_id: undefined });
    expect(request.mock.calls.map(([action, payload]) => [action, payload.rootId, payload.parts])).toEqual([
      ['autoStopAll', 'c-lead', false],
      ['autoStopAll', 'c-worker', false],
      ['autoStopAll', 'c-source', true],
    ]);
    expect(readStoppedAt('c-lead')).toBeGreaterThan(0);
    expect(readStoppedAt('c-worker')).toBeGreaterThan(0);
  });

  it('limited to one teammate leaves the round and the others alone', async () => {
    const round = beginGroupRound('t1', 'lead')!;
    await stopTeamWork('t1', [worker], 'worker');
    expect(round.signal.aborted).toBe(false);
    round.release();
    expect(stopWork).toHaveBeenCalledWith({ team_id: 't1', slot_id: 'worker' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('stops the parallel agents even when the team could not be stopped, and says so', async () => {
    stopWork.mockRejectedValue(new Error('refused'));
    await expect(stopTeamWork('t1', [{ conversation_id: 'c-other' }])).rejects.toThrow('refused');
    expect(request).toHaveBeenCalledWith('autoStopAll', { rootId: 'c-other', parts: false });
    expect(readStoppedAt('c-other')).toBe(0);
  });
});

describe('stopTeamWorkOf', () => {
  it('stops the whole team from its leader and only itself from a teammate', async () => {
    expect(await stopTeamWorkOf({ id: 'c-lead', extra: { teamId: 't1' } })).toBe(true);
    expect(stopWork).toHaveBeenLastCalledWith({ team_id: 't1', slot_id: undefined });
    expect(await stopTeamWorkOf({ id: 'c-worker', extra: { teamId: 't1' } })).toBe(true);
    expect(stopWork).toHaveBeenLastCalledWith({ team_id: 't1', slot_id: 'worker' });
  });

  it('is not for conversations without a team or that left it', async () => {
    expect(await stopTeamWorkOf({ id: 'c1' })).toBe(false);
    expect(await stopTeamWorkOf({ id: 'c-former', extra: { teamId: 't1' } })).toBe(false);
    expect(stopWork).not.toHaveBeenCalled();
  });
});

describe('membersBackgroundSteps', () => {
  it('names the member and leaves out the tool calls its answer is waiting for', () => {
    const row = (id: string, args: Record<string, unknown>): TMessage =>
      ({
        id,
        msg_id: id,
        conversation_id: 'c-steps',
        type: 'tool_call',
        position: 'left',
        created_at: 5,
        content: { call_id: id, name: 'Bash', status: 'running', args },
      }) as unknown as TMessage;
    const feeds = {
      'c-steps': [
        row('fg', { command: 'ls' }),
        row('bg', { command: 'pytest', description: 'Tests', run_in_background: true }),
      ],
    };
    const steps = membersBackgroundSteps([{ slotId: 's', conversationId: 'c-steps', name: 'Gemini' }], feeds);
    expect(steps.map((step) => [step.key, step.title])).toEqual([['s:bg', 'Gemini · Tests']]);
  });
});
