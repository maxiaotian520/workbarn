import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${JSON.stringify(options)}` : key),
  }),
}));
const lineup = (count: number) =>
  [
    { selectionId: 's1', assistant: { id: 'claude', name: 'Claude' } },
    { selectionId: 's2', assistant: { id: 'codex', name: 'Codex' } },
  ].slice(0, count);
vi.mock('@/renderer/components/workspace/projectMembers/ProjectMemberPicker', () => ({
  default: ({ onChange }: { onChange: (members: unknown[], leader?: string) => void }) => (
    <div>
      <span data-testid='pick-one' onClick={() => onChange(lineup(1), 's1')} />
      <span data-testid='pick-two' onClick={() => onChange(lineup(2), 's2')} />
    </div>
  ),
}));
import GuidTeamMembers, { type GuidTeam } from '@/renderer/components/workspace/projectMembers/GuidTeamMembers';

const single = vi.fn();
function Host(): React.ReactElement {
  const [team, setTeam] = useState<GuidTeam>({ members: [] });
  return <GuidTeamMembers team={team} onTeamChange={setTeam} onSingleMember={single} />;
}
const pick = (id: string): void => {
  fireEvent.click(screen.getByTestId('guid-members'));
  fireEvent.click(screen.getByTestId(id));
  fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('members on the new conversation page', () => {
  it('one member just becomes the assistant of an ordinary conversation', () => {
    render(<Host />);
    pick('pick-one');
    expect(single).toHaveBeenCalledWith('claude');
    expect(screen.queryByTestId('guid-team-summary')).toBeNull();
  });
  it('two members show the team with its leader until it is cleared', () => {
    render(<Host />);
    pick('pick-two');
    expect(single).not.toHaveBeenCalled();
    const summary = screen.getByTestId('guid-team-summary');
    expect(summary.textContent).toContain('"leader":"Codex"');
    expect(summary.textContent).toContain('"others":"Claude"');
    expect(screen.getByTestId('guid-members').textContent).toContain('update.workbarn.guidTeamCount');
  });
});
