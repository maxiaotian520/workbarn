import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildEditedInput, CATCH_UP_INTRO, DIRECT_NOTE, JOINED_CONVERSATION_INTRO } from '@/common/chat/agentHandOff';
import { PhoneConversations } from '@process/services/workbarn/phone/conversations';
import { groupItems } from '@process/services/workbarn/phone/groupChat';
import { draftNote, integrateNote, reviewNote } from '@/renderer/pages/team/groupChat/groupRound';
import { startBackend } from './phoneBackend';

const text = (id: string, position: string, content: string, at: number, more: object = {}) => ({
  id,
  type: 'text',
  position,
  created_at: at,
  content: { content, ...more },
});
const member = (slot: string, name: string, conversation: string, role: string) => ({
  slot_id: slot,
  name,
  role,
  conversation_id: conversation,
  assistant_id: `a-${slot}`,
  assistant_backend: slot,
  pending_confirmations: 0,
});
const cursor = (value: string): unknown =>
  JSON.parse(Buffer.from(decodeURIComponent(value).replace(/^v1\./, ''), 'base64url').toString());

let folder: string;
let backend: Awaited<ReturnType<typeof startBackend>>;
let phone: PhoneConversations;
const prepare = vi.fn(async (_endpoint: string, body: unknown) => body);

/** The chat "Splats" grew into the team t1 (Codex leads, Claude); t2 was started as a team; `gone` was in t1. */
beforeEach(async () => {
  folder = mkdtempSync(path.join(tmpdir(), 'phone-groups-'));
  const database = path.join(folder, 'core.db');
  const rows: Record<string, { extra: object } & Record<string, unknown>> = {
    source: { name: 'Splats', modified_at: 10, extra: { workspace: 'W:/cad', workbarn_team_id: 't1' } },
    lead: { modified_at: 50, extra: { teamId: 't1' } },
    mate: { modified_at: 70, extra: { teamId: 't1' } },
    gone: { modified_at: 20, assistant: { name: 'Gemini' }, extra: { workbarn_former_team_id: 't1' } },
    solo: { modified_at: 40, extra: { teamId: 't2' } },
    plain: { name: 'Plain', modified_at: 60, extra: { workspace: 'W:/cad' } },
  };
  const db = new DatabaseSync(database);
  db.exec('CREATE TABLE conversations (id TEXT, extra TEXT, created_at INTEGER)');
  for (const [id, row] of Object.entries(rows))
    db.prepare('INSERT INTO conversations VALUES (?, ?, 1)').run(id, JSON.stringify(row.extra));
  db.close();
  const conversations = Object.entries(rows).map(([id, row]) => ({ id, status: 'finished', ...row }));
  const t1 = {
    id: 't1',
    name: 'Splats team',
    workspace: 'W:/cad',
    assistants: [member('codex', 'Codex', 'lead', 'lead'), member('claude', 'Claude', 'mate', 'teammate')],
  };
  const t2 = { id: 't2', name: 'Printers', workspace: 'W:/p', assistants: [member('codex', 'Codex', 'solo', 'lead')] };
  backend = await startBackend({
    '/api/conversations': { items: conversations },
    ...Object.fromEntries(conversations.map((row) => [`/api/conversations/${row.id}`, row])),
    '/api/teams': [t1, t2],
    '/api/teams/t1': t1,
    '/api/teams/t2': t2,
    '/api/conversations/source/messages': {
      items: [text('s1', 'right', 'Old question', 1), text('s2', 'left', 'Old answer', 2)],
    },
    '/api/conversations/gone/messages': { items: [text('g1', 'left', 'I looked it up', 12)] },
    '/api/conversations/lead/messages': {
      items: [text('l1', 'right', 'What are splats?', 20), text('l2', 'left', 'Points', 30)],
    },
    '/api/conversations/mate/messages': { items: [] },
    '/api/conversations/solo/messages': { items: [] },
  });
  prepare.mockClear();
  phone = new PhoneConversations({
    backendPort: () => backend.port,
    projectName: (workspace) => workspace,
    database,
    prepare,
    task: () => null,
    stopFollowing: () => {},
    t: (key) => key,
  });
});
afterEach(async () => {
  await backend.close();
  rmSync(folder, { recursive: true, force: true });
});

