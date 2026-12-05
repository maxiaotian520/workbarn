import React, { useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Descriptions,
  Drawer,
  Empty,
  Message,
  Modal,
  Space,
  Tag,
  Typography,
} from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { DeviceView } from '@/common/fleet/ipcTypes';
import type { PendingOp } from '@/common/fleet/types';
import {
  metricChips,
  opSourceKey,
  opStatusKey,
  parseCleanupResult,
  parseDiskScan,
  prettyOutput,
  statusLabelKey,
  updateAvailable,
} from '@/common/fleet/viewModel';
import { CleanupResultView, DiskScanView } from './CleanupViews';
import { OpShot, RemoteSection } from './V06Views';
import { opHasImage } from '@/common/fleet/viewModelV06';
import { TypedNameConfirm } from './ApprovalModal';
import { useAgentUpdateInfo, useDeviceOps } from './useFleet';
import styles from './Fleet.module.css';

type Props = {
  device: DeviceView | null;
  onClose: () => void;
  /** Operator asks for a read-only disk scan of this device. */
  onRequestScan: (deviceId: string) => Promise<unknown>;
  /** Operator-confirmed agent self-update (typed device name). */
  onUpdateAgent: (deviceId: string, confirmDeviceName: string) => Promise<unknown>;
  /** Operator ends the device's remote desktop session (desk_stop). */
  onEndDesk: (deviceId: string) => Promise<unknown>;
  /** Operator opens a maintenance window (already confirmed in a dialog). */
  onOpenWindow: (deviceId: string, minutes: number) => Promise<unknown>;
  onEndWindow: (deviceId: string) => Promise<unknown>;
};

const STATUS_COLOR: Record<string, string> = {
  awaiting_approval: 'orange',
  ready: 'blue',
  sent: 'blue',
  done: 'green',
  failed: 'red',
  rejected: 'gray',
  blocked: 'red',
};
const TIER_COLOR = ['green', 'blue', 'orangered', 'red'];

function OpRow({ op }: { op: PendingOp }): React.ReactElement {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const output = op.result?.output;
  const scan = open && op.kind === 'disk_scan' ? parseDiskScan(output) : null;
  const cleanup = open && op.kind === 'disk_cleanup' ? parseCleanupResult(output) : null;
  return (
    <div className={styles.opRow}>
      <div
        className={styles.opHead}
        role='button'
        tabIndex={0}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => e.key === 'Enter' && setOpen(!open)}
      >
        <span className={styles.opTime}>{new Date(op.createdMs).toLocaleString()}</span>
        <span className={styles.opKind}>{t(`fleet.kind.${op.kind}`)}</span>
        <Tag size='small' color={TIER_COLOR[op.tier]}>
          {t(`fleet.tier.t${op.tier}`)}
        </Tag>
        <Tag size='small' color={STATUS_COLOR[op.status]}>
          {t(opStatusKey(op.status))}
        </Tag>
        <Tag size='small'>{t(opSourceKey(op))}</Tag>
        {op.windowed && (
          <Tag size='small' color='green'>
            {t('fleet.remote.autoApproved')}
          </Tag>
        )}
      </div>
      <div className={styles.opReason}>{op.reason}</div>
      {open && (
        <div className={styles.opBody}>
          {op.blockedReason && (
            <Typography.Paragraph type='error'>
              {t('fleet.ops.blockedBy', { rule: op.blockedReason })}
            </Typography.Paragraph>
          )}
          {op.result?.error && (
            <Typography.Paragraph type='error'>{t('fleet.ops.error', { error: op.result.error })}</Typography.Paragraph>
          )}
          {scan && <DiskScanView scan={scan} />}
          {cleanup && <CleanupResultView result={cleanup} />}
          {opHasImage(op) && <OpShot opId={op.opId} />}
          {output ? (
            <details>
              <summary>{t('fleet.ops.rawOutput')}</summary>
              <pre className={styles.pre}>{prettyOutput(output)}</pre>
            </details>
          ) : (
            !op.result?.error && <Typography.Text type='secondary'>{t('fleet.ops.noOutput')}</Typography.Text>
          )}
          <details>
            <summary>{t('fleet.ops.params')}</summary>
            <pre className={styles.pre}>{JSON.stringify(op.params, null, 2)}</pre>
          </details>
        </div>
      )}
    </div>
  );
}

