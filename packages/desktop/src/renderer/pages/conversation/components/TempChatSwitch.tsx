import React, { createContext, useContext } from 'react';
import { Switch, Tooltip, Typography } from '@arco-design/web-react';
import { MessageOne } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { TempChat } from '@renderer/pages/conversation/hooks/useTempChat';

/** 「临时聊天」 of the conversation the surrounding page shows; the send box under it shows the switch. */
export const TempChatContext = createContext<(TempChat & { testId?: string }) | null>(null);

/** The 「临时聊天」 control (icon, label, switch); start pages keep its value until the conversation exists. */
export function TempChatControl({
  on,
  onChange,
  testId = 'temp-chat-switch',
}: {
  on: boolean;
  onChange: (value: boolean) => void;
  testId?: string;
}): React.ReactElement {
  const { t } = useTranslation();
  return (
    <Tooltip content={t('conversation.tempChat.tooltip')}>
      <span className='inline-flex items-center gap-6px text-t-secondary' data-testid={testId}>
        <MessageOne theme='outline' size='14' fill='currentColor' />
        <Typography.Text className='text-12px whitespace-nowrap'>{t('conversation.tempChat.label')}</Typography.Text>
        <Switch size='small' checked={on} onChange={onChange} aria-label={t('conversation.tempChat.label')} />
      </span>
    </Tooltip>
  );
}

/** The switch for the conversation the surrounding page provides, or nothing (mobile, read-only). */
export default function TempChatSendBoxSwitch(): React.ReactElement | null {
  const slot = useContext(TempChatContext);
  return slot ? <TempChatControl on={slot.on} onChange={slot.setOn} testId={slot.testId} /> : null;
}