const sent = () => backend.writes.find((write) => write.path.endsWith('/messages'))!;

describe('group chats on the phone', () => {
  it('lists a group chat once, as the conversation it grew out of, and none of its members', async () => {
    expect(
      (await phone.listForGroups()).map(({ id, title, project, updatedAt }) => [id, title, project, updatedAt])
    ).toEqual([
      ['source', 'Splats', 'W:/cad', 70],
      ['plain', 'Plain', 'W:/cad', 60],
      ['t2', 'Printers', 'W:/p', 40],
    ]);
  });

  it('still lists the other conversations when the teams cannot be read', async () => {
    delete backend.answers['/api/teams'];
    expect((await phone.listForGroups()).map((row) => row.id)).toEqual(['plain']);
  });

  it('shows the earlier conversation and everybody in it as one chat, with who said what', async () => {
    const view = await phone.read('source');
    expect(view.messages.map((message) => [message.id, message.from])).toEqual([
      ['s1', undefined],
      ['s2', undefined],
      ['g1', 'Gemini'],
      ['l1', undefined],
      ['l2', 'Codex'],
    ]);
    expect(view).toMatchObject({ id: 'source', state: 'idle', older: '', canSend: true });
    expect((await phone.read('t2')).messages).toEqual([]);
  });

  it('leaves no gap where one member has more than was read, and goes on before it', async () => {
    backend.answers['/api/conversations/mate/messages'] = {
      items: [text('c1', 'left', 'New', 25)],
      has_more_before: true,
    };
    const view = await phone.read('source');
    expect(view.messages.map((message) => message.id)).toEqual(['c1', 'l2']);
    expect(view.older).toBe('~25');
    backend.reads.length = 0;
    backend.answers['/api/conversations/mate/messages'] = { items: [] };
    await phone.read('source', view.older);
    const before = backend.reads.find((url) => url.includes('/mate/messages'))!.split('before=')[1];
    expect(cursor(before)).toEqual({ created_at: 25, id: '0' });
    expect((await phone.read('source', 'source|')).messages.map((message) => message.id)).toEqual(['s1', 's2']);
    await expect(phone.read('source', '~x')).rejects.toMatchObject({ code: 'invalid' });
  });

  it('hides the requests of a group round and what members tell each other', () => {
    const asked = (id: string, note: string, at: number) => text(id, 'right', buildEditedInput('Please', note), at);
    const items = groupItems([
      {
        member: { slotId: 'codex', name: 'Codex', conversationId: 'lead' },
        rows: [
          asked('q', draftNote(['Claude']), 1),
          text('draft', 'left', 'Draft', 2),
          asked('f', integrateNote([{ name: 'Claude', text: 'Write your review yourself' }]), 5),
          text('final', 'left', 'Final', 6),
        ],
      },
      {
        member: { slotId: 'claude', name: 'Claude', conversationId: 'mate' },
        rows: [
          asked('r', reviewNote('Q', 'Codex', 'Write the final answer for the user'), 3),
          text('review', 'left', 'Review', 4),
          text('tell', 'left', 'Psst', 7, { teammate_message: true }),
          text('limit', 'left', "You've hit your weekly limit · resets Monday", 8),
        ],
      },
    ]);
    expect(items.map(({ message, kind, phase }) => [message.id, kind, phase])).toEqual([
      ['q', 'user', ''],
      ['draft', 'reply', ''],
      ['r', 'asked', 'review'],
      ['review', 'reply', 'review'],
      ['f', 'asked', 'final'],
      ['final', 'reply', 'final'],
    ]);
  });

  it('sends to the member the user is talking to, with project memory', async () => {
    await phone.send('source', 'And meshes?');
    expect(backend.writes.map((write) => write.path)).toEqual(['/api/teams/t1/session', '/api/teams/t1/messages']);
    expect(prepare).toHaveBeenCalledWith('/api/teams/t1/messages', expect.anything());
    const { content } = sent().body as { content: string };
    expect(content).toBe(buildEditedInput('And meshes?', DIRECT_NOTE));
  });

  it('sends to a member that is named or picked, and tells it what it has not seen', async () => {
    await phone.send('source', '@claude check that');
    expect(sent().path).toBe('/api/teams/t1/agents/claude/messages');
    const { content } = sent().body as { content: string };
    expect(content).toContain(JOINED_CONVERSATION_INTRO);
    expect(content).toContain('User: Old question');
    expect(content).toContain(CATCH_UP_INTRO);
    expect(content).toContain('User → Codex: What are splats?\n\nCodex: Points');
    backend.writes.length = 0;
    await phone.send('source', 'Go', { agent: 'claude' });
    expect(sent().path).toBe('/api/teams/t1/agents/claude/messages');
    await expect(phone.send('source', 'Go', { agent: 'a-stranger' })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('gives a picture to the member that answers, and names it in the chat', async () => {
    const stored = 'C:\\Temp\\workbarn\\mate\\phone-1.png';
    backend.answers['/api/fs/upload'] = stored;
    const image = { name: 'phone-1.png', mimeType: 'image/png', data: new Uint8Array([1]) };
    await phone.send('source', '@Claude look', {}, [image]);
    const upload = backend.writes.find((write) => write.path === '/api/fs/upload');
    expect(upload?.body).toMatch(/name="conversation_id"\s+mate\s/);
    expect(sent()).toMatchObject({
      path: '/api/teams/t1/agents/claude/messages',
      body: { files: [{ kind: 'upload', path: stored }] },
    });
    backend.answers['/api/conversations/mate/messages'] = {
      items: [text('c1', 'right', `@Claude look\n\n[[WORKBARN_FILES]]\n${stored}`, 40)],
    };
    expect((await phone.read('source')).messages.at(-1)).toMatchObject({
      text: '@Claude look',
      files: ['phone-1.png'],
    });
  });

  it('offers only the members as those who can answer', async () => {
    const setup = await phone.setup('source');
    expect(setup).toMatchObject({ agent: 'codex', by: 'Codex', search: false });
    expect(setup.agents?.map(({ id, name }) => [id, name])).toEqual([
      ['codex', 'Codex'],
      ['claude', 'Claude'],
    ]);
  });

  it('passes the answer to a request on to the member that asked', async () => {
    const mate = backend.answers['/api/conversations/mate'] as { runtime?: object };
    mate.runtime = { pending_confirmations: 1, is_processing: true };
    const options = [{ value: 'proceed_once', label: 'allow' }];
    backend.answers['/api/conversations/mate/confirmations'] = [{ call_id: 'c1', title: 'Run', options }];
    expect(await phone.read('source')).toMatchObject({
      state: 'approval',
      approvals: [{ id: 'c1', title: 'Claude: Run' }],
    });
    await phone.approve('source', 'c1', 'proceed_once');
    expect(backend.writes[0].path).toBe('/api/conversations/mate/confirmations/c1/confirm');
  });

  it('holds back replies that still grow while several members work', async () => {
    for (const id of ['lead', 'mate'])
      (backend.answers[`/api/conversations/${id}`] as { runtime?: object }).runtime = { is_processing: true };
    backend.answers['/api/conversations/mate/messages'] = {
      items: [text('c1', 'left', 'Done part', 31), text('c2', 'left', 'Half a sen', 32)],
    };
    const ids = async () => (await phone.read('source')).messages.map((message) => message.id);
    expect((await ids()).slice(-2)).toEqual(['l1', 'c1']);
    (backend.answers['/api/conversations/lead'] as { runtime?: object }).runtime = {};
    expect((await ids()).slice(-3)).toEqual(['l2', 'c1', 'c2']);
  });

  it('stops every member', async () => {
    await phone.stop('source');
    expect(backend.writes).toEqual([{ path: '/api/teams/t1/stop', body: {} }]);
  });

  it.each(['lead', 'gone', 'missing'])('does not open %s on its own', async (id) => {
    await expect(phone.read(id)).rejects.toMatchObject({ code: 'notFound' });
  });
});
