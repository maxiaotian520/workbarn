import { describe, expect, it } from 'vitest';
import { taskStatusText } from '@/renderer/pages/conversation/platforms/acp/TaskStatusChip';

const t = (key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key);
const status = (patch: Record<string, unknown>) =>
  ({ state: 'running', autoContinues: 0, maxAutoContinues: 10, ...patch }) as Parameters<typeof taskStatusText>[0];

describe('task status beside the send box', () => {
  it('says nothing for finished tasks and first replies', () => {
    expect(taskStatusText(null, t)).toBeNull();
    expect(taskStatusText(status({ state: 'done' }), t)).toBeNull();
    expect(taskStatusText(status({}), t)).toBeNull();
  });
  it('names follow-ups, waiting and closed tasks', () => {
    expect(taskStatusText(status({ autoContinues: 3 }), t)).toBe(
      'conversation.taskLoop.following {"count":3,"max":10}'
    );
    expect(taskStatusText(status({ closing: true, autoContinues: 10 }), t)).toBe('conversation.taskLoop.closing');
    expect(taskStatusText(status({ state: 'waiting_user' }), t)).toBe('conversation.taskLoop.waitingUser');
    expect(taskStatusText(status({ state: 'waiting_restart' }), t)).toBe('conversation.taskLoop.waitingRestart');
    expect(taskStatusText(status({ state: 'waiting_later', resumeAt: Date.now() }), t)).toContain('waitingLater');
    expect(taskStatusText(status({ state: 'closed' }), t)).toBe('conversation.taskLoop.closed {"max":10}');
    expect(taskStatusText(status({ state: 'stopped' }), t)).toBe('conversation.taskLoop.stopped');
  });
});
