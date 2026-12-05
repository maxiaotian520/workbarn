import React, { useState } from 'react';
import { Alert, Button, Checkbox, Input, Message, Modal, Radio, Space, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useSWRConfig } from 'swr';
import type { KnowledgeProject } from '@/common/platformTypes';
import { useAuth } from '@renderer/hooks/context/AuthContext';
import type { TeamMemberDraft } from '@renderer/pages/team/components/memberPicker/TeamMemberDraftList';
import { addRecentWorkspace } from './recentWorkspaces';
import ProjectMemberPicker from './projectMembers/ProjectMemberPicker';
import { createProjectTeam, defaultProjectAssistantId, toProjectMembers } from './projectMembers/projectTeam';

type Props = { visible: boolean; onClose: () => void };
export default function ProjectCreateModal({ visible, onClose }: Props): React.ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { mutate } = useSWRConfig();
  const { user } = useAuth();
  const [mode, setMode] = useState<'new' | 'existing'>('new');
  const [name, setName] = useState('');
  const [root, setRoot] = useState('');
  const [members, setMembers] = useState<TeamMemberDraft[]>([]);
  const [leaderSelectionId, setLeaderSelectionId] = useState<string | undefined>();
  // Code rules are a per-project switch. Ticking it turns them on; leaving it empty keeps what the folder already has.
  const [code, setCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const create = async (): Promise<void> => {
    setBusy(true);
    try {
      const picked = toProjectMembers(members, leaderSelectionId);
      const project = (await window.workbarnAPI?.request('projectCreate', {
        mode,
        name,
        root,
        members: picked,
        ...(code ? { code: true } : {}),
      })) as KnowledgeProject | undefined;
      if (!project) throw new Error(t('conversation.createFailed'));
      addRecentWorkspace(project.workspace);
      await mutate('workbarn.projects');
      onClose();
      setName('');
      setRoot('');
      setMembers([]);
      setLeaderSelectionId(undefined);
      setCode(false);
      if (picked.length > 1) {
        // Two or more members: the project works as a team in its own folder.
        const userId = user?.id ?? 'system_default_user';
        try {
          const team = await createProjectTeam({
            userId,
            name: project.name,
            workspace: project.workspace,
            members: picked,
          });
          await mutate(`teams/${userId}`);
          void navigate(`/team/${team.id}`);
          return;
        } catch (error) {
          Message.error(t('update.workbarn.projectTeamFailed', { error: (error as Error).message }));
        }
      }
      void navigate('/guid', {
        state: { workspace: project.workspace, selectedAssistantId: defaultProjectAssistantId(picked) },
      });
    } catch (error) {
      Message.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={t('update.workbarn.newProject')}
      visible={visible}
      onCancel={onClose}
      onOk={() => void create()}
      okText={t('common.create')}
      cancelText={t('common.cancel')}
      confirmLoading={busy}
      okButtonProps={{ disabled: mode === 'new' ? !name.trim() : !root }}
      style={{ width: 640, maxWidth: 'calc(100vw - 32px)' }}
      unmountOnExit
    >
      <Space direction='vertical' className='w-full' size='large'>
        <Radio.Group type='button' value={mode} onChange={setMode}>
          <Radio value='new'>{t('update.workbarn.createProjectFolder')}</Radio>
          <Radio value='existing'>{t('update.workbarn.openExistingProject')}</Radio>
        </Radio.Group>
        <Alert type='info' content={t('update.workbarn.projectImportHint')} />
        {mode === 'new' ? (
          <>
            <Typography.Text>{t('update.workbarn.projectName')}</Typography.Text>
            <Input
              aria-label={t('update.workbarn.projectName')}
              data-testid='new-project-name'
              value={name}
              onChange={setName}
              maxLength={100}
            />
            <Typography.Text type='secondary'>{t('update.workbarn.projectLocationHint')}</Typography.Text>
          </>
        ) : (
          <>
            <Button
              data-testid='existing-project-folder'
              onClick={async () => {
                try {
                  const chosen = await window.workbarnAPI?.request('chooseWorkspace');
                  if (typeof chosen === 'string') setRoot(chosen);
                } catch (error) {
                  Message.error((error as Error).message);
                }
              }}
            >
              {t('update.workbarn.chooseFolder')}
            </Button>
            <Typography.Paragraph className='break-all select-text'>{root}</Typography.Paragraph>
          </>
        )}
        <Checkbox checked={code} onChange={setCode} data-testid='new-project-code-rules'>
          {t('update.workbarn.code.rulesCheckbox')}
        </Checkbox>
        <Typography.Text bold>{t('update.workbarn.projectMembers')}</Typography.Text>
        <ProjectMemberPicker
          members={members}
          leaderSelectionId={leaderSelectionId}
          onChange={(next, leader) => {
            setMembers(next);
            setLeaderSelectionId(leader);
          }}
        />
      </Space>
    </Modal>
  );
}
