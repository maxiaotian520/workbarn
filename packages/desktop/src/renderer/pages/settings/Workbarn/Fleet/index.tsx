import React, { useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Empty,
  Input,
  Message,
  Modal,
  Popconfirm,
  Space,
  Switch,
  Tag,
  Typography,
} from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import SettingsPageHeader from '../../components/SettingsPageHeader';
import DeviceCard, { type DeviceAction } from './DeviceCard';
import DeviceDrawer from './DeviceDrawer';
import ApprovalModal from './ApprovalModal';
import { useFleet } from './useFleet';
import type { DeviceView } from '@/common/fleet/ipcTypes';
import { blockedReasonKey } from '@/common/fleet/viewModel';
import styles from './Fleet.module.css';

type InstallerResult = {
  bundleDir?: string;
  zipPath?: string;
  pinned_fingerprint?: string;
  enrollment_code?: string;
  agentBundled?: boolean;
  hosts?: string[];
  tailscaleIncluded?: boolean;
  tailscaleMsiBundled?: boolean;
  tailscaleHostIp?: string | null;
  componentsDir?: string;
} | null;
type Editing = { device: DeviceView; field: 'name' | 'email' } | null;

/** One protection pattern per non-empty line. */
const toLines = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

/** Fleet console: the card wall of connected computers, per-device detail,
 *  pending approvals, installer generation and the global disconnect. */
