import React, { useState } from 'react';
import { Button, Typography } from '@arco-design/web-react';
import { Plus } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { useTeamAssistantOptions } from '@renderer/pages/team/hooks/useTeamAssistantOptions';
import type { TeamAssistantOption } from '@renderer/pages/team/components/assistantSelectUtils';
import TeamAssistantPickerDropdown from '@renderer/pages/team/components/memberPicker/TeamAssistantPickerDropdown';
import TeamMemberDraftList, {
  type TeamMemberDraft,
} from '@renderer/pages/team/components/memberPicker/TeamMemberDraftList';

type Props = {
  members: TeamMemberDraft[];
  leaderSelectionId?: string;
  onChange: (members: TeamMemberDraft[], leaderSelectionId?: string) => void;
};

/** Pick a project's assistants: one works alone, two or more become a team led by the marked member. */
export default function ProjectMemberPicker({ members, leaderSelectionId, onChange }: Props): React.ReactElement {
  const { t, i18n } = useTranslation();
  const { assistants } = useTeamAssistantOptions(i18n?.language ?? 'en-US');
  const [open, setOpen] = useState(false);
  const add = (assistant: TeamAssistantOption): void => {
    const draft = { selectionId: `${assistant.id}-${Date.now()}-${Math.random().toString(36).slice(2)}`, assistant };
    onChange([...members, draft], leaderSelectionId ?? draft.selectionId);
    setOpen(false);
  };
  const remove = (selectionId: string): void => {
    const next = members.filter((member) => member.selectionId !== selectionId);
    onChange(next, leaderSelectionId === selectionId ? next[0]?.selectionId : leaderSelectionId);
  };
  return (
    <div className='flex flex-col gap-8px' data-testid='project-member-picker'>
      <TeamMemberDraftList
        members={members}
        leaderSelectionId={leaderSelectionId}
        onLeaderChange={(selectionId) => onChange(members, selectionId)}
        onRemove={remove}
        listBoxClassName='!max-h-[28vh]'
        headerAction={
          <TeamAssistantPickerDropdown
            assistants={assistants}
            onSelect={add}
            visible={open}
            onVisibleChange={setOpen}
            testIdPrefix='project-member'
            panelTestId='project-member-options'
            emptyText={t('team.create.noSupportedAgents')}
          >
            <Button
              type='outline'
              size='small'
              icon={<Plus theme='outline' size='14' fill='currentColor' />}
              data-testid='project-add-member'
            >
              {t('team.addMember.title')}
            </Button>
          </TeamAssistantPickerDropdown>
        }
      />
      <Typography.Text type='secondary' className='text-12px'>
        {members.length > 1
          ? t('update.workbarn.projectTeamHint', { count: members.length })
          : t('update.workbarn.projectSoloHint')}
      </Typography.Text>
    </div>
  );
}
