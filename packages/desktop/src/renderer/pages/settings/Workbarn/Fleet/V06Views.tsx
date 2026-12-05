import React, { useEffect, useState } from 'react';
import { Alert, Button, Image, Message, Modal, Popconfirm, Space, Typography } from '@arco-design/web-react';
import { Browser, Monitor, Timer } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { DeviceView } from '@/common/fleet/ipcTypes';
import type { PendingOp } from '@/common/fleet/types';
import { formatBytes } from '@/common/fleet/viewModel';
import {
  browserOpenUntil,
  deskSessionUntil,
  hasCapability,
  maintWindowUntil,
  v06Details,
} from '@/common/fleet/viewModelV06';
import { fetchOpImage } from './useFleet';
import styles from './Fleet.module.css';

const time = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Window lengths the operator can open from the drawer (messages.md §9.6). */
const WINDOW_CHOICES = [30, 60];

/** Remote-support state of one device in the drawer: the remote desktop
 *  session (with "end"), the clean browser and the maintenance window (open
 *  30 / 60 min after a confirmation, or end it). */
export function RemoteSection({
  device,
  onEndDesk,
  onOpenWindow,
  onEndWindow,
}: {
  device: DeviceView;
  onEndDesk: (deviceId: string) => Promise<unknown>;
  onOpenWindow: (deviceId: string, minutes: number) => Promise<unknown>;
  onEndWindow: (deviceId: string) => Promise<unknown>;
}): React.ReactElement {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const now = Date.now();
  const deskUntil = deskSessionUntil(device, now);
  const browserUntil = browserOpenUntil(device, now);
  const windowUntil = maintWindowUntil(device, now);
  const online = device.status === 'online';

  const run = async (work: () => Promise<unknown>, success?: string): Promise<void> => {
    setBusy(true);
    try {
      await work();
      if (success) Message.success(success);
    } catch (e) {
      Message.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const confirmWindow = (minutes: number): void => {
    Modal.confirm({
      title: t('fleet.remote.windowConfirmTitle', { n: minutes, name: device.name }),
      content: t('fleet.v06.windowExplain', { n: minutes }),
      okText: t('fleet.approval.approve'),
      cancelText: t('fleet.update.cancel'),
      onOk: () => run(() => onOpenWindow(device.id, minutes)),
    });
  };

  return (
    <div className={styles.remote} data-testid='fleet-remote-section'>
      <Typography.Title heading={6}>{t('fleet.remote.title')}</Typography.Title>
      {!hasCapability(device, 'desk') && (
        <Typography.Paragraph type='secondary'>{t('fleet.remote.needsUpgrade')}</Typography.Paragraph>
      )}
      {deskUntil !== null && (
        <Alert
          type='warning'
          icon={<Monitor theme='outline' size={16} fill='currentColor' />}
          content={t('fleet.remote.deskLive', { time: time(deskUntil) })}
          action={
            <Button
              size='small'
              status='danger'
              loading={busy}
              disabled={!online}
              onClick={() => void run(() => onEndDesk(device.id), t('fleet.remote.stopSent'))}
            >
              {t('fleet.remote.stopDesk')}
            </Button>
          }
          style={{ marginBottom: 8 }}
        />
      )}
      {browserUntil !== null && (
        <Alert
          type='info'
          icon={<Browser theme='outline' size={16} fill='currentColor' />}
          content={t('fleet.remote.browserLive', { time: time(browserUntil) })}
          style={{ marginBottom: 8 }}
        />
      )}
      {windowUntil !== null ? (
        <Alert
          type='success'
          icon={<Timer theme='outline' size={16} fill='currentColor' />}
          content={t('fleet.remote.windowLive', { time: time(windowUntil) })}
          action={
            <Popconfirm
              title={t('fleet.remote.endWindowConfirm')}
              onOk={() => void run(() => onEndWindow(device.id), t('fleet.remote.windowEnded'))}
            >
              <Button size='small' loading={busy}>
                {t('fleet.remote.endWindow')}
              </Button>
            </Popconfirm>
          }
        />
      ) : (
        <>
          <Typography.Paragraph type='secondary'>{t('fleet.remote.windowNone')}</Typography.Paragraph>
          <Space wrap>
            {WINDOW_CHOICES.map((n) => (
              <Button key={n} loading={busy} disabled={device.paused === true} onClick={() => confirmWindow(n)}>
                {t('fleet.remote.openWindow', { n })}
              </Button>
            ))}
          </Space>
        </>
      )}
    </div>
  );
}

const row = (label: string, value: React.ReactNode): React.ReactElement => (
  <Typography.Paragraph>
    <b>{label}:</b> {value}
  </Typography.Paragraph>
);

/** Kind-specific part of the approval card for v0.6 ops (null for others). */
export function V06ApprovalDetails({ op }: { op: PendingOp }): React.ReactElement | null {
  const { t } = useTranslation();
  const d = v06Details(op);
  if (!d) return null;
  switch (d.type) {
    case 'desk':
      return (
        <div data-testid='fleet-v06-details'>
          <Alert type='warning' content={t('fleet.v06.deskWarning', { n: d.minutes })} style={{ marginBottom: 12 }} />
          {d.purpose && row(t('fleet.v06.purpose'), d.purpose)}
        </div>
      );
    case 'command':
      return (
        <div data-testid='fleet-v06-details'>
          {row(
            t('fleet.v06.runAs'),
            d.runAs === 'employee' ? t('fleet.v06.runAsEmployee') : t('fleet.v06.runAsSystem')
          )}
          <div className={styles.summary}>{d.command}</div>
          {d.visible && <Typography.Paragraph type='secondary'>{t('fleet.v06.visibleWindow')}</Typography.Paragraph>}
          {d.job && <Typography.Paragraph type='secondary'>{t('fleet.v06.backgroundJob')}</Typography.Paragraph>}
        </div>
      );
    case 'push':
      return (
        <div data-testid='fleet-v06-details'>
          {row(t('fleet.v06.source'), <code>{d.source}</code>)}
          {row(t('fleet.v06.target'), <code>{d.target}</code>)}
          {row(t('fleet.v06.size'), formatBytes(d.size))}
          {row(t('fleet.v06.overwrite'), d.overwrite ? t('fleet.v06.overwriteYes') : t('fleet.v06.overwriteNo'))}
        </div>
      );
    case 'pull':
      return (
        <div data-testid='fleet-v06-details'>
          {row(t('fleet.v06.pullPath'), <code>{d.path}</code>)}
          {d.sensitive && <Alert type='warning' content={t('fleet.v06.pullSensitive')} />}
        </div>
      );
    case 'window':
      return (
        <div data-testid='fleet-v06-details'>
          <Alert type='info' content={t('fleet.v06.windowExplain', { n: d.minutes })} style={{ marginBottom: 12 }} />
        </div>
      );
    case 'browser':
      return (
        <div data-testid='fleet-v06-details'>{row(t('fleet.v06.browserAction'), `${d.action} ${d.target}`.trim())}</div>
      );
    default:
      return null;
  }
}

/** Thumbnail of an op's saved screenshot, loaded when shown. */
export function OpShot({ opId }: { opId: string }): React.ReactElement | null {
  const { t } = useTranslation();
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void fetchOpImage(opId).then((url) => {
      if (alive) setSrc(url);
    });
    return () => {
      alive = false;
    };
  }, [opId]);
  if (!src) return null;
  return <Image className={styles.shot} src={src} alt={t('fleet.remote.screenshot')} width={280} />;
}