export default function FleetPage(): React.ReactElement {
  const { t } = useTranslation();
  const {
    snapshot,
    loading,
    error,
    approve,
    reject,
    disconnectAll,
    generateInstaller,
    openInstaller,
    renameDevice,
    setDeviceEmail,
    removeDevice,
    setPaused,
    requestOp,
    updateAgent,
    getSettings,
    setSettings,
    resetSettings,
    resumeAutoUpdate,
    endMaintWindow,
  } = useFleet();
  const [activeOpId, setActiveOpId] = useState<string | null>(null);
  const [openDeviceId, setOpenDeviceId] = useState<string | null>(null);
  // Look the device up in every snapshot so the drawer shows live data.
  const openDevice = snapshot.devices.find((d) => d.id === openDeviceId) ?? null;
  const [protection, setProtection] = useState<{ text: string; aiAccess: boolean; autoUpdateAgents: boolean } | null>(
    null
  );
  const [savingProtection, setSavingProtection] = useState(false);
  const [installer, setInstaller] = useState<InstallerResult>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [editValue, setEditValue] = useState('');
  const [preparing, setPreparing] = useState(false);
  const [useTailscale, setUseTailscale] = useState(true);
  const [authkey, setAuthkey] = useState('');
  const [changingKey, setChangingKey] = useState(false);

  const activeOp = snapshot.pending.find((o) => o.opId === activeOpId) ?? snapshot.pending[0] ?? null;
  const tailscale = snapshot.tailscale;
  const activeDevice = activeOp ? snapshot.devices.find((d) => d.id === activeOp.deviceId) : undefined;
  const blocked = snapshot.blocked ?? [];
  const halted = snapshot.autoUpdate?.halted ?? null;
  const deviceName = (id: string): string => snapshot.devices.find((d) => d.id === id)?.name ?? id;
  const failureText = (reason: string): string => (reason === 'timeout' ? t('fleet.autoUpdate.reasonTimeout') : reason);

  const onResumeAutoUpdate = async (): Promise<void> => {
    try {
      await resumeAutoUpdate();
      Message.success(t('fleet.autoUpdate.resumed'));
    } catch (e) {
      Message.error(e instanceof Error ? e.message : String(e));
    }
  };

  // Online devices first; offline (greyed) sink to the bottom.
  const devices = [...snapshot.devices].toSorted((a, b) =>
    a.status === b.status ? 0 : a.status === 'online' ? -1 : 1
  );

  // Step 1: open the options dialog (Tailscale on/off + auth key).
  const onGenerate = (): void => {
    setAuthkey('');
    setChangingKey(false);
    setUseTailscale(true);
    setPreparing(true);
  };

  // Step 2: build the installer with the chosen options.
  const onConfirmGenerate = async (): Promise<void> => {
    const key = authkey.trim();
    if (useTailscale && !key && !tailscale?.authkeySet) {
      Message.warning(t('fleet.tailscale.needKey'));
      return;
    }
    setPreparing(false);
    const res = (await generateInstaller({ useTailscale, ...(key ? { tailscaleAuthkey: key } : {}) })) as
      | (InstallerResult & { ready?: boolean })
      | undefined;
    setAuthkey('');
    if (res?.ready) {
      setInstaller(res);
    } else {
      Message.warning(t('fleet.installer.notReady'));
    }
  };

  const onDeviceAction = (action: DeviceAction, device: DeviceView): void => {
    if (action === 'pause' || action === 'resume') {
      void setPaused(device.id, action === 'pause');
      return;
    }
    if (action === 'remove') {
      Modal.confirm({
        title: t('fleet.device.removeConfirm', { name: device.name }),
        onOk: () => void removeDevice(device.id),
      });
      return;
    }
    setEditValue(action === 'rename' ? device.name : (device.email ?? ''));
    setEditing({ device, field: action === 'rename' ? 'name' : 'email' });
  };

  const openProtection = async (): Promise<void> => {
    try {
      const view = await getSettings();
      if (view)
        setProtection({
          text: view.settings.protectedPaths.join('\n'),
          aiAccess: view.settings.aiAccess,
          autoUpdateAgents: view.settings.autoUpdateAgents !== false,
        });
    } catch (e) {
      Message.error(e instanceof Error ? e.message : String(e));
    }
  };

  const saveProtection = async (): Promise<void> => {
    if (!protection) return;
    setSavingProtection(true);
    try {
      await setSettings({
        protectedPaths: toLines(protection.text),
        aiAccess: protection.aiAccess,
        autoUpdateAgents: protection.autoUpdateAgents,
      });
      setProtection(null);
      Message.success(t('fleet.protection.saved'));
    } catch (e) {
      Message.error(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingProtection(false);
    }
  };

  const restoreProtectionDefaults = async (): Promise<void> => {
    try {
      const view = await resetSettings();
      if (view) setProtection((p) => (p ? { ...p, text: view.settings.protectedPaths.join('\n') } : p));
    } catch (e) {
      Message.error(e instanceof Error ? e.message : String(e));
    }
  };

  const saveEdit = async (): Promise<void> => {
    if (!editing) return;
    if (editing.field === 'name') await renameDevice(editing.device.id, editValue);
    else await setDeviceEmail(editing.device.id, editValue);
    setEditing(null);
  };

  return (
    <div className={styles.page} data-testid='workbarn-fleet'>
      <div className={styles.header}>
        <SettingsPageHeader
          sticky={false}
          title={t('fleet.title')}
          description={t('fleet.subtitle')}
          actions={
            <Space>
              <Tag color='green'>{t('fleet.online', { online: snapshot.onlineCount, total: snapshot.totalCount })}</Tag>
              {snapshot.aiAccess === false && <Tag color='orange'>{t('fleet.protection.aiOffTag')}</Tag>}
              {snapshot.pending.length > 0 && (
                <Button type='primary' status='warning' onClick={() => setActiveOpId(snapshot.pending[0].opId)}>
                  {t('fleet.pendingApprovals', { count: snapshot.pending.length })}
                </Button>
              )}
              <Button onClick={() => void openProtection()}>{t('fleet.protection.button')}</Button>
              <Button type='primary' onClick={() => void onGenerate()}>
                {t('fleet.generateInstaller')}
              </Button>
              <Popconfirm title={t('fleet.disconnectAllConfirm')} onOk={() => void disconnectAll()}>
                <Button status='danger'>{t('fleet.disconnectAll')}</Button>
              </Popconfirm>
            </Space>
          }
        />
      </div>

      <div className={styles.body}>
        {error && (
          <Typography.Text type='error' style={{ display: 'block', marginBottom: 12 }}>
            {error}
          </Typography.Text>
        )}

        {halted && (
          <Alert
            type='warning'
            style={{ marginBottom: 12 }}
            data-testid='fleet-auto-update-halted'
            title={t('fleet.autoUpdate.haltedTitle', { version: halted.version })}
            content={
              <>
                <div>{t('fleet.autoUpdate.haltedIntro', { version: halted.version })}</div>
                {halted.devices.map((d) => (
                  <div key={d.deviceId}>
                    {deviceName(d.deviceId)}: {failureText(d.reason)}
                  </div>
                ))}
              </>
            }
            action={
              <Popconfirm title={t('fleet.autoUpdate.resumeConfirm')} onOk={() => void onResumeAutoUpdate()}>
                <Button size='small' type='primary'>
                  {t('fleet.autoUpdate.resume')}
                </Button>
              </Popconfirm>
            }
          />
        )}

        {!loading && snapshot.devices.length === 0 ? (
          <div className={styles.emptyWrap}>
            <Empty description={t('fleet.empty')} />
            <Button type='primary' style={{ marginTop: 12 }} onClick={() => void onGenerate()}>
              {t('fleet.generateInstaller')}
            </Button>
          </div>
        ) : (
          <div className={styles.wall}>
            {devices.map((d) => (
              <DeviceCard key={d.id} device={d} onOpen={() => setOpenDeviceId(d.id)} onAction={onDeviceAction} />
            ))}
          </div>
        )}

        {blocked.length > 0 && (
          <div style={{ marginTop: 24 }} data-testid='fleet-blocked'>
            <Typography.Title heading={6}>{t('fleet.blocked.title')}</Typography.Title>
            {blocked.slice(0, 10).map((op) => (
              <div key={op.opId} className={styles.infoLine}>
                <Tag color='red'>{t(blockedReasonKey(op.blockedReason))}</Tag>
                <span className={styles.infoValue}>
                  {snapshot.devices.find((d) => d.id === op.deviceId)?.name ?? op.deviceId} ·{' '}
                  {t(`fleet.kind.${op.kind}`)} · {op.blockedReason}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      <DeviceDrawer
        device={openDevice}
        onClose={() => setOpenDeviceId(null)}
        onRequestScan={(deviceId) =>
          requestOp({ deviceId, kind: 'disk_scan', params: {}, reason: t('fleet.ops.operatorScanReason') })
        }
        onUpdateAgent={(deviceId, typed) => updateAgent(deviceId, typed)}
        onEndDesk={(deviceId) =>
          requestOp({ deviceId, kind: 'desk_stop', params: {}, reason: t('fleet.remote.stopReason') })
        }
        onOpenWindow={async (deviceId, minutes) => {
          // Operator-initiated: the confirm dialog in the drawer is the approval.
          const res = await requestOp({
            deviceId,
            kind: 'maint_window',
            params: { minutes },
            reason: t('fleet.remote.windowReason'),
          });
          if (!res || res.status !== 'awaiting_approval') {
            throw new Error(t(blockedReasonKey(res?.blockedReason)));
          }
          await approve(res.opId);
          Message.success(
            t('fleet.remote.windowOpened', {
              time: new Date(Date.now() + minutes * 60_000).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              }),
            })
          );
        }}
        onEndWindow={(deviceId) => endMaintWindow(deviceId)}
      />

      <Modal
        visible={!!protection}
        title={t('fleet.protection.title')}
        onOk={() => void saveProtection()}
        okText={t('fleet.protection.save')}
        confirmLoading={savingProtection}
        onCancel={() => setProtection(null)}
        autoFocus={false}
        style={{ width: 640 }}
      >
        <Typography.Paragraph type='secondary'>{t('fleet.protection.intro')}</Typography.Paragraph>
        <Input.TextArea
          value={protection?.text ?? ''}
          onChange={(text) => setProtection((p) => (p ? { ...p, text } : p))}
          autoSize={{ minRows: 10, maxRows: 18 }}
          className={styles.mono}
          data-testid='fleet-protection-text'
        />
        <Space style={{ marginTop: 8 }}>
          <Popconfirm title={t('fleet.protection.restoreConfirm')} onOk={() => void restoreProtectionDefaults()}>
            <Button size='small'>{t('fleet.protection.restoreDefaults')}</Button>
          </Popconfirm>
          <Typography.Text type='secondary'>
            {t('fleet.protection.count', { n: toLines(protection?.text ?? '').length })}
          </Typography.Text>
        </Space>
        <div className={styles.switchRow}>
          <Switch
            checked={protection?.aiAccess ?? true}
            onChange={(aiAccess: boolean) => setProtection((p) => (p ? { ...p, aiAccess } : p))}
          />
          <span>{t('fleet.protection.aiAccess')}</span>
        </div>
        <Typography.Paragraph type='secondary' style={{ marginTop: 8 }}>
          {t('fleet.protection.aiAccessHint')}
        </Typography.Paragraph>
        <div className={styles.switchRow}>
          <Switch
            checked={protection?.autoUpdateAgents ?? true}
            onChange={(autoUpdateAgents: boolean) => setProtection((p) => (p ? { ...p, autoUpdateAgents } : p))}
            data-testid='fleet-auto-update-switch'
          />
          <span>{t('fleet.protection.autoUpdate')}</span>
        </div>
        <Typography.Paragraph type='secondary' style={{ marginTop: 8 }}>
          {t('fleet.protection.autoUpdateHint')}
        </Typography.Paragraph>
      </Modal>

      <Modal
        visible={!!editing}
        title={editing?.field === 'name' ? t('fleet.device.rename') : t('fleet.device.setEmail')}
        onOk={() => void saveEdit()}
        onCancel={() => setEditing(null)}
        autoFocus={false}
      >
        <Input
          value={editValue}
          onChange={setEditValue}
          placeholder={
            editing?.field === 'name' ? t('fleet.device.renamePlaceholder') : t('fleet.device.emailPlaceholder')
          }
          onPressEnter={() => void saveEdit()}
        />
      </Modal>

      <ApprovalModal
        key={activeOp?.opId ?? 'none'}
        op={activeOpId ? activeOp : null}
        device={activeDevice}
        onApprove={(id, name) => {
          setActiveOpId(null);
          approve(id, name).catch((e: unknown) => Message.error(e instanceof Error ? e.message : String(e)));
        }}
        onReject={(id) => {
          setActiveOpId(null);
          void reject(id);
        }}
        onClose={() => setActiveOpId(null)}
      />

      <Modal
        visible={preparing}
        title={t('fleet.installer.title')}
        onOk={() => void onConfirmGenerate()}
        onCancel={() => {
          setAuthkey('');
          setPreparing(false);
        }}
        okText={t('fleet.generateInstaller')}
        autoFocus={false}
      >
        <Checkbox checked={useTailscale} onChange={setUseTailscale}>
          {t('fleet.tailscale.include')}
        </Checkbox>
        <Typography.Paragraph type='secondary' style={{ marginTop: 8 }}>
          {t('fleet.tailscale.intro')}
        </Typography.Paragraph>
        {useTailscale && (
          <>
            <div className={styles.kv}>
              <span>{t('fleet.tailscale.hostIp')}</span>
              <code>{tailscale?.hostIp ?? t('fleet.tailscale.hostIpMissing')}</code>
            </div>
            {tailscale?.authkeySet && !changingKey ? (
              <Space style={{ marginTop: 8 }}>
                <Tag color='green'>{t('fleet.tailscale.keySaved')}</Tag>
                <Button size='mini' onClick={() => setChangingKey(true)}>
                  {t('fleet.tailscale.changeKey')}
                </Button>
              </Space>
            ) : (
              <Input.Password
                value={authkey}
                onChange={setAuthkey}
                placeholder={
                  tailscale?.authkeySet ? t('fleet.tailscale.keySavedPlaceholder') : t('fleet.tailscale.keyPlaceholder')
                }
                style={{ marginTop: 8 }}
              />
            )}
          </>
        )}
      </Modal>

      <Modal
        visible={!!installer}
        title={t('fleet.installer.title')}
        onCancel={() => setInstaller(null)}
        autoFocus={false}
        footer={
          <Space>
            <Button type='primary' onClick={() => void openInstaller()}>
              {t('fleet.installer.openFolder')}
            </Button>
            <Button onClick={() => setInstaller(null)}>{t('fleet.installer.close')}</Button>
          </Space>
        }
      >
        <Typography.Paragraph>{t('fleet.installer.intro')}</Typography.Paragraph>
        <div className={styles.kv}>
          <span>{t('fleet.installer.path')}</span>
          <code>{installer?.zipPath ?? installer?.bundleDir}</code>
        </div>
        <div className={styles.kv}>
          <span>{t('fleet.installer.fingerprint')}</span>
          <code>{installer?.pinned_fingerprint}</code>
        </div>
        <div className={styles.kv}>
          <span>{t('fleet.installer.code')}</span>
          <code>{installer?.enrollment_code}</code>
        </div>
        <Typography.Paragraph type={installer?.agentBundled ? 'secondary' : 'warning'} style={{ marginTop: 12 }}>
          {installer?.agentBundled
            ? t('fleet.installer.agentBundled')
            : t('fleet.installer.agentMissing', { folder: installer?.componentsDir ?? '' })}
        </Typography.Paragraph>
        <Typography.Paragraph
          type={installer?.tailscaleIncluded && !installer.tailscaleMsiBundled ? 'warning' : 'secondary'}
        >
          {!installer?.tailscaleIncluded
            ? t('fleet.tailscale.notIncluded')
            : installer.tailscaleMsiBundled
              ? t('fleet.tailscale.included', { ip: installer.tailscaleHostIp ?? '-' })
              : t('fleet.tailscale.msiMissing', { folder: installer.componentsDir ?? '' })}
        </Typography.Paragraph>
      </Modal>
    </div>
  );
}
