import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Input,
  Message,
  Popconfirm,
  Space,
  Spin,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from '@arco-design/web-react';
import { Copy, Delete, PreviewClose, PreviewOpen } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';
import WorkbarnScrollArea from '@/renderer/components/base/WorkbarnScrollArea';
import { useSettingsViewMode } from '@/renderer/components/settings/SettingsModal/settingsViewContext';
import SettingsPageWrapper from '../../components/SettingsPageWrapper';
import TrustedCertificatesCard from './TrustedCertificatesCard';

export const VAULT_SWR_KEY = 'workbarn.browserVault';
/** A revealed password hides itself again after this long. */
export const REVEAL_MS = 8000;

type VaultEntryInfo = { id: string; origin: string; username: string; usedAt: number };
type VaultSettings = { autoSave: boolean; neverSave: string[] };
type VaultStatus = {
  available: boolean;
  reason?: 'no-encryption' | 'corrupt' | 'locked';
  count: number;
  /** Unreadable vault files kept as backups next to the vault. */
  brokenFiles?: number;
};
type VaultState = { status: VaultStatus; entries: VaultEntryInfo[]; settings: VaultSettings };

/** One request to the vault in the main process; only Workbarn's own windows can make these. */
const call = async <T,>(op: string, payload: Record<string, unknown> = {}): Promise<T> => {
  if (!window.workbarnAPI) throw new Error('Workbarn desktop API unavailable.');
  return (await window.workbarnAPI.request('browser', { op, ...payload })) as T;
};

const loadVault = async (): Promise<VaultState> => {
  const [status, list, settings] = await Promise.all([
    call<VaultStatus>('vault.status'),
    call<{ entries: VaultEntryInfo[] }>('vault.list'),
    call<VaultSettings>('vault.settings.get'),
  ]);
  return { status, entries: list.entries, settings };
};

