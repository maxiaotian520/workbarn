import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxReminder } from '@/common/platformTypes';

const hooks = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  ensureRuntime: vi.fn(),
  listAssistants: vi.fn(),
  getConversation: vi.fn(),
  readChat: vi.fn(),
  writeChat: vi.fn(),
  agentAnswers: vi.fn(),
  claimSendRequests: vi.fn(),
  createMailConversation: vi.fn(),
  replyAgents: vi.fn(),
}));

vi.mock('@/common/adapter/ipcBridge', () => ({
  conversation: {
    sendMessage: { invoke: (...args: unknown[]) => hooks.sendMessage(...args) },
    ensureRuntime: { invoke: (...args: unknown[]) => hooks.ensureRuntime(...args) },
  },
  assistants: { list: { invoke: () => hooks.listAssistants() } },
}));
vi.mock('@renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: (id: string) => hooks.getConversation(id),
}));
// The Messages page's own modules have their tests; here they only record what the desk assistant asks of them.
vi.mock('@renderer/pages/inbox/MailAiChat', () => ({
  findChat: async (key: string) => hooks.readChat(key),
  writeChat: (...args: unknown[]) => hooks.writeChat(...args),
  agentAnswers: (id: string) => hooks.agentAnswers(id),
  claimSendRequests: (...args: unknown[]) => hooks.claimSendRequests(...args),
  createMailConversation: (...args: unknown[]) => hooks.createMailConversation(...args),
  replyAgents: (rows: unknown[]) => hooks.replyAgents(rows),
  mailChatName: (label: string, detail: { subject: string }) => `${label}: ${detail.subject}`,
  buildMailPrompt: (detail: { key: string }, request: string, kind: string, access: string) =>
    `PROMPT[${kind}|${detail.key}|${request}|${access}]`,
}));
vi.mock('@renderer/pages/inbox/InboxAssistant', () => ({
  inboxContext: (accounts: unknown[], messages: unknown[]) => `ACCESS(${accounts.length},${messages.length})`,
}));

import {
  NoMailAgentError,
  sendMailInstruction,
  watchMailInstruction,
  type MailProgress,
} from '@renderer/pages/deskAssistant/mailCommand';

const reminder = (patch: Partial<InboxReminder> = {}): InboxReminder => ({
  id: 'r1',
  key: 'gmail-me:42',
  provider: 'gmail',
  accountId: 'gmail-me',
  from: 'Bob <bob@x.com>',
  subject: 'Quote',
  reason: '',
  since: '2026-11-30T08:00:00Z',
  lastRemindedAt: null,
  nextRemindAt: '2026-11-30T12:00:00Z',
  ...patch,
});

const DETAIL = { key: 'gmail-me:42', from: 'Bob', to: [], cc: [], subject: 'Quote', receivedAt: '', body: 'Hi' };
const INBOX = { accounts: [{ id: 'gmail-me' }], messages: [{ key: 'a' }, { key: 'b' }] };
const OPTIONS = { chatLabel: 'Mail', locale: 'zh-CN' };

let sendResult: { sent: boolean; message: string } = { sent: true, message: 'Sent.' };
const request = vi.fn(async (action: string): Promise<unknown> => {
  if (action === 'inboxRead') return DETAIL;
  if (action === 'inboxStatus') return INBOX;
  if (action === 'inboxDraft') return { draftId: 'd1' };
  if (action === 'inboxSend') return sendResult;
  return null;
});
const requests = (action: string): unknown[] =>
  request.mock.calls.filter(([name]) => name === action).map((call) => (call as unknown[])[1]);

beforeEach(() => {
  sendResult = { sent: true, message: 'Sent.' };
  request.mockClear();
  for (const mock of Object.values(hooks)) mock.mockReset();
  hooks.sendMessage.mockResolvedValue({ msg_id: 'm1' });
  hooks.ensureRuntime.mockResolvedValue({});
  hooks.readChat.mockReturnValue([]);
  hooks.agentAnswers.mockResolvedValue([]);
  hooks.claimSendRequests.mockReturnValue([]);
  hooks.listAssistants.mockResolvedValue([{ id: 'claude' }, { id: 'codex' }]);
  hooks.replyAgents.mockImplementation((rows: unknown[]) => rows);
  hooks.createMailConversation.mockResolvedValue('new-conv');
  hooks.getConversation.mockResolvedValue({ id: 'x', runtime: { is_processing: false } });
  window.workbarnAPI = { request } as unknown as Window['workbarnAPI'];
});

