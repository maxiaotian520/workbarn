import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PhoneConversations, type PhoneConversationDeps } from '@process/services/workbarn/phone/conversations';
import { readChoice } from '@process/services/workbarn/phone/choice/turnChoice';
import { startBackend } from './phoneBackend';

const select = (category: string, currentValue: string, values: string[], names = values) => ({
  id: category === 'model' ? 'model' : 'effort',
  category,
  currentValue,
  options: values.map((value, index) => ({ value, name: names[index] })),
});
const agent = (id: string, name: string, acp: string, more: object = {}) => ({
  id,
  name,
  source: 'generated',
  enabled: true,
  agent_id: acp,
  agent: { acp_backend: acp },
  ...more,
});
const live = {
  config_options: [
    { ...select('model', '', ['opus', 'sonnet']), current_value: 'opus' },
    { ...select('thought_level', '', ['low', 'high']), current_value: 'high' },
  ],
};
const said = (id: string, position: string, content: string, at: number) => ({
  id,
  type: 'text',
  position,
  created_at: at,
  content: { content },
});

let backend: Awaited<ReturnType<typeof startBackend>>;
let phone: PhoneConversations;
let chat: {
  id: string;
  name: string;
  status: string;
  assistant: object;
  extra: Record<string, unknown>;
  runtime?: object;
};
const route = vi.fn();
const adopt = vi.fn();

const deps = (): PhoneConversationDeps => ({
  backendPort: () => backend.port,
  projectName: () => '',
  prepare: async (_endpoint, body) => body,
  task: () => null,
  stopFollowing: () => {},
  t: (key) => key,
  auto: { route, adopt },
});

beforeEach(async () => {
  route.mockReset();
  adopt.mockReset();
  chat = {
    id: 'c1',
    name: 'Chat',
    status: 'finished',
    assistant: { id: 'a-claude', backend: 'claude', name: 'Claude Code' },
    extra: { workspace: 'W:/p', current_model_id: 'opus', thought_level: 'high', session_mode: 'bypass' },
  };
  backend = await startBackend({
    '/api/conversations': { items: [chat], id: 'made' },
    '/api/conversations/c1': chat,
    '/api/conversations/c1/messages': { items: [said('m1', 'right', 'Hello', 1), said('m2', 'left', 'Hi', 2)] },
    '/api/conversations/c1/runtime/ensure': live,
    '/api/conversations/c1/config-options/model': {},
    '/api/conversations/c1/config-options/effort': {},
    '/api/assistants': [
      agent('a-claude', 'Claude Code', 'claude'),
      agent('a-gemini', 'Antigravity', 'antigravity'),
      agent('a-claude-2', 'Claude Code 2', 'claude', { agent_id: 'claude-2' }),
      agent('a-qwen', 'Qwen', 'qwen'),
      agent('a-off', 'Off', 'codex', { enabled: false }),
      agent('a-gone', 'Gone', 'codex', { agent_status: 'missing' }),
      agent('a-own', 'Mine', 'claude', { source: 'user' }),
    ],
    '/api/agents/management': [
      {
        id: 'claude',
        yolo_id: 'bypass',
        config_options: [select('model', 'opus', ['opus', 'sonnet']), select('thought_level', '', ['low', 'high'])],
      },
      {
        id: 'claude-2',
        yolo_id: 'bypass',
        config_options: [select('model', 'opus', ['opus']), select('thought_level', '', ['low', 'high'])],
      },
      {
        id: 'antigravity',
        yolo_id: 'yolo',
        config_options: [
          select('model', 'neon-high', ['neon-high', 'neon-low', 'pro'], ['Neon (High)', 'Neon (Low)', 'Pro']),
        ],
      },
    ],
  });
  phone = new PhoneConversations(deps());
});
afterEach(() => backend.close());

const writesTo = (path: string) => backend.writes.filter((row) => row.path === path).map((row) => row.body);

