import React, { useState } from 'react';
import { Button, Modal, Tag, Typography } from '@arco-design/web-react';
import { Peoples } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { TeamMemberDraft } from '@renderer/pages/team/components/memberPicker/TeamMemberDraftList';
import ProjectMemberPicker from './ProjectMemberPicker';

export type GuidTeam = { members: TeamMemberDraft[]; leaderSelectionId?: string };

type Props = {
  team: GuidTeam;
  /** Two or more members: the next send starts a team. */
  onTeamChange: (team: GuidTeam) => void;
  /** Exactly one member: it simply becomes the conversation's assistant. */
  onSingleMember: (assistantId: string) => void;
};

/** "Members" on the new-conversation page: one member chats alone, two or more start a team. */
export default function GuidTeamMembers({ team, onTeamChange, onSingleMember }: Props): React.ReactElement {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  const [draft, setDraft] = useState<GuidTeam>(team);
  const leader = team.members.find((member) => member.selectionId === team.leaderSelectionId) ?? team.members[0];
  const save = (): void => {
    setVisible(false);
    if (draft.members.length === 1) {
      onTeamChange({ members: [] });
      onSingleMember(draft.members[0].assistant.id);
      return;
    }
    onTeamChange(draft.members.length > 1 ? draft : { members: [] });
  };
  return (
    <>
      <Button
        icon={<Peoples theme='outline' size={16} />}
        data-testid='guid-members'
        onClick={() => {
          setDraft(team);
          setVisible(true);
        }}
      >
        {team.members.length > 1
          ? t('update.workbarn.guidTeamCount', { count: team.members.length })
          : t('update.workbarn.projectMembers')}
      </Button>
      {team.members.length > 1 && (
        <Tag closable data-testid='guid-team-summary' onClose={() => onTeamChange({ members: [] })}>
          {t('update.workbarn.guidTeamSummary', {
            leader: leader?.assistant.name,
            others: team.members
              .filter((member) => member !== leader)
              .map((member) => member.assistant.name)
              .join(', '),
          })}
        </Tag>
      )}
      <Modal
        title={t('update.workbarn.projectMembers')}
        visible={visible}
        onCancel={() => setVisible(false)}
        onOk={save}
        okText={t('common.save')}
        cancelText={t('common.cancel')}
        style={{ width: 600, maxWidth: 'calc(100vw - 32px)' }}
        unmountOnExit
      >
        <Typography.Paragraph type='secondary'>{t('update.workbarn.guidTeamHint')}</Typography.Paragraph>
        <ProjectMemberPicker
          members={draft.members}
          leaderSelectionId={draft.leaderSelectionId}
          onChange={(members, leaderSelectionId) => setDraft({ members, leaderSelectionId })}
        />
      </Modal>
    </>
  );
}
