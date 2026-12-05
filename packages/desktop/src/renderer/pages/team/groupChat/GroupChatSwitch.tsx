import React from 'react';
import { Switch, Tooltip, Typography } from '@arco-design/web-react';
import { Comments } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { setGroupChatEnabled, useGroupChatState } from './groupChatStore';

/** The "group chat" switch in the team header: on, every message is answered by the members together. */
export default function GroupChatSwitch({
  teamId,
  disabled,
}: {
  teamId: string;
  disabled?: boolean;
}): React.ReactElement {
  const { t } = useTranslation();
  const { enabled } = useGroupChatState(teamId);
  return (
    <Tooltip content={t('update.workbarn.groupChatHint')}>
      <span className='inline-flex items-center gap-6px' data-testid='group-chat-switch'>
        <Comments theme='outline' size='15' fill='currentColor' />
        <Typography.Text className='text-12px whitespace-nowrap'>{t('update.workbarn.groupChat')}</Typography.Text>
        <Switch
          size='small'
          checked={enabled}
          disabled={disabled}
          onChange={(value) => setGroupChatEnabled(teamId, value)}
          aria-label={t('update.workbarn.groupChat')}
        />
      </span>
    </Tooltip>
  );
}
