import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  openUrl: vi.fn(),
  confirm: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) => (options?.name ? `${key}:${options.name}` : key),
  }),
}));
vi.mock('@/renderer/pages/conversation/Messages/question/askCard', () => ({ sendThroughSendBox: mocks.send }));
vi.mock('@/renderer/utils/platform', () => ({ openExternalUrl: mocks.openUrl }));
vi.mock('@renderer/components/Markdown', () => ({
  __esModule: true,
  default: ({ children }: { children: string }) => <pre data-testid='source'>{children}</pre>,
}));
vi.mock('@arco-design/web-react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@arco-design/web-react')>();
  return {
    ...actual,
    Modal: { ...actual.Modal, confirm: mocks.confirm },
    Message: { ...actual.Message, warning: mocks.warning, error: vi.fn() },
  };
});

import OpenUiBlock, { composeActionMessage } from '@renderer/components/Markdown/OpenUi';
import { compareCells } from '@renderer/components/Markdown/OpenUi/library';
import { niceScale } from '@renderer/components/Markdown/OpenUi/Chart';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const CHOICE = `root = Stack([card])
card = Card("Next step", [note, actions], "waiting")
note = Text("Pick one")
actions = Buttons([Button("Merge", @ToAssistant("Merge it now"), "primary"), Button("Docs", @OpenUrl("https://example.com/docs"), "secondary")])`;

describe('OpenUI block', () => {
  it('draws cards, text and buttons, and a button sends its message through the send box', async () => {
    mocks.send.mockResolvedValue('sent');
    render(<OpenUiBlock code={CHOICE} closed conversationId='conv-1' />);
    expect(await screen.findByText('Next step')).toBeTruthy();
    expect(screen.getByText('Pick one')).toBeTruthy();
    expect(screen.getByText('waiting')).toBeTruthy();
    fireEvent.click(screen.getByText('Merge'));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
    expect(mocks.send.mock.calls[0][0]).toBe('conv-1');
    expect(mocks.send.mock.calls[0][1]).toBe('Merge it now');
  });

  it('asks before opening a web link and never opens it by itself', async () => {
    mocks.openUrl.mockResolvedValue(undefined);
    render(<OpenUiBlock code={CHOICE} closed conversationId='conv-1' />);
    fireEvent.click(await screen.findByText('Docs'));
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.openUrl).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    mocks.confirm.mock.calls[0][0].onOk();
    expect(mocks.openUrl).toHaveBeenCalledWith('https://example.com/docs');
  });

  it('refuses a link that is not http(s)', async () => {
    const code = 'root = Stack([b])\nb = Buttons([Button("Run", @OpenUrl("file:///C:/Windows/system32/calc.exe"))])';
    render(<OpenUiBlock code={code} closed conversationId='conv-1' />);
    fireEvent.click(await screen.findByText('Run'));
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.warning).toHaveBeenCalledWith('messages.openUi.badLink');
  });

  it('draws a sortable table', async () => {
    const code = 'root = Stack([t])\nt = Table(["Name", "CPU %"], [["a.exe", 12.5], ["b.exe", 3]])';
    render(<OpenUiBlock code={code} closed conversationId='conv-1' />);
    expect(await screen.findByText('a.exe')).toBeTruthy();
    expect(screen.getByText('CPU %')).toBeTruthy();
    expect(screen.getByText('12.5')).toBeTruthy();
  });

  it('shows the source when a finished block has nothing to draw', async () => {
    render(<OpenUiBlock code={'this is not openui'} closed conversationId='conv-1' />);
    expect(await screen.findByText('messages.openUi.drawFailed')).toBeTruthy();
    expect(screen.getByTestId('source').textContent).toContain('this is not openui');
  });

  it('warns when no send box can take the message', async () => {
    mocks.send.mockResolvedValue('unavailable');
    render(<OpenUiBlock code={CHOICE} closed conversationId='conv-1' />);
    fireEvent.click(await screen.findByText('Merge'));
    await waitFor(() => expect(mocks.warning).toHaveBeenCalledWith('messages.openUi.sendUnavailable'));
  });
});

describe('OpenUI helpers', () => {
  it('puts form values and context under the button text', () => {
    const text = composeActionMessage(
      {
        type: 'continue_conversation',
        params: { context: { id: 7 } },
        humanFriendlyMessage: 'Submit',
        formName: 'leave',
        formState: { leave: { from: { value: '2026-12-24' }, note: { value: '' } } },
      },
      (name) => `Form ${name}:`
    );
    expect(text).toBe('Submit\n\nForm leave:\n- from: 2026-12-24\n\ncontext: {"id":7}');
  });

  it('sorts numbers as numbers and text as text', () => {
    expect(compareCells(9, 10)).toBeLessThan(0);
    expect(compareCells('9%', '10%')).toBeLessThan(0);
    expect(compareCells('1,200', '300')).toBeGreaterThan(0);
    expect(compareCells('b', 'a')).toBeGreaterThan(0);
  });

  it('picks a round value axis', () => {
    expect(niceScale(3, 58)).toEqual({ low: 0, high: 60, step: 20 });
    expect(niceScale(-5, 5).low).toBeLessThan(0);
  });
});