afterEach(() => {
  vi.useRealTimers();
  delete window.workbarnAPI;
});

describe('an instruction for a message that already has an assistant conversation', () => {
  it('goes to the newest conversation about that message as the next user message', async () => {
    hooks.readChat.mockReturnValue(['first', 'latest']);
    const id = await sendMailInstruction(reminder(), 'Tell him Friday works', OPTIONS);
    expect(id).toBe('latest');
    expect(hooks.sendMessage).toHaveBeenCalledWith({
      conversation_id: 'latest',
      input: 'Tell him Friday works',
      files: [],
    });
    expect(hooks.createMailConversation).not.toHaveBeenCalled();
  });

  it('settles replies handed over earlier before the new instruction, so an old one is never sent now', async () => {
    hooks.readChat.mockReturnValue(['latest']);
    const order: string[] = [];
    hooks.claimSendRequests.mockImplementation(() => {
      order.push('claim');
      return [{ id: 'old#0', body: 'old reply' }];
    });
    hooks.sendMessage.mockImplementation(async () => {
      order.push('send');
      return {};
    });
    await sendMailInstruction(reminder(), 'Send it', OPTIONS);
    expect(order).toEqual(['claim', 'send']);
    expect(requests('inboxSend')).toEqual([]);
  });

  it('starts over with a new conversation when the remembered one was deleted', async () => {
    hooks.readChat.mockReturnValue(['deleted']);
    hooks.getConversation.mockResolvedValue(null);
    expect(await sendMailInstruction(reminder(), 'Draft a reply', OPTIONS)).toBe('new-conv');
    expect(hooks.writeChat).toHaveBeenCalledWith('gmail-me:42', ['new-conv']);
  });
});

describe('an instruction for a message without an assistant conversation', () => {
  it('creates the conversation for the first available agent with every mailbox, and remembers it', async () => {
    await sendMailInstruction(reminder(), 'Draft a reply', OPTIONS);
    expect(hooks.createMailConversation).toHaveBeenCalledWith({
      messageKey: 'gmail-me:42',
      name: 'Mail: Quote',
      locale: 'zh-CN',
      assistant: { id: 'claude' },
      accounts: INBOX.accounts,
      options: {},
    });
    expect(hooks.writeChat).toHaveBeenCalledWith('gmail-me:42', ['new-conv']);
  });

  it('sends the message itself (as untrusted data) and what the agent can reach with the first instruction', async () => {
    await sendMailInstruction(reminder(), 'Draft a reply', OPTIONS);
    expect(hooks.sendMessage).toHaveBeenCalledWith({
      conversation_id: 'new-conv',
      input: 'PROMPT[email|gmail-me:42|Draft a reply|ACCESS(1,2)]',
      files: [],
    });
  });

  it.each([
    ['teams', 'teams'],
    ['whatsapp', 'whatsapp'],
    ['outlook', 'email'],
  ] as const)('tells the agent a %s reminder is a %s', async (provider, kind) => {
    await sendMailInstruction(reminder({ provider }), 'Reply ok', OPTIONS);
    expect(hooks.sendMessage.mock.calls[0][0].input).toContain(`PROMPT[${kind}|`);
  });

  it('fails clearly, creating nothing, when no agent can work on messages', async () => {
    hooks.replyAgents.mockReturnValue([]);
    await expect(sendMailInstruction(reminder(), 'Draft a reply', OPTIONS)).rejects.toBeInstanceOf(NoMailAgentError);
    expect(hooks.createMailConversation).not.toHaveBeenCalled();
    expect(hooks.sendMessage).not.toHaveBeenCalled();
  });

  it('passes on a failure to read the message, without leaving a conversation behind', async () => {
    request.mockImplementationOnce(async () => {
      throw new Error('mailbox offline');
    });
    await expect(sendMailInstruction(reminder(), 'Draft a reply', OPTIONS)).rejects.toThrow('mailbox offline');
    expect(hooks.createMailConversation).not.toHaveBeenCalled();
  });
});

