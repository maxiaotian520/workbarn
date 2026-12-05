import React from 'react';
import { Badge, Dropdown, Menu, Tag } from '@arco-design/web-react';
import { More } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { DeviceView } from '@/common/fleet/ipcTypes';
import { deviceWarning, metricChips, statusLabelKey } from '@/common/fleet/viewModel';
import { deskSessionUntil, maintWindowUntil } from '@/common/fleet/viewModelV06';
import styles from './Fleet.module.css';
import classNames from 'classnames';

export type DeviceAction = 'rename' | 'email' | 'pause' | 'resume' | 'remove';

type Props = {
  device: DeviceView;
  onOpen: (id: string) => void;
  onAction: (action: DeviceAction, device: DeviceView) => void;
};

/** One computer in the fleet card wall: identity (IP / hostname / account /
 *  email), online status and key metrics. Offline cards are greyed out. */
export default function DeviceCard({ device, onOpen, onAction }: Props): React.ReactElement {
  const { t } = useTranslation();
  const chips = metricChips(device);
  const warn = deviceWarning(device);
  const offline = device.status !== 'online';

  const line = (label: string, value?: string) =>
    value ? (
      <div className={styles.infoLine}>
        <span className={styles.infoLabel}>{label}</span>
        <span className={styles.infoValue}>{value}</span>
      </div>
    ) : null;

  return (
    <div
      className={classNames(styles.card, offline && styles.cardOffline)}
      role='button'
      tabIndex={0}
      onClick={() => onOpen(device.id)}
      onKeyDown={(e) => e.key === 'Enter' && onOpen(device.id)}
    >
      <div className={styles.cardHead}>
        <span className={styles.name}>{device.name}</span>
        <div onClick={(e) => e.stopPropagation()}>
          <Dropdown
            trigger='click'
            droplist={
              <Menu onClickMenuItem={(key) => onAction(key as DeviceAction, device)}>
                <Menu.Item key='rename'>{t('fleet.device.rename')}</Menu.Item>
                <Menu.Item key='email'>{t('fleet.device.setEmail')}</Menu.Item>
                {device.paused ? (
                  <Menu.Item key='resume'>{t('fleet.device.resume')}</Menu.Item>
                ) : (
                  <Menu.Item key='pause'>{t('fleet.device.pause')}</Menu.Item>
                )}
                <Menu.Item key='remove'>{t('fleet.device.remove')}</Menu.Item>
              </Menu>
            }
          >
            <span className={styles.more} aria-label={t('fleet.device.actions')}>
              <More theme='outline' size={16} fill='currentColor' />
            </span>
          </Dropdown>
        </div>
      </div>

      <Badge status={device.status === 'online' ? 'success' : 'default'} text={t(statusLabelKey(device.status))} />
      {device.paused && (
        <Tag color='orange' style={{ marginLeft: 8 }}>
          {t(device.pausedReason === 'rate-limit' ? 'fleet.device.pausedRateLimit' : 'fleet.device.paused')}
        </Tag>
      )}
      {deskSessionUntil(device, Date.now()) !== null && (
        <Tag color='orangered' style={{ marginLeft: 8 }}>
          {t('fleet.remote.deskTag')}
        </Tag>
      )}
      {maintWindowUntil(device, Date.now()) !== null && (
        <Tag color='green' style={{ marginLeft: 8 }}>
          {t('fleet.remote.windowTag')}
        </Tag>
      )}
      {device.authFailedAt !== undefined && (
        <Tag color='red' style={{ marginLeft: 8 }}>
          {t('fleet.device.authFailed')}
        </Tag>
      )}
      {device.autoUpdate?.state === 'updating' && (
        <Tag color='blue' style={{ marginLeft: 8 }}>
          {t('fleet.autoUpdate.updating', { version: device.autoUpdate.target ?? '' })}
        </Tag>
      )}
      {device.autoUpdate?.state === 'needs-reinstall' && (
        <div className={styles.infoLine} title={t('fleet.autoUpdate.needsReinstall')}>
          <Tag color='orange' size='small'>
            {t('fleet.autoUpdate.needsReinstallTag')}
          </Tag>
        </div>
      )}

      <div className={styles.infoBlock}>
        {line(t('fleet.detail.ip'), device.info.ip)}
        {line(t('fleet.detail.hostname'), device.info.hostname)}
        {line(t('fleet.device.account'), device.info.account)}
        {line(t('fleet.device.email'), device.email)}
        {line(t('fleet.detail.tailscale'), device.info.tailscale)}
      </div>

      <div className={styles.chips}>
        {chips.map((c) => (
          <Tag
            key={c.key}
            color={warn && (c.key === 'fleet.metric.disk' || c.key === 'fleet.metric.diskFree') ? 'orange' : undefined}
          >
            {t(c.key)} {c.value}
            {c.unit}
          </Tag>
        ))}
      </div>
    </div>
  );
}
