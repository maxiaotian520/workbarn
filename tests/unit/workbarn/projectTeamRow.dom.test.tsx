import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${JSON.stringify(options)}` : key),
  }),
}));
import { Message, Modal } from '@arco-design/web-react';
import ProjectTeamRow from '@/renderer/components/workspace/projectMembers/ProjectTeamRow';

const team = { id: 'team-1', name: 'Login bug', assistants: [{}, {}] } as never;
type ConfirmConfig = { title: string; content: string; onOk: () => Promise<void> };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const openRemove = (): ConfirmConfig => {
  let config: ConfirmConfig | undefined;
  vi.spyOn(Modal, 'confirm').mockImplementation((value) => {
    config = value as unknown as ConfirmConfig;
    return { close: vi.fn(), update: vi.fn() } as never;
  });
  fireEvent.click(screen.getByTestId('sidebar-project-team-actions'));
  fireEvent.click(screen.getByTestId('sidebar-project-team-remove'));
  if (!config) throw new Error('confirm was not shown');
  return config;
};

describe('a team row in the sidebar', () => {
  it('shows the team name and size and opens the team', () => {
    const onOpen = vi.fn();
    render(<ProjectTeamRow team={team} active={false} onOpen={onOpen} onRemove={vi.fn()} />);
    expect(screen.getByTestId('sidebar-project-team').textContent).toContain('"name":"Login bug","count":2');
    fireEvent.click(screen.getByTestId('sidebar-project-team'));
    expect(onOpen).toHaveBeenCalled();
  });

  it('asks before deleting, and deletes only when confirmed', async () => {
    const onRemove = vi.fn(async () => undefined);
    const success = vi.spyOn(Message, 'success').mockImplementation(() => () => undefined);
    render(<ProjectTeamRow team={team} active onOpen={vi.fn()} onRemove={onRemove} />);
    const config = openRemove();
    expect(config.title).toContain('"name":"Login bug"');
    expect(config.content).toBe('update.workbarn.projectTeamRemoveContent');
    // Just showing the question deletes nothing.
    expect(onRemove).not.toHaveBeenCalled();
    await config.onOk();
    expect(onRemove).toHaveBeenCalledWith('team-1');
    await waitFor(() => expect(success).toHaveBeenCalled());
  });

  it('reports a failed delete instead of claiming success', async () => {
    const error = vi.spyOn(Message, 'error').mockImplementation(() => () => undefined);
    const success = vi.spyOn(Message, 'success').mockImplementation(() => () => undefined);
    render(
      <ProjectTeamRow
        team={team}
        active={false}
        onOpen={vi.fn()}
        onRemove={vi.fn(async () => {
          throw new Error('backend down');
        })}
      />
    );
    await openRemove().onOk();
    expect(error).toHaveBeenCalledWith('update.workbarn.projectTeamRemoveFailed:{"error":"backend down"}');
    expect(success).not.toHaveBeenCalled();
  });
});
