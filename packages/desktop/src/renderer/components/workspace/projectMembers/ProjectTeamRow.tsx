import React from 'react';
import { Button, Dropdown, Menu, Message, Modal } from '@arco-design/web-react';
import { Delete, MoreOne, Peoples } from '@icon-park/react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import type { TTeam } from '@/common/types/team/teamTypes';

type Props = {
  team: TTeam;
  active: boolean;
  isMobile?: boolean;
  onOpen: () => void;
  /** Deletes the team (its members' team conversations, messages and tasks). */
  onRemove: (teamId: string) => Promise<void>;
};

/**
 * A project's team in the sidebar: its name and size, opening the team on click, with a "delete team" action
 * that asks first. The single-agent conversation a team continued from is not part of the team and stays.
 */
export default function ProjectTeamRow({ team, active, isMobile, onOpen, onRemove }: Props): React.ReactElement {
  const { t } = useTranslation();
  const confirmRemove = (): void => {
    Modal.confirm({
      title: t('update.workbarn.projectTeamRemoveTitle', { name: team.name }),
      content: t('update.workbarn.projectTeamRemoveContent'),
      okButtonProps: { status: 'danger' },
      onOk: async () => {
        try {
          await onRemove(team.id);
          Message.success(t('update.workbarn.projectTeamRemoved', { name: team.name }));
        } catch (error) {
          Message.error(t('update.workbarn.projectTeamRemoveFailed', { error: (error as Error)?.message }));
        }
      },
    });
  };
  const menu = (
    <Menu onClickMenuItem={(key) => key === 'remove' && confirmRemove()}>
      <Menu.Item key='remove' data-testid='sidebar-project-team-remove'>
        <span className='inline-flex items-center gap-8px' style={{ color: 'var(--danger)' }}>
          <Delete theme='outline' size='14' fill='currentColor' />
          {t('update.workbarn.projectTeamRemove')}
        </span>
      </Menu.Item>
    </Menu>
  );
  return (
    <div className='group relative flex items-center min-w-0'>
      <Button
        type='text'
        long
        data-testid='sidebar-project-team'
        className={classNames('!flex !items-center !justify-start !gap-8px !px-12px !pr-32px', {
          '!bg-fill-3 !text-t-primary': active,
        })}
        icon={<Peoples theme='outline' size='14' fill='currentColor' />}
        onClick={onOpen}
      >
        <span className='truncate'>
          {t('update.workbarn.projectTeamRowNamed', { name: team.name, count: team.assistants.length })}
        </span>
      </Button>
      <Dropdown droplist={menu} trigger='click' position='br' getPopupContainer={() => document.body}>
        <span
          aria-label={t('update.workbarn.projectTeamActions')}
          data-testid='sidebar-project-team-actions'
          className={classNames(
            'absolute right-8px top-1/2 -translate-y-1/2 flex-center cursor-pointer text-t-secondary hover:text-t-primary size-20px rd-4px',
            isMobile ? 'flex' : 'hidden group-hover:flex'
          )}
          onClick={(event) => event.stopPropagation()}
        >
          <MoreOne theme='outline' size='14' fill='currentColor' className='block leading-none' />
        </span>
      </Dropdown>
    </div>
  );
}
