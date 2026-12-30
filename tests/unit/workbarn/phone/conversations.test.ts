import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PhoneConversations } from '@process/services/workbarn/phone/conversations';
import { openQuestions, phoneMessage, runningSteps, withFiles } from '@process/services/workbarn/phone/rows';
import { startBackend } from './phoneBackend';

const text = (id: string, position: string, content: string, at = 1) => ({
  id,
  type: 'text',
  position,
  created_at: at,
  content: { content },
});
const approval = {
  call_id: 'call-1',
  title: 'Run a command',
  description: 'rm build',
  options: [
    { value: 'proceed_once', label: 'allow' },
    { value: 'cancel', label: 'deny' },
  ],
};

let backend: Awaited<ReturnType<typeof startBackend>>;
let phone: PhoneConversations;
const stopFollowing = vi.fn();
const prepare = vi.fn(async (_endpoint: string, body: unknown) => ({ ...(body as object), prepared: true }));

beforeEach(async () => {
  stopFollowing.mockClear();
  prepare.mockClear();
  const running = { is_processing: true, turn_id: 'turn-1', pending_confirmations: 1, supports_midturn_delivery: true };
  const idle = { id: 'idle', name: 'Idle chat', status: 'finished', modified_at: 50, extra: { workspace: 'W:/p' } };
  const root = { id: 'root', name: 'Two parts', status: 'finished', modified_at: 10 };
  const rootExtra = { workbarn_thread_parts: ['part'] };
  const part = { id: 'part', status: 'pending', modified_at: 90, extra: { workbarn_thread: 'root' } };
  const team = { id: 'team', name: 'Team', status: 'finished', modified_at: 99, extra: { team_id: 't1' } };
  const mail = { id: 'mail', name: 'Mail', status: 'finished', modified_at: 98, extra: { workbarn_inbox: 'm1' } };
  backend = await startBackend({
    '/api/conversations': { items: [team, mail, part, idle, { ...root, extra: rootExtra }] },
    '/api/conversations/idle': idle,
    '/api/conversations/root': { ...root, extra: rootExtra },
    '/api/conversations/part': { ...part, runtime: running },
    '/api/conversations/team': team,
    '/api/conversations/mail': mail,
    '/api/conversations/part/confirmations': [approval],
    '/api/conversations/part/messages': { items: [text('m3', 'left', 'Working on it', 3)] },
    '/api/conversations/part/messages/latest': { content: { name: 'Bash' } },
    '/api/conversations/root/messages': { items: [text('m1', 'right', 'Hello', 1), text('m2', 'left', 'Hi', 2)] },
    '/api/conversations/idle/messages': {
      items: Array.from({ length: 30 }, (_, index) => text(`i${index}`, 'left', `line ${index}`, index)),
      oldest_cursor: 'c0',
      has_more_before: true,
    },
  });
  phone = new PhoneConversations({
    backendPort: () => backend.port,
    projectName: (workspace) => `project of ${workspace}`,
    prepare,
    task: (id) => (id === 'idle' ? { state: 'waiting_user' } : null),
    stopFollowing,
    t: (key) => key,
  });
});
afterEach(() => backend.close());

