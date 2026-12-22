import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ update: vi.fn(), refresh: vi.fn(), error: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/common', () => ({ ipcBridge: { conversation: { update: { invoke: mocks.update } } } }));
vi.mock('@renderer/pages/conversation/utils/conversationCache', () => ({ refreshConversationCache: mocks.refresh }));
import { Message } from '@arco-design/web-react';
import StrongSearchSwitch, {
  isStrongSearch,
  StrongSearchControl,
  StrongSearchRootContext,
  StrongSearchSendBoxSwitch,
} from '@renderer/pages/conversation/components/StrongSearchSwitch';
import { continuationOf } from '@/renderer/components/agentThread/agentThread';

const switchOf = (): HTMLElement => screen.getByRole('switch');

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('「强力搜索」 switch', () => {
  it('shows what the root stores and saves a change on the root', async () => {
    mocks.update.mockResolvedValue(true);
    mocks.refresh.mockResolvedValue(undefined);
    render(<StrongSearchSwitch root={{ id: 'root-1', extra: {} }} />);
    expect(screen.getByText('conversation.strongSearch.label')).toBeTruthy();
    expect(switchOf().getAttribute('aria-checked')).toBe('false');

    fireEvent.click(switchOf());
    expect(switchOf().getAttribute('aria-checked')).toBe('true');
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledWith('root-1'));
    expect(mocks.update).toHaveBeenCalledWith({
      id: 'root-1',
      updates: { extra: { workbarn_strong_search: true } },
      merge_extra: true,
    });
  });

  it('goes back to the stored state and says so when saving fails twice', async () => {
    mocks.update.mockRejectedValue(new Error('offline'));
    const error = vi.spyOn(Message, 'error').mockImplementation(() => () => undefined);
    render(<StrongSearchSwitch root={{ id: 'root-2', extra: { workbarn_strong_search: true } }} />);
    expect(switchOf().getAttribute('aria-checked')).toBe('true');

    fireEvent.click(switchOf());
    await waitFor(() => expect(error).toHaveBeenCalledWith('conversation.strongSearch.saveFailed'));
    expect(mocks.update).toHaveBeenCalledTimes(2);
    expect(switchOf().getAttribute('aria-checked')).toBe('true');
  });

  it('is a setting of the root: a part continued by another agent does not copy it', () => {
    expect(isStrongSearch({ extra: { workbarn_strong_search: true } })).toBe(true);
    expect(isStrongSearch({ extra: {} })).toBe(false);
    expect(isStrongSearch(undefined)).toBe(false);
    const next = continuationOf({ workspace: 'D:/work', workbarn_strong_search: true }, 'root-1', {
      id: 'codex',
      name: 'Codex',
      backend: 'codex',
    } as never);
    expect(next.extra.workbarn_strong_search).toBeUndefined();
    expect(next.extra.workbarn_thread).toBe('root-1');
  });

  it('shows in the send box only when the page provides the conversation', () => {
    const { unmount } = render(<StrongSearchSendBoxSwitch />);
    expect(screen.queryByRole('switch')).toBeNull();
    unmount();
    render(
      <StrongSearchRootContext.Provider value={{ root: { id: 'root-3', extra: { workbarn_strong_search: true } } }}>
        <StrongSearchSendBoxSwitch />
      </StrongSearchRootContext.Provider>
    );
    expect(switchOf().getAttribute('aria-checked')).toBe('true');
  });

  it('stores the choice of a group chat with every member and reloads the page that shows it', async () => {
    mocks.update.mockResolvedValue(true);
    mocks.refresh.mockResolvedValue(undefined);
    const onSaved = vi.fn();
    render(
      <StrongSearchRootContext.Provider value={{ root: { id: 'lead' }, alsoIds: ['m1', 'm2'], onSaved }}>
        <StrongSearchSendBoxSwitch />
      </StrongSearchRootContext.Provider>
    );
    fireEvent.click(switchOf());
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(mocks.update.mock.calls.map(([call]) => call.id)).toEqual(['lead', 'm1', 'm2']);
  });

  it('start page control reports the choice without saving anything', () => {
    const onChange = vi.fn();
    render(<StrongSearchControl on={false} onChange={onChange} />);
    fireEvent.click(switchOf());
    expect(onChange).toHaveBeenCalledWith(true, expect.anything());
    expect(mocks.update).not.toHaveBeenCalled();
  });
});
