import React from 'react';
import { Message, Switch, Tooltip, Typography } from '@arco-design/web-react';
import { Comments } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { setGroupChatEnabled, setTeamAuto, useGroupChatState } from './groupChatStore';

/**
 * The "group chat" and "Auto" switches in the team header. Group chat on: every message is answered by the members
 * together. Group chat off: you talk to one member, or with Auto on Workbarn picks the member, model and effort of
 * every message. The two exclude each other, so turning group chat on turns Auto off and greys it out.
 */
export default function GroupChatSwitch({
  teamId,
  disabled,
}: {
  teamId: string;
  disabled?: boolean;
}): React.ReactElement {
  const { t } = useTranslation();
  const { enabled, auto } = useGroupChatState(teamId);
  return (
    <span className='inline-flex items-center gap-16px'>
      <Tooltip content={t('update.workbarn.groupChatHint')}>
        <span className='inline-flex items-center gap-6px' data-testid='group-chat-switch'>
          <Comments theme='outline' size='15' fill='currentColor' />
          <Typography.Text className='text-12px whitespace-nowrap'>{t('update.workbarn.groupChat')}</Typography.Text>
          <Switch
            size='small'
            checked={enabled}
            disabled={disabled}
            onChange={(value) => {
              if (setGroupChatEnabled(teamId, value)) Message.info(t('conversation.auto.team.turnedOff'));
            }}
            aria-label={t('update.workbarn.groupChat')}
          />
        </span>
      </Tooltip>
      <Tooltip content={enabled ? t('conversation.auto.team.groupOn') : t('conversation.auto.team.hint')}>
        <span className='inline-flex items-center gap-6px' data-testid='team-auto-switch'>
          <Typography.Text className='text-12px whitespace-nowrap' type={enabled ? 'secondary' : undefined}>
            {t('conversation.auto.label')}
          </Typography.Text>
          <Switch
            size='small'
            checked={auto && !enabled}
            disabled={disabled || enabled}
            onChange={(value) => setTeamAuto(teamId, value)}
            aria-label={t('conversation.auto.label')}
          />
        </span>
      </Tooltip>
    </span>
  );
}
