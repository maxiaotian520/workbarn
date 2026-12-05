import React from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Tooltip } from '@arco-design/web-react';
import { Mail } from '@icon-park/react';
import classNames from 'classnames';
import type { SiderTooltipProps } from '@renderer/utils/ui/siderTooltip';
import { useInbox } from '@renderer/pages/inbox/useInbox';

type SiderInboxEntryProps = {
  isMobile: boolean;
  isActive: boolean;
  collapsed: boolean;
  siderTooltipProps: SiderTooltipProps;
  onClick: () => void;
};

const icon = (size: string): React.ReactElement => (
  <Mail theme='outline' size={size} fill='currentColor' className='block leading-none' style={{ lineHeight: 0 }} />
);

/** "Messages": every mailbox and chat in one list, with the number of unread messages that are not ads. */
const SiderInboxEntry: React.FC<SiderInboxEntryProps> = ({
  isMobile,
  isActive,
  collapsed,
  siderTooltipProps,
  onClick,
}) => {
  const { t } = useTranslation();
  const { data } = useInbox();
  // Unread, not "arrived since last visit": the badge clears as messages are read, and ads never count.
  const count = data?.unreadCount ?? 0;

  if (collapsed) {
    return (
      <Tooltip {...siderTooltipProps} content={t('update.inbox.title')} position='right'>
        <div
          className={classNames(
            'w-full h-34px flex items-center justify-center cursor-pointer transition-colors rd-8px text-t-primary',
            isActive ? 'bg-fill-3' : 'hover:bg-fill-3 active:bg-fill-4'
          )}
          onClick={onClick}
          data-testid='desktop-inbox-entry'
        >
          <Badge dot={count > 0} offset={[2, -2]}>
            {icon('20')}
          </Badge>
        </div>
      </Tooltip>
    );
  }

  return (
    <div
      className={classNames(
        'box-border group h-34px w-full flex items-center justify-start gap-8px ps-10px pe-8px rd-0.5rem cursor-pointer shrink-0 transition-all text-t-primary',
        isMobile && 'sider-action-btn-mobile',
        isActive ? 'bg-fill-3' : 'hover:bg-fill-3 active:bg-fill-4'
      )}
      onClick={onClick}
      data-testid='desktop-inbox-entry'
    >
      <span className='size-22px flex items-center justify-center shrink-0 text-t-primary'>{icon('16')}</span>
      <span className='collapsed-hidden flex-1 text-t-primary text-14px font-[500] leading-24px'>
        {t('update.inbox.title')}
      </span>
      {count > 0 && <Badge count={count} maxCount={99} data-testid='desktop-inbox-badge' />}
    </div>
  );
};

export default SiderInboxEntry;
