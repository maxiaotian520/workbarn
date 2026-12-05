import React, { useEffect, useState } from 'react';
import { Alert, Button, Input, Modal, Space, Tag, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { PendingOp } from '@/common/fleet/types';
import type { DeviceView } from '@/common/fleet/ipcTypes';
import {
  approvalCard,
  cleanupPlan,
  deviceNameMatches,
  formatBytes,
  latestDiskScan,
  opSourceKey,
  TWO_STEP_DELAY_SECONDS,
  undoabilityLabelKey,
} from '@/common/fleet/viewModel';
import { CleanupDetails } from './CleanupViews';
import { V06ApprovalDetails } from './V06Views';
import { undoNotApplicable, v06Details } from '@/common/fleet/viewModelV06';
import { useDeviceOps } from './useFleet';
import styles from './Fleet.module.css';

type Props = {
  op: PendingOp | null;
  device?: DeviceView;
  onApprove: (opId: string, confirmDeviceName?: string) => void;
  onReject: (opId: string) => void;
  onClose: () => void;
};

const RISK_COLOR: Record<string, string> = { auto: 'green', change: 'blue', danger: 'orangered', forbidden: 'red' };

/** The final step of every two-step confirmation (rules.md §7.1): a red
 *  warning, the device name typed exactly, and a button that unlocks only
 *  after a short countdown. Shared by op approvals and agent updates; the
 *  main process re-checks the typed name. */
export function TypedNameConfirm({
  title,
  deviceName,
  okText,
  cancelText,
  warning,
  onBack,
  onCancel,
  onConfirm,
  afterClose,
  children,
}: {
  title: string;
  deviceName: string;
  okText: string;
  cancelText?: string;
  warning: string;
  onBack?: () => void;
  onCancel: () => void;
  onConfirm: (typedName: string) => void;
  afterClose?: () => void;
  children?: React.ReactNode;
}): React.ReactElement {
  const { t } = useTranslation();
  const [typed, setTyped] = useState('');
  const [wait, setWait] = useState(TWO_STEP_DELAY_SECONDS);
  useEffect(() => {
    setWait(TWO_STEP_DELAY_SECONDS);
    const timer = setInterval(() => setWait((w) => (w > 0 ? w - 1 : 0)), 1000);
    return () => clearInterval(timer);
  }, []);
  const nameOk = deviceNameMatches(typed, deviceName);
  return (
    <Modal
      visible
      title={title}
      footer={
        <Space>
          {onBack && <Button onClick={onBack}>{t('fleet.approval.back')}</Button>}
          <Button onClick={onCancel}>{cancelText ?? t('fleet.approval.reject')}</Button>
          <Button type='primary' status='danger' disabled={wait > 0 || !nameOk} onClick={() => onConfirm(typed.trim())}>
            {wait > 0 ? t('fleet.approval.waitSeconds', { n: wait }) : okText}
          </Button>
        </Space>
      }
      onCancel={onCancel}
      afterClose={afterClose}
    >
      <Alert type='error' content={warning} style={{ marginBottom: 12 }} />
      {children}
      <Typography.Paragraph style={{ marginTop: 12 }}>
        {t('fleet.approval.typeDeviceName', { name: deviceName })}
      </Typography.Paragraph>
      <Input
        value={typed}
        onChange={setTyped}
        placeholder={deviceName}
        status={typed && !nameOk ? 'error' : undefined}
        autoFocus
      />
    </Modal>
  );
}

/** The approval card (rules.md §7). Tier 1: one click. Tier 2: two steps — the
 *  details, then a red warning where the device name must be typed and the
 *  button unlocks after a short countdown. The host re-checks the name.
 *  disk_cleanup shows sizes from the device's latest real disk_scan (§15.4). */
export default function ApprovalModal({ op, device, onApprove, onReject, onClose }: Props): React.ReactElement | null {
  const { t } = useTranslation();
  const [step, setStep] = useState<'review' | 'confirm'>('review');
  const isCleanup = op?.kind === 'disk_cleanup';
  const { ops } = useDeviceOps(isCleanup ? op?.deviceId : null, 10_000);

  if (!op) return null;
  const card = approvalCard(op);
  const deviceName = device?.name ?? op.deviceId;
  const restore = device?.info.restorePoint ?? 'unknown';
  const latest = isCleanup ? latestDiskScan(ops) : null;
  const plan = isCleanup ? cleanupPlan(op.params, latest?.scan ?? null) : null;
  const v06 = v06Details(op);

  const reject = () => onReject(op.opId);

  const details = (
    <>
      <Typography.Paragraph>
        <b>{t('fleet.approval.device')}:</b> {deviceName}
      </Typography.Paragraph>
      <Typography.Paragraph>
        <b>{t('fleet.approval.action')}:</b> {t(`fleet.kind.${op.kind}`)}
        {'  '}
        <Tag color={RISK_COLOR[card.risk]}>{t(`fleet.tier.t${card.tier}`)}</Tag>
        {!undoNotApplicable(op.kind) && (
          <Tag color={card.undoability === 'full' ? undefined : 'orange'}>
            {t(undoabilityLabelKey(card.undoability))}
          </Tag>
        )}
        <Tag>{t(opSourceKey(op))}</Tag>
      </Typography.Paragraph>
      {plan ? (
        <CleanupDetails plan={plan} scanAt={latest?.at} />
      ) : v06 ? (
        <V06ApprovalDetails op={op} />
      ) : (
        card.summary && <div className={styles.summary}>{card.summary}</div>
      )}
      {card.backupCommand && (
        <Typography.Paragraph>
          <b>{t('fleet.approval.backupCommand')}:</b> <code>{card.backupCommand}</code>
        </Typography.Paragraph>
      )}
      {card.undoCommand && (
        <Typography.Paragraph>
          <b>{t('fleet.approval.undoCommand')}:</b> <code>{card.undoCommand}</code>
        </Typography.Paragraph>
      )}
      <Typography.Paragraph>
        <b>{t('fleet.approval.reason')}:</b> {op.reason}
      </Typography.Paragraph>
      <Typography.Text type='secondary'>{t('fleet.approval.rule', { rule: op.rule })}</Typography.Text>
    </>
  );

  if (!card.requiresDoubleConfirm) {
    return (
      <Modal
        visible
        title={t('fleet.approval.title')}
        okText={t('fleet.approval.approve')}
        cancelText={t('fleet.approval.reject')}
        onOk={() => onApprove(op.opId)}
        onCancel={reject}
        afterClose={onClose}
        style={plan ? { width: 640 } : undefined}
      >
        {details}
      </Modal>
    );
  }

  if (step === 'review') {
    return (
      <Modal
        visible
        title={t('fleet.approval.twoStepTitle')}
        footer={
          <Space>
            <Button onClick={reject}>{t('fleet.approval.reject')}</Button>
            <Button type='primary' status='warning' onClick={() => setStep('confirm')}>
              {t('fleet.approval.continue')}
            </Button>
          </Space>
        }
        onCancel={reject}
        afterClose={onClose}
        style={plan ? { width: 640 } : undefined}
      >
        <Alert type='warning' content={t('fleet.approval.twoStepIntro')} style={{ marginBottom: 12 }} />
        {details}
      </Modal>
    );
  }

  return (
    <TypedNameConfirm
      title={t('fleet.approval.confirmTitle')}
      deviceName={deviceName}
      okText={t('fleet.approval.approve')}
      warning={isCleanup ? t('fleet.cleanup.cannotUndo') : t('fleet.approval.notFullyRecoverable')}
      onBack={() => setStep('review')}
      onCancel={reject}
      onConfirm={(typed) => onApprove(op.opId, typed)}
      afterClose={onClose}
    >
      <Typography.Paragraph>
        <b>{t('fleet.approval.restorePoint')}:</b>{' '}
        {isCleanup ? t('fleet.cleanup.noRestorePoint') : t(`fleet.approval.restore.${restore}`)}
      </Typography.Paragraph>
      {v06 ? <V06ApprovalDetails op={op} /> : card.summary && <div className={styles.summary}>{card.summary}</div>}
      {plan && plan.estimatedBytes !== null && (
        <Typography.Paragraph>
          <b>{t('fleet.cleanup.estimated')}:</b> {formatBytes(plan.estimatedBytes)}
        </Typography.Paragraph>
      )}
    </TypedNameConfirm>
  );
}