/** Automatic agent update state of one device (rules.md §16.2). */
function AutoUpdateLine({
  device,
  fmt,
}: {
  device: DeviceView;
  fmt: (ms: number) => string;
}): React.ReactElement | null {
  const { t } = useTranslation();
  const au = device.autoUpdate;
  if (!au) return null;
  const version = au.target ?? '';
  let text: string | null = null;
  let type: 'info' | 'warning' | 'error' = 'info';
  switch (au.state) {
    case 'needs-reinstall':
      text = t('fleet.autoUpdate.needsReinstall');
      type = 'warning';
      break;
    case 'scheduled':
      text = t('fleet.autoUpdate.scheduled', { version });
      break;
    case 'updating':
      text = t('fleet.autoUpdate.updating', { version });
      break;
    case 'gave-up':
      text = t('fleet.autoUpdate.gaveUp', { version });
      type = 'warning';
      break;
    case 'halted':
      text = t('fleet.autoUpdate.haltedTitle', { version });
      type = 'warning';
      break;
    case 'disabled':
      text = t('fleet.autoUpdate.disabled');
      break;
    default:
      text = null;
  }
  const f = au.lastFailure;
  if (!text && !f) return null;
  return (
    <div style={{ marginTop: 8 }} data-testid='fleet-auto-update-state'>
      {text && <Alert type={type} content={`${t('fleet.autoUpdate.label')}: ${text}`} />}
      {f && (
        <Typography.Paragraph type='error' style={{ marginTop: 6 }}>
          {t('fleet.autoUpdate.lastFailure', {
            version: f.version,
            time: fmt(f.at),
            reason: f.reason === 'timeout' ? t('fleet.autoUpdate.reasonTimeout') : f.reason,
          })}
        </Typography.Paragraph>
      )}
    </div>
  );
}

/** Per-device detail: identity, status, metrics, Tailscale, agent version and
 *  self-update, and the operation history with results. */