describe('who answers a message from the phone', () => {
  it('offers the agents of the switcher, each model once', async () => {
    expect(await phone.agents()).toEqual([
      {
        id: 'a-claude',
        name: 'Claude',
        backend: 'claude',
        model: 'opus',
        models: ['opus', 'sonnet'].map((id) => ({ id, name: id, efforts: ['low', 'high'] })),
      },
      {
        id: 'a-gemini',
        name: 'Gemini',
        backend: 'antigravity',
        model: 'neon',
        models: [
          { id: 'neon', name: 'Neon', efforts: ['low', 'high'], effort: 'low' },
          { id: 'pro', name: 'Pro', efforts: [] },
        ],
      },
      {
        id: 'a-claude-2',
        name: 'Claude 2',
        backend: 'claude',
        model: 'opus',
        models: [{ id: 'opus', name: 'opus', efforts: ['low', 'high'] }],
      },
      { id: 'a-qwen', name: 'Qwen', backend: 'qwen', models: [] },
    ]);
    expect(await phone.setup('c1')).toEqual({
      agent: 'a-claude',
      model: 'opus',
      effort: 'high',
      search: false,
      by: 'Claude · opus',
      reason: '',
    });
  });

  it('changes model and effort of the agent that answers, and Power Search on the conversation', async () => {
    await phone.send('c1', 'go', { agent: 'a-claude', model: 'sonnet', effort: 'high', search: true });
    expect(writesTo('/api/conversations/c1/config-options/model')).toEqual([{ value: 'sonnet' }]);
    // Already at that effort.
    expect(writesTo('/api/conversations/c1/config-options/effort')).toEqual([]);
    expect(writesTo('/api/conversations/c1')).toEqual([{ extra: { workbarn_strong_search: true }, merge_extra: true }]);
    expect(writesTo('/api/conversations/c1/messages')).toEqual([{ content: 'go' }]);
    expect(route).not.toHaveBeenCalled();
  });

  it('shows and hands to Auto what the agent is set to now, not what it was created with', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-settings-'));
    const database = path.join(folder, 'backend.db');
    const db = new DatabaseSync(database);
    db.exec('CREATE TABLE acp_session (conversation_id TEXT, session_config TEXT)');
    const session = { runtime: { current_model_id: 'sonnet', config_selections: { effort: 'low' } } };
    db.prepare('INSERT INTO acp_session VALUES (?, ?)').run('c1', JSON.stringify(session));
    db.close();
    try {
      const own = new PhoneConversations({ ...deps(), database });
      // Resting: the session tells, and the agent is not started to find out.
      expect(await own.setup('c1')).toMatchObject({ model: 'sonnet', effort: 'low', by: 'Claude · sonnet' });
      expect(writesTo('/api/conversations/c1/runtime/ensure')).toEqual([]);
      chat.extra.workbarn_auto = true;
      route.mockResolvedValue({ backend: 'claude', reason: 'same', ruleHit: null });
      await own.send('c1', 'on');
      expect(route.mock.calls[0][0]).toMatchObject({ model: 'sonnet', effort: 'low' });
      // Running: the agent itself knows best.
      chat.runtime = { has_task: true };
      expect(await own.setup('c1')).toMatchObject({ model: 'opus', effort: 'high' });
      // Without a session, what the conversation was created with.
      delete chat.runtime;
      expect(await phone.setup('c1')).toMatchObject({ model: 'opus', effort: 'high' });
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('hands the conversation to another agent as a new part that knows what was said', async () => {
    await phone.send('c1', 'your turn', { agent: 'a-gemini', model: 'neon', effort: 'high' });
    expect(writesTo('/api/conversations')).toEqual([
      {
        name: 'Chat',
        assistant: { id: 'a-gemini', conversation_overrides: { model: 'neon-high', permission: 'yolo' } },
        extra: {
          workspace: 'W:/p',
          workbarn_thread: 'c1',
          workbarn_engine: 'antigravity',
          current_model_id: 'neon-high',
        },
      },
    ]);
    expect(writesTo('/api/conversations/c1')).toEqual([
      { extra: { workbarn_thread_parts: ['made'] }, merge_extra: true },
    ]);
    const [sent] = writesTo('/api/conversations/made/messages') as Array<{ content: string }>;
    expect(sent.content).toMatch(/^your turn\n\n<!--[\s\S]*User: Hello\n\nAssistant: Hi/);
    expect(writesTo('/api/conversations/c1/messages')).toEqual([]);
  });

  it('goes on in a clean part when 「临时聊天」 was switched on at the computer, and with everything once it is off', async () => {
    chat.extra.workbarn_temp_chat = true;
    await phone.send('c1', 'think freely');
    expect(writesTo('/api/conversations')).toEqual([
      {
        name: 'Chat',
        assistant: {
          id: 'a-claude',
          conversation_overrides: { model: 'opus', thought_level: 'high', permission: 'bypass' },
        },
        extra: {
          workspace: 'W:/p',
          workbarn_thread: 'c1',
          workbarn_engine: 'claude',
          current_model_id: 'opus',
          workbarn_temp_part: true,
        },
      },
    ]);
    expect(writesTo('/api/conversations/made/messages')).toEqual([{ content: 'think freely' }]);

    // The next one stays in that part; after switching off a new part knows all that was said.
    chat.extra.workbarn_thread_parts = ['c2'];
    const part = { ...chat, id: 'c2', extra: { ...chat.extra, workbarn_thread: 'c1', workbarn_temp_part: true } };
    backend.answers['/api/conversations/c2'] = part;
    backend.answers['/api/conversations/c2/messages'] = { items: [said('m3', 'right', 'Free idea', 3)] };
    await phone.send('c1', 'more');
    expect(writesTo('/api/conversations/c2/messages')).toEqual([{ content: 'more' }]);
    chat.extra.workbarn_temp_chat = false;
    await phone.send('c1', 'back');
    const created = writesTo('/api/conversations') as Array<{ extra: object }>;
    expect(created).toHaveLength(2);
    expect(created[1].extra).not.toHaveProperty('workbarn_temp_part');
    const sent = writesTo('/api/conversations/made/messages') as Array<{ content: string }>;
    expect(sent[1].content).toMatch(/^back\n\n<!--[\s\S]*User: Hello[\s\S]*User: Free idea/);
  });

  it('asks Auto before each message of an Auto conversation, and turns it off for a picked agent', async () => {
    chat.extra.workbarn_auto = true;
    route.mockResolvedValue({ backend: 'claude', model: 'sonnet', reason: 'light', ruleHit: null, parallel: true });
    await phone.send('c1', 'quick one');
    expect(route.mock.calls[0][0]).toEqual({
      rootId: 'c1',
      backend: 'claude',
      agentId: 'claude',
      model: 'opus',
      effort: 'high',
      text: 'quick one',
      hasImage: false,
    });
    expect(writesTo('/api/conversations/c1')).toEqual([
      {
        extra: { workbarn_auto_reason: 'light', workbarn_auto_rule: null },
        merge_extra: true,
      },
    ]);
    const [sent] = writesTo('/api/conversations/c1/messages') as Array<{ content: string }>;
    expect(sent.content).toContain('act as the dispatcher');
    route.mockResolvedValue({ backend: 'antigravity', model: 'neon-low', reason: 'video', ruleHit: null });
    const image = { name: 'phone-1.png', mimeType: 'image/png', data: new Uint8Array([1]) };
    backend.answers['/api/fs/upload'] = 'C:\\Temp\\phone-1.png';
    await phone.send('c1', 'watch this', {}, [image]);
    expect(route.mock.lastCall?.[0]).toMatchObject({ text: 'watch this', hasImage: true });
    expect(writesTo('/api/conversations/made/messages').at(-1)).toMatchObject({ files: [{ kind: 'upload' }] });
    expect(writesTo('/api/conversations')).toMatchObject([
      { assistant: { id: 'a-gemini' }, extra: { workbarn_auto_reason: 'video', current_model_id: 'neon-low' } },
    ]);
    // Auto does not answer: the message still goes out, to the agent that is there.
    route.mockRejectedValue(new Error('down'));
    await phone.send('c1', 'still there?');
    expect(writesTo('/api/conversations/c1/messages').at(-1)).toEqual({ content: 'still there?' });
    await phone.send('c1', 'you', { agent: 'a-claude', model: 'opus' });
    expect(writesTo('/api/conversations/c1')).toContainEqual({ extra: { workbarn_auto: false }, merge_extra: true });
  });

  it('goes on with the next login of the same CLI when Auto names one', async () => {
    chat.extra.workbarn_auto = true;
    route.mockResolvedValue({ backend: 'claude', agentId: 'claude-2', reason: 'used up', ruleHit: 'quota' });
    await phone.send('c1', 'next');
    expect(writesTo('/api/conversations')).toMatchObject([
      { assistant: { id: 'a-claude-2' }, extra: { workbarn_auto_reason: 'used up', current_model_id: 'opus' } },
    ]);
    expect(writesTo('/api/conversations/c1/messages')).toEqual([]);
  });

  it('starts an Auto conversation with the agent Auto picks', async () => {
    route.mockResolvedValue({ backend: 'antigravity', model: 'neon-low', reason: 'long', ruleHit: null });
    const choice = { agent: 'auto', search: true };
    expect(await phone.create({ workspace: '', text: 'Hi', choice })).toBe('made');
    expect(writesTo('/api/conversations')).toEqual([
      {
        name: 'Hi',
        assistant: { id: 'a-gemini', conversation_overrides: { model: 'neon-low' } },
        extra: {
          workbarn_engine: 'antigravity',
          workbarn_auto: true,
          workbarn_strong_search: true,
          workbarn_auto_reason: 'long',
          workbarn_auto_rule: null,
          current_model_id: 'neon-low',
        },
      },
    ]);
    expect(adopt).toHaveBeenCalledWith(route.mock.calls[0][0].rootId, 'made');
  });

  it('does not change the agent in the middle of a turn', async () => {
    chat.runtime = { is_processing: true, supports_midturn_delivery: true };
    await expect(phone.send('c1', 'x', { agent: 'a-gemini' })).rejects.toMatchObject({ code: 'busy' });
    await expect(phone.send('c1', 'also this')).resolves.toBeUndefined();
    expect(backend.writes.map((row) => row.path)).toEqual(['/api/conversations/c1/messages']);
  });

  it('takes only the known fields of a request', () => {
    const body = { agent: 'auto', model: '', effort: 5, search: 'yes', text: 'x' };
    expect(readChoice(body)).toEqual({ agent: 'auto' });
  });
});
