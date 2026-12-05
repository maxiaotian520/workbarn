import React, { useEffect, useState } from 'react';
import { Alert, Button, Message, Modal, Space, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useSWRConfig } from 'swr';
import type { ProjectMember } from '@/common/platformTypes';
import type { TTeam } from '@/common/types/team/teamTypes';
import { useAuth } from '@renderer/hooks/context/AuthContext';
import type { TeamMemberDraft } from '@renderer/pages/team/components/memberPicker/TeamMemberDraftList';
import { SIDEBAR_PROJECTS_SWR_KEY } from '../useSidebarProjects';
import ProjectMemberPicker from './ProjectMemberPicker';
import { createProjectTeam, toProjectMembers } from './projectTeam';

type Props = {
  visible: boolean;
  onClose: () => void;
  project: { workspace: string; displayName: string; members?: ProjectMember[] };
  /** Teams already working in this project's folder. */
  teams: TTeam[];
};

const drafts = (members: ProjectMember[] = []): TeamMemberDraft[] =>
  members.map((member, index) => ({
    selectionId: `${member.assistantId}-${index}`,
    assistant: { id: member.assistantId, name: member.name, backend: member.backend },
  }));

/**
 * Change who works on a project. A project that already has a team manages its members on the team
 * page; otherwise picking two or more members turns the project into a team.
 */
export default function ProjectMembersModal({ visible, onClose, project, teams }: Props): React.ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { mutate } = useSWRConfig();
  const { user } = useAuth();
  const [members, setMembers] = useState<TeamMemberDraft[]>([]);
  const [leaderSelectionId, setLeaderSelectionId] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!visible) return;
    const initial = drafts(project.members);
    setMembers(initial);
    const leader = project.members?.findIndex((member) => member.leader) ?? -1;
    setLeaderSelectionId(initial[Math.max(0, leader)]?.selectionId);
  }, [visible, project.members]);
  const team = teams[0];
  const save = async (): Promise<void> => {
    setBusy(true);
    try {
      const picked = toProjectMembers(members, leaderSelectionId);
      await window.workbarnAPI?.request('projectMembers', { root: project.workspace, members: picked });
      await mutate(SIDEBAR_PROJECTS_SWR_KEY);
      if (picked.length > 1) {
        const userId = user?.id ?? 'system_default_user';
        const created = await createProjectTeam({
          userId,
          name: project.displayName,
          workspace: project.workspace,
          members: picked,
        });
        await mutate(`teams/${userId}`);
        void navigate(`/team/${created.id}`);
      }
      onClose();
    } catch (error) {
      Message.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={t('update.workbarn.projectMembersTitle', { name: project.displayName })}
      visible={visible}
      onCancel={onClose}
      onOk={() => void (team ? onClose() : save())}
      okText={team ? t('common.close') : t('common.save')}
      cancelText={t('common.cancel')}
      confirmLoading={busy}
      style={{ width: 600, maxWidth: 'calc(100vw - 32px)' }}
      unmountOnExit
    >
      {team ? (
        <Space direction='vertical' className='w-full' size='medium'>
          <Alert type='info' content={t('update.workbarn.projectHasTeam', { name: team.name })} />
          <Typography.Text type='secondary'>
            {team.assistants.map((member) => member.assistant_name).join(' · ')}
          </Typography.Text>
          <Button
            type='primary'
            data-testid='project-open-team'
            onClick={() => {
              onClose();
              void navigate(`/team/${team.id}`);
            }}
          >
            {t('update.workbarn.projectOpenTeam')}
          </Button>
        </Space>
      ) : (
        <ProjectMemberPicker
          members={members}
          leaderSelectionId={leaderSelectionId}
          onChange={(next, leader) => {
            setMembers(next);
            setLeaderSelectionId(leader);
          }}
        />
      )}
    </Modal>
  );
}