describe('following the assistant after an instruction', () => {
  const follow = (): { progress: MailProgress[]; stop: () => void } => {
    const progress: MailProgress[] = [];
    const stop = watchMailInstruction('gmail-me:42', 'conv', (update) => progress.push(update));
    return { progress, stop };
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('reports the draft once the agent has finished, and sends nothing', async () => {
    hooks.getConversation
      .mockResolvedValueOnce({ id: 'conv', runtime: { is_processing: true } })
      .mockResolvedValue({ id: 'conv', runtime: { is_processing: false } });
    hooks.agentAnswers.mockResolvedValue([{ id: 'a1', text: 'Here it is:\n```reply\nFriday works for me.\n```' }]);
    const { progress } = follow();
    await vi.advanceTimersByTimeAsync(3000);
    expect(progress).toEqual([{ phase: 'working' }]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(progress.at(-1)).toEqual({ phase: 'drafted', detail: 'Friday works for me.' });
    expect(requests('inboxSend')).toEqual([]);
  });

  it('sends a reply the agent hands over only through the mailbox’s own confirmation', async () => {
    hooks.getConversation.mockResolvedValue({ id: 'conv', runtime: { is_processing: true } });
    hooks.claimSendRequests.mockReturnValueOnce([{ id: 'a1#0', body: 'Friday works for me.' }]);
    const { progress } = follow();
    await vi.advanceTimersByTimeAsync(3000);
    expect(requests('inboxDraft')).toEqual([{ key: 'gmail-me:42', body: 'Friday works for me.' }]);
    // `byUser: false` makes the mailbox ask in its Windows dialog before anything goes out.
    expect(requests('inboxSend')).toEqual([{ key: 'gmail-me:42', draftId: 'd1', byUser: false }]);
    expect(progress).toEqual([{ phase: 'working' }, { phase: 'confirming' }, { phase: 'mailSent' }]);
  });

  it('says the reply was not sent, with the reason, when the user declines in the dialog', async () => {
    sendResult = { sent: false, message: 'Cancelled by the user.' };
    hooks.getConversation.mockResolvedValue({ id: 'conv', runtime: { is_processing: true } });
    hooks.claimSendRequests.mockReturnValueOnce([{ id: 'a1#0', body: 'Friday works.' }]);
    const { progress } = follow();
    await vi.advanceTimersByTimeAsync(3000);
    expect(progress.at(-1)).toEqual({ phase: 'notSent', reason: 'Cancelled by the user.' });
  });

  it('keeps the outcome of a send as the last word when the agent finishes afterwards', async () => {
    hooks.getConversation
      .mockResolvedValueOnce({ id: 'conv', runtime: { is_processing: true } })
      .mockResolvedValue({ id: 'conv', runtime: { is_processing: false } });
    hooks.claimSendRequests.mockReturnValueOnce([{ id: 'a1#0', body: 'Friday works.' }]);
    hooks.agentAnswers.mockResolvedValue([{ id: 'a1', text: 'Sending it now.' }]);
    const { progress } = follow();
    await vi.advanceTimersByTimeAsync(9000);
    expect(progress.at(-1)).toEqual({ phase: 'mailSent' });
  });

  it('reports a plain answer when the agent wrote no reply draft', async () => {
    hooks.getConversation
      .mockResolvedValueOnce({ id: 'conv', runtime: { is_processing: true } })
      .mockResolvedValue({ id: 'conv', runtime: { is_processing: false } });
    hooks.agentAnswers.mockResolvedValue([{ id: 'a1', text: 'He asks about Friday.\n<!--task:done-->' }]);
    const { progress } = follow();
    await vi.advanceTimersByTimeAsync(6000);
    expect(progress.at(-1)).toEqual({ phase: 'answered', detail: 'He asks about Friday.' });
  });

  it('does not take a conversation that has not started yet for a finished one', async () => {
    hooks.getConversation.mockResolvedValue({ id: 'conv', runtime: { is_processing: false } });
    const { progress } = follow();
    await vi.advanceTimersByTimeAsync(9000);
    expect(progress).toEqual([{ phase: 'working' }]);
  });

  it('stops checking once it is told to stop', async () => {
    hooks.getConversation.mockResolvedValue({ id: 'conv', runtime: { is_processing: true } });
    const { stop } = follow();
    await vi.advanceTimersByTimeAsync(3000);
    const checks = hooks.getConversation.mock.calls.length;
    stop();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(hooks.getConversation.mock.calls.length).toBe(checks);
  });
});