describe('PhoneConversations', () => {
  it('lists each conversation once with the state of its live part, without team and mail chats', async () => {
    expect(await phone.list()).toEqual([
      { id: 'root', title: 'Two parts', project: '', state: 'approval', updatedAt: 90 },
      { id: 'idle', title: 'Idle chat', project: 'project of W:/p', state: 'waiting', updatedAt: 50 },
    ]);
  });

  it('reads through the parts of a conversation, with its open request and current step', async () => {
    const view = await phone.read('root');
    expect(view.messages.map((message) => message.id)).toEqual(['m1', 'm2', 'm3']);
    expect(view.approvals).toMatchObject([{ id: 'call-1', title: 'Run a command', detail: 'rm build' }]);
    expect(view).toMatchObject({ activity: 'Bash', older: '', canSend: true });
  });

  it('gives a place to continue from for older messages', async () => {
    const view = await phone.read('idle');
    expect(view.older).toBe('idle|c0');
    await phone.read('idle', view.older);
    expect(backend.reads.at(-1)).toContain('before=c0');
    await expect(phone.read('idle', 'root|c0')).rejects.toMatchObject({ code: 'invalid' });
  });

  it.each(['team', 'mail', 'part', 'missing'])('does not open %s, which the phone was never shown', async (id) => {
    await expect(phone.read(id)).rejects.toMatchObject({ code: 'notFound' });
    await expect(phone.send(id, 'hi')).rejects.toMatchObject({ code: 'notFound' });
    await expect(phone.stop(id)).rejects.toMatchObject({ code: 'notFound' });
    await expect(phone.approve(id, 'call-1', 'proceed_once')).rejects.toMatchObject({ code: 'notFound' });
    expect(backend.writes).toEqual([]);
  });

  it('sends to the live part with project memory, and without it when that fails', async () => {
    await phone.send('root', 'go on');
    expect(backend.writes).toEqual([
      { path: '/api/conversations/part/messages', body: { content: 'go on', prepared: true } },
    ]);
    prepare.mockRejectedValueOnce(new Error('no memory'));
    await phone.send('idle', 'hello');
    expect(backend.writes.slice(1)).toEqual([
      { path: '/api/conversations/idle/runtime/ensure', body: {} },
      { path: '/api/conversations/idle/messages', body: { content: 'hello' } },
    ]);
  });

  it('does not send into a running turn the agent cannot take messages in', async () => {
    const part = backend.answers['/api/conversations/part'] as { runtime: object };
    part.runtime = { is_processing: true, turn_id: 'turn-1' };
    await expect(phone.send('root', 'hi')).rejects.toMatchObject({ code: 'busy' });
    expect((await phone.read('root')).canSend).toBe(false);
  });

  it('stops the running turn and the automatic follow-up', async () => {
    await phone.stop('root');
    expect(stopFollowing).toHaveBeenCalledWith('part');
    expect(backend.writes).toEqual([{ path: '/api/conversations/part/cancel', body: { turn_id: 'turn-1' } }]);
  });

  it('ends the agent process too, so its sub-agents and background commands do not go on', async () => {
    const part = backend.answers['/api/conversations/part'] as { runtime: object };
    part.runtime = { is_processing: true, has_task: true, turn_id: 'turn-1' };
    await phone.stop('root');
    expect(backend.writes.map((write) => write.path)).toEqual([
      '/api/conversations/part/cancel',
      '/api/conversations/part/runtime/restart',
    ]);
  });

  it('passes on only an offered option of a request that is still open', async () => {
    await expect(phone.approve('root', 'call-1', 'proceed_always')).rejects.toMatchObject({ code: 'invalid' });
    await expect(phone.approve('root', 'other', 'proceed_once')).rejects.toMatchObject({ code: 'gone' });
    await expect(phone.answer('root', 'call-1', [['x']])).rejects.toMatchObject({ code: 'gone' });
    expect(backend.writes).toEqual([]);
    await phone.approve('root', 'call-1', 'proceed_once');
    expect(backend.writes).toEqual([
      {
        path: '/api/conversations/part/confirmations/call-1/confirm',
        body: { msg_id: '', data: { value: 'proceed_once' }, always_allow: false },
      },
    ]);
  });

  it('answers structured questions in their order, or dismisses them', async () => {
    const question = { question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] };
    backend.answers['/api/conversations/part/confirmations'] = [{ ...approval, questions: [question] }];
    await expect(phone.approve('root', 'call-1', 'proceed_once')).rejects.toMatchObject({ code: 'gone' });
    await expect(phone.answer('root', 'call-1', [])).rejects.toMatchObject({ code: 'invalid' });
    await phone.answer('root', 'call-1', [['B']]);
    await phone.answer('root', 'call-1', null);
    expect(backend.writes.map((write) => write.body)).toEqual([
      { answers: [{ question: 'Which?', labels: ['B'] }] },
      { decline: true },
    ]);
  });

  it('counts what goes on after the reply, each sub-agent once', () => {
    const step = (call_id: string, status: string, parent_call_id?: string) => ({
      id: call_id,
      type: 'tool_call',
      content: { call_id, status, parent_call_id },
    });
    const rows = [
      step('done', 'completed'),
      step('agent', 'running'),
      step('its-command', 'running', 'agent'),
      step('command', 'running'),
      // A stop leaves the steps of a sub-agent as they were.
      step('left-behind', 'running', 'stopped'),
      step('stopped', 'canceled'),
      text('m', 'left', 'STARTED'),
    ];
    expect(runningSteps(rows)).toBe(2);
  });

  it('tells how much still runs once the reply is there', async () => {
    const step = { id: 's1', type: 'tool_call', content: { call_id: 'c1', status: 'running' } };
    const idle = backend.answers['/api/conversations/idle'] as { runtime?: object };
    // As WorkbarnCore: the chat's list leaves tool steps out, so only the full one has them.
    backend.answers['/api/conversations/idle/messages?limit=100&content_mode=compact'] = { items: [step] };
    expect((await phone.read('idle')).background).toBe(0);
    idle.runtime = { has_task: true };
    expect((await phone.read('idle')).background).toBe(1);
    idle.runtime = { has_task: true, is_processing: true };
    expect((await phone.read('idle')).background).toBe(0);
  });

  it('reports a backend that is not there', async () => {
    await backend.close();
    await expect(phone.list()).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('messages', () => {
  it('shows only what the chat shows', () => {
    expect(phoneMessage(text('a', 'left', 'Done.\n\n<!--task:done-->'))).toMatchObject({ text: 'Done.' });
    expect(phoneMessage({ ...text('a', 'left', 'x'), hidden: true })).toBeNull();
    expect(phoneMessage({ id: 't', type: 'tool_call', content: { name: 'Bash' } })).toBeNull();
    expect(phoneMessage({ id: 't', type: 'tips', content: { type: 'error', content: 'Failed' } })?.role).toBe('notice');
  });

  it('names the files of a message instead of listing where they are', () => {
    const shown = (position: string, content: string) => withFiles(phoneMessage(text('a', position, content))!);
    const list = 'Look\n\n[[WORKBARN_FILES]]\nC:\\Temp\\a.png\nC:\\Temp\\b c.pdf';
    expect(shown('right', list)).toMatchObject({ text: 'Look', files: ['a.png', 'b c.pdf'] });
    const mention = 'What is this?\n\n[[WORKBARN_FILES]]\nno path';
    expect(shown('right', mention)).toMatchObject({ text: mention });
    expect(shown('left', list)).toMatchObject({ text: list });
  });

  it('finds the questions a reply ends with until they are answered', () => {
    const ask = '<!--ask {"questions":[{"question":"Which?","options":[{"label":"A"},{"label":"B"}]}]} -->';
    const rows = [text('a', 'left', `Choose.\n${ask}`)];
    expect(openQuestions(rows).map((row) => row.question)).toEqual(['Which?']);
    expect(openQuestions([...rows, text('b', 'right', 'A')])).toEqual([]);
  });
});
