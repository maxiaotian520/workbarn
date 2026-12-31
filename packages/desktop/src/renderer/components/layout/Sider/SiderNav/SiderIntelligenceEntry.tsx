import React from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Tooltip } from '@arco-design/web-react';
import { Radar } from '@icon-park/react';
import classNames from 'classnames';
import type { SiderTooltipProps } from '@renderer/utils/ui/siderTooltip';
import { useIntelBadge } from '@renderer/pages/intelligence/useIntelligence';

type SiderIntelligenceEntryProps = {
  isMobile: boolean;
  isActive: boolean;
  collapsed: boolean;
  siderTooltipProps: SiderTooltipProps;
  onClick: () => void;
};

const icon = (size: string): React.ReactElement => (
  <Radar theme='outline' size={size} fill='currentColor' className='block leading-none' style={{ lineHeight: 0 }} />
);

/** "Intelligence": what the collector found, with the number of important events since the page was last open. */
const SiderIntelligenceEntry: React.FC<SiderIntelligenceEntryProps> = ({
  isMobile,
  isActive,
  collapsed,
  siderTooltipProps,
  onClick,
}) => {
  const { t } = useTranslation();
  const unseen = useIntelBadge();
  // The open page is already showing them.
  const count = isActive ? 0 : unseen;

  if (collapsed) {
    return (
      <Tooltip {...siderTooltipProps} content={t('intelligence.title')} position='right'>
        <div
          className={classNames(
            'w-full h-34px flex items-center justify-center cursor-pointer transition-colors rd-8px text-t-primary',
            isActive ? 'bg-fill-3' : 'hover:bg-fill-3 active:bg-fill-4'
          )}
          onClick={onClick}
          data-testid='desktop-intelligence-entry'
        >
          <Badge dot count={count} offset={[2, -2]}>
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
      data-testid='desktop-intelligence-entry'
    >
      <span className='size-22px flex items-center justify-center shrink-0 text-t-primary'>{icon('16')}</span>
      <span className='collapsed-hidden flex-1 text-t-primary text-14px font-[500] leading-24px'>
        {t('intelligence.title')}
      </span>
      {count > 0 && <Badge count={count} maxCount={99} data-testid='desktop-intelligence-badge' />}
    </div>
  );
};

export default SiderIntelligenceEntry;