const siteLabel = (origin: string): string => origin.replace(/^https:\/\//, '');

/** Settings page: the sign-ins the in-app browser remembered. Passwords stay in the main process until asked for. */
const BrowserVaultSettings: React.FC = () => {
  const { t } = useTranslation();
  const isPageMode = useSettingsViewMode() === 'page';
  const { data, error, isLoading, mutate } = useSWR(VAULT_SWR_KEY, loadVault);
  const [query, setQuery] = useState('');
  const [site, setSite] = useState('');
  const [revealed, setRevealed] = useState<{ id: string; password: string } | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const hide = (): void => {
    clearTimeout(hideTimer.current);
    setRevealed(null);
  };
  useEffect(() => () => clearTimeout(hideTimer.current), []);

  const entries = useMemo(() => {
    const text = query.trim().toLowerCase();
    const all = data?.entries ?? [];
    return text
      ? all.filter((entry) => entry.origin.toLowerCase().includes(text) || entry.username.toLowerCase().includes(text))
      : all;
  }, [data, query]);

  /** Runs one change, then reads the vault again; a failure is shown, never swallowed. */
  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    try {
      await action();
      await mutate();
      return true;
    } catch (cause) {
      Message.error(t('settings.vault.failed', { reason: (cause as Error).message }));
      return false;
    }
  };

  const reveal = async (id: string): Promise<void> => {
    if (revealed?.id === id) return hide();
    await run(async () => {
      const { password } = await call<{ password: string }>('vault.reveal', { id });
      clearTimeout(hideTimer.current);
      setRevealed({ id, password });
      hideTimer.current = setTimeout(() => setRevealed(null), REVEAL_MS);
    });
  };

  /** The main process puts the password on the clipboard (and clears it again); it never passes through here. */
  const copy = (id: string): Promise<boolean> =>
    run(async () => {
      await call('vault.copy', { id });
      Message.success(t('settings.vault.copied'));
    });

  const removeBackups = async (): Promise<void> => {
    if (await run(() => call('vault.broken.delete'))) Message.success(t('settings.vault.brokenDeleted'));
  };

  const remove = async (id: string): Promise<void> => {
    if (revealed?.id === id) hide();
    if (await run(() => call('vault.delete', { id }))) Message.success(t('settings.vault.deleted'));
  };

  const saveSettings = (patch: Partial<VaultSettings>): Promise<boolean> =>
    run(() => call('vault.settings.set', patch));

  const addSite = async (): Promise<void> => {
    const value = site.trim();
    if (!value || !data) return;
    if (await saveSettings({ neverSave: [...data.settings.neverSave, value] })) setSite('');
  };

  return (
    <SettingsPageWrapper>
      <WorkbarnScrollArea className='flex-1 min-h-0 pb-16px' disableOverflow={isPageMode}>
        <Space direction='vertical' className='w-full' size={16} data-testid='vault-settings'>
          <div className='flex flex-col gap-4px'>
            <Typography.Title heading={5} className='!m-0'>
              {t('settings.vault.title')}
            </Typography.Title>
            <Typography.Text type='secondary'>{t('settings.vault.description')}</Typography.Text>
          </div>
          {isLoading && <Spin className='w-full py-32px' />}
          {error && (
            <Alert
              type='warning'
              data-testid='vault-not-running'
              content={t('settings.vault.notRunning', { reason: (error as Error).message })}
            />
          )}
          {data && !data.status.available && (
            <Alert
              type='warning'
              data-testid='vault-unavailable'
              content={t(data.status.reason === 'locked' ? 'settings.vault.locked' : 'settings.vault.unavailable')}
            />
          )}
          {data && (data.status.brokenFiles ?? 0) > 0 && (
            <Alert
              type='info'
              data-testid='vault-broken'
              content={t('settings.vault.brokenFiles', { total: data.status.brokenFiles })}
              action={
                <Popconfirm
                  title={t('settings.vault.brokenDeleteConfirm')}
                  okText={t('settings.vault.brokenDelete')}
                  okButtonProps={{ status: 'danger' }}
                  onOk={removeBackups}
                >
                  <Button size='small' data-testid='vault-broken-delete'>
                    {t('settings.vault.brokenDelete')}
                  </Button>
                </Popconfirm>
              }
            />
          )}
          {data?.status.available && data.status.reason === 'corrupt' && (
            <Alert type='warning' data-testid='vault-recovered' content={t('settings.vault.recovered')} />
          )}
          {data && (
            <>
              <Card>
                <div className='flex items-center justify-between gap-16px'>
                  <div className='flex flex-col gap-4px min-w-0'>
                    <Typography.Text bold>{t('settings.vault.autoSave')}</Typography.Text>
                    <Typography.Text type='secondary' className='text-12px'>
                      {t('settings.vault.autoSaveHint')}
                    </Typography.Text>
                  </div>
                  <Switch
                    data-testid='vault-auto-save'
                    checked={data.settings.autoSave}
                    onChange={(autoSave) => void saveSettings({ autoSave })}
                  />
                </div>
              </Card>

              <Card
                title={
                  <span data-testid='vault-saved-title'>
                    {t('settings.vault.saved', { total: data.entries.length })}
                  </span>
                }
                extra={
                  <Input.Search
                    allowClear
                    className='w-220px'
                    data-testid='vault-search'
                    placeholder={t('settings.vault.search')}
                    value={query}
                    onChange={setQuery}
                  />
                }
              >
                {entries.length === 0 ? (
                  <Typography.Text type='secondary' data-testid='vault-empty'>
                    {data.entries.length ? t('settings.vault.noMatch') : t('settings.vault.empty')}
                  </Typography.Text>
                ) : (
                  <div className='flex flex-col'>
                    {entries.map((entry) => (
                      <div
                        key={entry.id}
                        data-testid={'vault-entry-' + entry.id}
                        className='flex items-center gap-12px py-8px border-b border-solid border-[var(--color-border-2)] last:border-b-0'
                      >
                        <div className='flex flex-col min-w-0 flex-1'>
                          <Typography.Text bold className='truncate' title={entry.origin}>
                            {siteLabel(entry.origin)}
                          </Typography.Text>
                          <Typography.Text className='truncate'>
                            {entry.username || t('settings.vault.noUsername')}
                          </Typography.Text>
                          {revealed?.id === entry.id && (
                            <Typography.Text code className='break-all' data-testid='vault-password'>
                              {revealed.password}
                            </Typography.Text>
                          )}
                        </div>
                        <Typography.Text type='secondary' className='text-12px shrink-0'>
                          {t('settings.vault.lastUsed', { time: new Date(entry.usedAt).toLocaleString() })}
                        </Typography.Text>
                        <Space size={4} className='shrink-0'>
                          <Tooltip
                            content={revealed?.id === entry.id ? t('settings.vault.hide') : t('settings.vault.show')}
                          >
                            <Button
                              type='text'
                              data-testid={'vault-reveal-' + entry.id}
                              aria-label={
                                revealed?.id === entry.id ? t('settings.vault.hide') : t('settings.vault.show')
                              }
                              icon={revealed?.id === entry.id ? <PreviewClose /> : <PreviewOpen />}
                              onClick={() => void reveal(entry.id)}
                            />
                          </Tooltip>
                          <Tooltip content={t('settings.vault.copy')}>
                            <Button
                              type='text'
                              data-testid={'vault-copy-' + entry.id}
                              aria-label={t('settings.vault.copy')}
                              icon={<Copy />}
                              onClick={() => void copy(entry.id)}
                            />
                          </Tooltip>
                          <Popconfirm
                            title={t('settings.vault.deleteConfirm')}
                            okText={t('settings.vault.delete')}
                            okButtonProps={{ status: 'danger' }}
                            onOk={() => remove(entry.id)}
                          >
                            <Button
                              type='text'
                              status='danger'
                              data-testid={'vault-delete-' + entry.id}
                              aria-label={t('settings.vault.delete')}
                              icon={<Delete />}
                            />
                          </Popconfirm>
                        </Space>
                      </div>
                    ))}
                  </div>
                )}
              </Card>

              <Card title={t('settings.vault.neverSave')}>
                <Space direction='vertical' className='w-full' size={12}>
                  <Typography.Text type='secondary' className='text-12px'>
                    {t('settings.vault.neverSaveHint')}
                  </Typography.Text>
                  <div className='flex gap-8px'>
                    <Input
                      data-testid='vault-never-input'
                      placeholder={t('settings.vault.neverSavePlaceholder')}
                      value={site}
                      onChange={setSite}
                      onPressEnter={() => void addSite()}
                    />
                    <Button data-testid='vault-never-add' disabled={!site.trim()} onClick={() => void addSite()}>
                      {t('settings.vault.add')}
                    </Button>
                  </div>
                  {data.settings.neverSave.length === 0 ? (
                    <Typography.Text type='secondary'>{t('settings.vault.neverSaveEmpty')}</Typography.Text>
                  ) : (
                    <div className='flex flex-wrap gap-8px'>
                      {data.settings.neverSave.map((item) => (
                        <Tag
                          key={item}
                          closable
                          data-testid={'vault-never-' + item}
                          onClose={() =>
                            void saveSettings({ neverSave: data.settings.neverSave.filter((other) => other !== item) })
                          }
                        >
                          {item}
                        </Tag>
                      ))}
                    </div>
                  )}
                </Space>
              </Card>
            </>
          )}
          {!error && <TrustedCertificatesCard />}
        </Space>
      </WorkbarnScrollArea>
    </SettingsPageWrapper>
  );
};

export default BrowserVaultSettings;
