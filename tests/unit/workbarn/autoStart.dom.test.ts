import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoDecision } from '@/common/platformTypes';
import type { Assistant } from '@/common/types/agent/assistantTypes';

vi.mock('@/common', () => ({ ipcBridge: {} }));
vi.mock('@/renderer/hooks/agent/useAcpConfigOptions', () => ({
  deriveSelectOption: vi.fn(),
  revalidateAcpConfigOptions: vi.fn(),
}));
vi.mock('@/renderer/hooks/mcp/catalog', () => ({ toSessionMcpServer: (server: { id: string }) => server }));
vi.mock('@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync', () => ({
  appDockOf: () => undefined,
}));

import { AUTO_DISPATCH_NOTE, adoptAutoDecision, autoStartChoice } from '@/renderer/components/agentThread/autoAgent';
import { WORKBARN_CONTEXT_START, stripWorkbarnContext } from '@/common/platformTypes';
import {
  appConversationRequest,
  appFirstMessage,
} from '@/renderer/pages/settings/Workbarn/SelfImprovementPage/Apps/appChat';

const agent = (id: string, backend: string): Assistant =>
  ({ id, name: id, agent: { type: 'acp', acp_backend: backend } }) as unknown as Assistant;
const claude = agent('claude', 'claude');
const codex = agent('codex', 'codex');

const decision = (overrides: Partial<AutoDecision>): AutoDecision => ({
  backend: 'claude',
  reason: 'long request',
  ruleHit: null,
  latencyMs: 5,
  ...overrides,
});

let request: ReturnType<typeof vi.fn>;
beforeEach(() => {
  request = vi.fn();
  (window as unknown as { workbarnAPI: unknown }).workbarnAPI = { request };
});
afterEach(() => {
  delete (window as unknown as { workbarnAPI?: unknown }).workbarnAPI;
});

describe('Auto in a start composer (before the conversation exists)', () => {
  it('asks under a provisional id and starts with the brand, model and effort Auto picked', async () => {
    request.mockResolvedValue(decision({ backend: 'codex', model: 'gpt-6.1-sol', effort: 'high', reason: 'drawing' }));
    const picked = await autoStartChoice({
      agents: [claude, codex],
      assistant: claude,
      text: 'Draw a logo',
      files: [{ kind: 'upload', path: 'C:/a.png' }] as never,
      decisionId: 'auto-start-1',
    });
    expect(request).toHaveBeenCalledWith('autoRoute', {
      rootId: 'auto-start-1',
      backend: 'claude',
      text: 'Draw a logo',
      hasImage: true,
    });
    expect(picked).toEqual({
      assistant: codex,
      model: 'gpt-6.1-sol',
      thoughtLevel: 'high',
      extra: { workbarn_auto: true, workbarn_auto_reason: 'drawing', workbarn_auto_rule: null },
      note: undefined,
      decisionId: 'auto-start-1',
    });
  });

  it('says when a video or audio file is attached', async () => {
    request.mockResolvedValue(decision({ backend: 'claude' }));
    const start = (file: string) =>
      autoStartChoice({
        agents: [claude],
        assistant: claude,
        text: 'What is said here?',
        files: [{ kind: 'upload', path: file }] as never,
      });
    await start('C:/talk.MP4');
    await start('C:/memo.m4a');
    await start('C:/notes.md');
    expect(request.mock.calls.map(([, body]) => (body as { hasMedia?: boolean }).hasMedia)).toEqual([
      true,
      true,
      undefined,
    ]);
  });

  it('a big job gets the dispatcher note; an unusable brand keeps the agent shown without foreign settings', async () => {
    request.mockResolvedValue(decision({ backend: 'codex', model: 'gpt-6.1-sol', parallel: true }));
    const picked = await autoStartChoice({ agents: [claude], assistant: claude, text: 'Big job', files: [] });
    expect(picked.assistant).toBe(claude);
    expect(picked.model).toBeUndefined();
    expect(picked.note).toBe(AUTO_DISPATCH_NOTE);
    expect(picked.decisionId).toMatch(/^auto-start-/);
  });

  it('without an answer the conversation is still an Auto conversation with the agent shown', async () => {
    request.mockRejectedValue(new Error('down'));
    const picked = await autoStartChoice({ agents: [claude, codex], assistant: claude, text: 'Hi', files: [] });
    expect(picked).toMatchObject({ assistant: claude, extra: { workbarn_auto: true } });
    expect(picked.model).toBeUndefined();
  });

  it('moves the decision to the created conversation', async () => {
    request.mockResolvedValue(1);
    await adoptAutoDecision('auto-start-1', 'conv-1');
    expect(request).toHaveBeenCalledWith('autoAdopt', { from: 'auto-start-1', to: 'conv-1' });
  });

  it('never rejects, also when the request fails or does not start', async () => {
    request.mockRejectedValue(new Error('backend gone'));
    await expect(adoptAutoDecision('a', 'b')).resolves.toBeUndefined();
    request.mockReturnValue(undefined);
    await expect(adoptAutoDecision('a', 'b')).resolves.toBeUndefined();
  });
});

describe('app 「项目对话」 start', () => {
  const context = { context: 'App rules', mcp: [], missing: [], permission: 'agent' } as never;

  it('stores the start composer extra on the conversation', () => {
    const params = appConversationRequest({
      app: { id: 'study', name: 'Study', workspace: 'D:/Workbarn/Job-Seeking' } as never,
      choice: { assistant: claude, request: 'Hi', files: [], extra: { workbarn_auto: true } },
      context,
      servers: [],
      locale: 'zh-CN',
      fallbackName: 'Study',
    });
    expect(params.extra).toMatchObject({ workbarn_app: 'study', workbarn_auto: true });
  });

  it('hides the app rules and Auto note after the visible request', () => {
    const message = appFirstMessage('Polish my resume', context, 'Dispatcher note');
    expect(message.startsWith(`Polish my resume\n\n${WORKBARN_CONTEXT_START}`)).toBe(true);
    expect(message.indexOf('App rules')).toBeLessThan(message.indexOf('Dispatcher note'));
    expect(stripWorkbarnContext(message).trim()).toBe('Polish my resume');
    expect(appFirstMessage('Hi', { context: '' } as never)).toBe('Hi');
  });
});