export default function DeviceDrawer({
  device,
  onClose,
  onRequestScan,
  onUpdateAgent,
  onEndDesk,
  onOpenWindow,
  onEndWindow,
}: Props): React.ReactElement | null {
  const { t } = useTranslation();
  const { ops, loaded, refresh } = useDeviceOps(device?.id ?? null);
  const updateInfo = useAgentUpdateInfo(!!device);
  const [updateStep, setUpdateStep] = useState<'none' | 'review' | 'confirm'>('none');
  const [busy, setBusy] = useState(false);
  if (!device) return null;
  const chips = metricChips(device);
  const fmt = (ms: number): string => new Date(ms).toLocaleString();
  const online = device.status === 'online';
  const available = updateInfo?.available ?? null;
  const canUpdate = updateAvailable(available, device.agentVersion);
  const last = device.lastUpdate;

  const scan = async (): Promise<void> => {
    setBusy(true);
    try {
      await onRequestScan(device.id);
      await refresh();
    } catch (e) {
      Message.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const confirmUpdate = async (typed: string): Promise<void> => {
    setUpdateStep('none');
    try {
      await onUpdateAgent(device.id, typed);
      Message.success(t('fleet.update.sent', { version: available ?? '' }));
    } catch (e) {
      Message.error(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Drawer width={560} visible title={device.name} onCancel={onClose} onOk={onClose} footer={null}>
      <Space wrap style={{ marginBottom: 16 }}>
        <Badge status={online ? 'success' : 'default'} text={t(statusLabelKey(device.status))} />
        {chips.map((c) => (
          <Tag key={c.key}>
            {t(c.key)} {c.value}
            {c.unit}
          </Tag>
        ))}
        {device.info.tailscale && (
          <Tag color={device.info.tailscale === 'running' ? 'green' : 'orange'}>
            {t('fleet.detail.tailscale')}: {device.info.tailscale}
          </Tag>
        )}
      </Space>

      <Descriptions
        column={1}
        colon=' :'
        data={[
          { label: t('fleet.detail.hostname'), value: device.info.hostname ?? '-' },
          { label: t('fleet.detail.os'), value: device.info.os ?? '-' },
          { label: t('fleet.detail.ip'), value: device.info.ip ?? '-' },
          { label: t('fleet.device.account'), value: device.info.account ?? '-' },
          { label: t('fleet.detail.tailscale'), value: device.info.tailscale ?? '-' },
          {
            label: t('fleet.detail.agentVersion'),
            value: (
              <span>
                {device.agentVersion ?? '-'}
                {available && (
                  <Typography.Text type='secondary'>
                    {' '}
                    · {t('fleet.update.available', { version: available })}
                  </Typography.Text>
                )}
              </span>
            ),
          },
          { label: t('fleet.detail.enrolledAt'), value: fmt(device.enrolledAt) },
          { label: t('fleet.detail.lastSeen'), value: fmt(device.lastSeenMs) },
        ]}
      />

      {last && (
        <Alert
          style={{ marginTop: 8 }}
          type={last.pending ? 'info' : last.ok ? 'success' : 'error'}
          content={
            last.pending
              ? t('fleet.update.pending', { version: last.version ?? '', time: fmt(last.at) })
              : last.ok
                ? t('fleet.update.ok', { version: last.version ?? '', time: fmt(last.at) })
                : t('fleet.update.failed', { error: last.error ?? '', time: fmt(last.at) })
          }
        />
      )}

      <AutoUpdateLine device={device} fmt={fmt} />

      <Space wrap style={{ marginTop: 12 }}>
        <Button disabled={!online || busy} loading={busy} onClick={() => void scan()}>
          {t('fleet.ops.scanDisk')}
        </Button>
        {canUpdate && (
          <Button type='primary' status='warning' disabled={!online} onClick={() => setUpdateStep('review')}>
            {t('fleet.update.button', { version: available ?? '' })}
          </Button>
        )}
      </Space>

      <RemoteSection
        device={device}
        onEndDesk={async (id) => {
          await onEndDesk(id);
          await refresh();
        }}
        onOpenWindow={async (id, minutes) => {
          await onOpenWindow(id, minutes);
          await refresh();
        }}
        onEndWindow={onEndWindow}
      />

      <Typography.Title heading={6} style={{ marginTop: 20 }}>
        {t('fleet.ops.title')}
      </Typography.Title>
      {loaded && ops.length === 0 ? (
        <Empty description={t('fleet.ops.empty')} />
      ) : (
        <div data-testid='fleet-device-ops'>
          {ops.map((op) => (
            <OpRow key={op.opId} op={op} />
          ))}
        </div>
      )}

      {updateStep === 'review' && (
        <Modal
          visible
          title={t('fleet.update.title')}
          footer={
            <Space>
              <Button onClick={() => setUpdateStep('none')}>{t('fleet.update.cancel')}</Button>
              <Button type='primary' status='warning' onClick={() => setUpdateStep('confirm')}>
                {t('fleet.approval.continue')}
              </Button>
            </Space>
          }
          onCancel={() => setUpdateStep('none')}
        >
          <Typography.Paragraph>
            {t('fleet.update.intro', { name: device.name, from: device.agentVersion ?? '-', to: available ?? '-' })}
          </Typography.Paragraph>
          <Alert type='warning' content={t('fleet.update.restartNote')} />
        </Modal>
      )}
      {updateStep === 'confirm' && (
        <TypedNameConfirm
          title={t('fleet.update.confirmTitle')}
          deviceName={device.name}
          okText={t('fleet.update.button', { version: available ?? '' })}
          cancelText={t('fleet.update.cancel')}
          warning={t('fleet.update.restartNote')}
          onBack={() => setUpdateStep('review')}
          onCancel={() => setUpdateStep('none')}
          onConfirm={(typed) => void confirmUpdate(typed)}
        />
      )}
    </Drawer>
  );
}
