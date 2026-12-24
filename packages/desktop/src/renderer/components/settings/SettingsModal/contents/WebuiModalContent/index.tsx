/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import { WEBUI_DEFAULT_PORT } from '@/common/config/constants';
import { shell, webui, type IWebUIStatus } from '@/common/adapter/ipcBridge';
import { isBackendHttpError } from '@/common/adapter/httpBridge';
import { configService } from '@/common/config/configService';
import WorkbarnModal from '@/renderer/components/base/WorkbarnModal';
import WorkbarnScrollArea from '@/renderer/components/base/WorkbarnScrollArea';
import ChannelDingTalkLogo from '@/renderer/assets/channel-logos/dingtalk.svg';
import ChannelDiscordLogo from '@/renderer/assets/channel-logos/discord.svg';
import ChannelLarkLogo from '@/renderer/assets/channel-logos/lark.svg';
import ChannelSlackLogo from '@/renderer/assets/channel-logos/slack.svg';
import ChannelTelegramLogo from '@/renderer/assets/channel-logos/telegram.svg';
import ChannelWecomLogo from '@/renderer/assets/channel-logos/wecom.svg';
import ChannelWeixinLogo from '@/renderer/assets/channel-logos/weixin.svg';
import { isElectronDesktop } from '@/renderer/utils/platform';
import { Button, Form, Input, Message, Switch, Tabs, Tooltip } from '@arco-design/web-react';
import { Communication, Copy, Earth, EditTwo } from '@icon-park/react';
import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSettingsViewMode } from '../../settingsViewContext';
import PhoneRemoteCard from './PhoneRemoteCard';

/**
 * 偏好设置行组件
 * Preference row component
 */
const PreferenceRow: React.FC<{
  label: string;
  description?: React.ReactNode;
  extra?: React.ReactNode;
  children: React.ReactNode;
}> = ({ label, description, extra, children }) => (
  <div className='flex items-center justify-between gap-12px py-12px'>
    <div className='min-w-0 flex-1'>
      <div className='flex items-center gap-8px'>
        <span className='text-14px text-t-primary'>{label}</span>
        {extra}
      </div>
      {description && <div className='text-12px text-t-tertiary mt-2px'>{description}</div>}
    </div>
    <div className='flex items-center shrink-0'>{children}</div>
  </div>
);

const CHANNEL_LOGOS = [
  { src: ChannelTelegramLogo, alt: 'Telegram' },
  { src: ChannelLarkLogo, alt: 'Lark' },
  { src: ChannelDingTalkLogo, alt: 'DingTalk' },
  { src: ChannelWeixinLogo, alt: 'WeChat' },
  { src: ChannelWecomLogo, alt: 'WeCom' },
  { src: ChannelSlackLogo, alt: 'Slack' },
  { src: ChannelDiscordLogo, alt: 'Discord' },
] as const;

const ChannelModalContentLazy = React.lazy(() => import('../channels/ChannelModalContent'));

const DESKTOP_WEBUI_ENABLED_KEY = 'webui.desktop.enabled';

/**
 * WebUI 设置内容组件
 * WebUI settings content component
 */
const WebuiModalContent: React.FC = () => {
  const { t } = useTranslation();
  const viewMode = useSettingsViewMode();
  const isPageMode = viewMode === 'page';
  const [activeTab, setActiveTab] = useState<'webui' | 'channels'>('webui');

  // 检测是否在 Electron 桌面环境 / Check if running in Electron desktop environment
  const isDesktop = isElectronDesktop();

  const [status, setStatus] = useState<IWebUIStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [startLoading, setStartLoading] = useState(false);
  const port = WEBUI_DEFAULT_PORT;
  const [webuiEnabled, setWebuiEnabled] = useState(false);
  const [cachedPassword, setCachedPassword] = useState<string | null>(null);
  // 标记密码是否可以明文显示（首次启动且未复制过）/ Flag for plaintext password display (first startup and not copied)
  const [canShowPlainPassword, setCanShowPlainPassword] = useState(false);
  // 设置新密码弹窗 / Set new password modal
  const [setPasswordModalVisible, setSetPasswordModalVisible] = useState(false);
  const [passwordLoading, setPasswordLoading] = useState(false);
  const [setUsernameModalVisible, setSetUsernameModalVisible] = useState(false);
  const [usernameLoading, setUsernameLoading] = useState(false);
  const [form] = Form.useForm();
  const [usernameForm] = Form.useForm();

  // 加载状态 / Load status
  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      // getStatus goes via IPC to the Electron main process which tracks the
      // WebUI lifecycle; backend does not know it's being wrapped.
      const statusData: IWebUIStatus | null = await webui.getStatus.invoke();

      if (statusData) {
        setStatus(statusData);
        // Switch must track the *real* server state, not the persisted
        // preference. Reading `webui.desktop.enabled` from config and using it
        // as the Switch's checked value used to make the Switch look "on" when
        // the main-process auto-restore silently failed (port conflict, etc.),
        // so users clicked the saved URL and got a white screen because 25808
        // was empty. The main process is the sole writer of this key — the
        // start/stop IPC providers and restoreDesktopWebUIFromPreferences own
        // reconciliation, so the renderer only reads `running` and never
        // writes the flag back.
        setWebuiEnabled(statusData.running);

        if (statusData.initialPassword) {
          setCachedPassword(statusData.initialPassword);
          // 有初始密码说明可以显示明文 / Having initial password means can show plaintext
          setCanShowPlainPassword(true);
        }
        // 注意：如果 running 但没有密码，会在下面的 useEffect 中自动重置
        // Note: If running but no password, auto-reset will be triggered in the useEffect below
      } else {
        // getStatus failed — fall back to treating server as stopped rather
        // than believing a possibly-stale config flag.
        setWebuiEnabled(false);
        setStatus(
          (prev) =>
            prev || {
              running: false,
              port: WEBUI_DEFAULT_PORT,
              allowRemote: false,
              localUrl: `http://localhost:${WEBUI_DEFAULT_PORT}`,
              adminUsername: 'admin',
            }
        );
      }
    } catch (error) {
      console.error('[WebuiModal] Failed to load WebUI status:', error);
      setWebuiEnabled(false);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // 监听状态变更事件 / Listen to status change events
  useEffect(() => {
    const unsubscribe = webui.statusChanged.on((data) => {
      // Keep the Switch checkbox in lock-step with the actual server state so
      // a main-process auto-restore (or external stop) is reflected in the UI
      // without a page reload.
      setWebuiEnabled(data.running === true);
      if (data.running) {
        setStatus((prev) => ({
          ...(prev || { adminUsername: 'admin' }),
          running: true,
          port: data.port ?? prev?.port ?? WEBUI_DEFAULT_PORT,
          allowRemote: false,
          localUrl: data.localUrl ?? `http://localhost:${data.port ?? WEBUI_DEFAULT_PORT}`,
          initialPassword: prev?.initialPassword,
        }));
      } else {
        setStatus((prev) => (prev ? { ...prev, running: false } : null));
      }
    });
    return () => unsubscribe();
  }, []);

  // 注意：不再自动重置密码，用户已有密码存储在数据库中
  // Note: No longer auto-reset password, user already has password stored in database
  // 如果用户忘记密码，可以手动点击重置按钮
  // If user forgets password, they can manually click reset button
  useEffect(() => {
    // 仅在组件首次加载且没有显示过密码时，标记为密文状态
    // Only when component first loads and password hasn't been shown, mark as hidden
    if (status?.running && !status?.initialPassword && !cachedPassword && !loading) {
      // 不自动重置，只是确保密码显示为 ******
      // Don't auto-reset, just ensure password shows as ******
      setCanShowPlainPassword(false);
    }
  }, [status?.running, status?.initialPassword, cachedPassword, loading]);

  // The page answers on this computer only; phones use the phone remote.
  const displayUrl = `http://localhost:${status?.port || port}`;

  // 启动/停止 WebUI / Start/Stop WebUI
  const handleToggle = async (enabled: boolean) => {
    // 保存原始值用于回滚 / Save original value for rollback
    const previousEnabled = webuiEnabled;

    // 立即显示 loading / Immediately show loading
    setStartLoading(true);
    setWebuiEnabled(enabled);

    try {
      if (enabled) {
        const localUrl = `http://localhost:${port}`;

        // Await the real result — Promise.race with a 3s fallback used to hide
        // backend failures behind a fake "started" toast while the server was
        // still RESOLVING or had crashed, leaving webui.desktop.enabled unset.
        const startResult = await webui.start.invoke({ port, allowRemote: false });

        const responsePassword = startResult.initialPassword;

        if (responsePassword) {
          setCachedPassword(responsePassword);
          setCanShowPlainPassword(true);
        }

        setStatus((prev) => ({
          ...(prev || { adminUsername: 'admin' }),
          running: true,
          port,
          allowRemote: false,
          localUrl,
          initialPassword: responsePassword || cachedPassword || prev?.initialPassword,
        }));

        await configService.set(DESKTOP_WEBUI_ENABLED_KEY, true);
        Message.success(t('settings.webui.startSuccess'));
      } else {
        // 立即更新UI，异步停止服务器 / Update UI immediately, stop server async
        setStatus((prev) => (prev ? { ...prev, running: false } : null));
        await configService.set(DESKTOP_WEBUI_ENABLED_KEY, false);
        Message.success(t('settings.webui.stopSuccess'));
        webui.stop.invoke().catch((err) => console.error('WebUI stop error:', err));
      }
    } catch (error) {
      // 回滚 UI 状态 / Rollback UI state
      setWebuiEnabled(previousEnabled);
      console.error('Toggle WebUI error:', error);
      Message.error(t('settings.webui.operationFailed'));
    } finally {
      setStartLoading(false);
    }
  };

  // 复制内容 / Copy content
  const handleCopy = (text: string) => {
    void navigator.clipboard.writeText(text);
    Message.success(t('common.copySuccess'));
  };

  // 打开设置新密码弹窗 / Open set new password modal
  const handleResetPassword = () => {
    form.resetFields();
    setSetPasswordModalVisible(true);
  };

  const handleResetUsername = () => {
    usernameForm.setFieldsValue({
      newUsername: status?.adminUsername || 'admin',
    });
    setSetUsernameModalVisible(true);
  };

  // 提交新密码 / Submit new password
  const handleSetNewPassword = async () => {
    try {
      const values = await form.validate();
      setPasswordLoading(true);

      // changePassword goes through httpBridge; on 4xx/5xx it throws
      // BackendHttpError, caught below and translated via errorCodeMap.
      await webui.changePassword.invoke({
        newPassword: values.newPassword,
      });
      Message.success(t('settings.webui.passwordChanged'));
      setSetPasswordModalVisible(false);
      form.resetFields();
      // 更新缓存的密码为新密码，不再显示明文 / Update cached password, no longer show plaintext
      setCachedPassword(values.newPassword);
      setCanShowPlainPassword(false);
      setStatus((prev) => (prev ? { ...prev, initialPassword: undefined } : null));
    } catch (error) {
      console.error('Set new password error:', error);
      const errorCodeMap: Record<string, string> = {
        PASSWORD_TOO_SHORT: t('settings.webui.passwordTooShort'),
        PASSWORD_TOO_LONG: t('settings.webui.passwordTooLong'),
        PASSWORD_TOO_COMMON: t('settings.webui.passwordTooCommon'),
      };
      const rawMsg =
        isBackendHttpError(error) && error.backendMessage
          ? error.backendMessage
          : error instanceof Error
            ? error.message
            : '';
      const codes = rawMsg.split('; ');
      const translated = codes.map((code) => errorCodeMap[code]).filter(Boolean);
      Message.error(translated.length > 0 ? translated.join('; ') : rawMsg || t('settings.webui.passwordChangeFailed'));
    } finally {
      setPasswordLoading(false);
    }
  };

  const handleSetNewUsername = async () => {
    try {
      const values = await usernameForm.validate();
      setUsernameLoading(true);

      // HTTP bridge: changeUsername returns { username: string } directly;
      // httpBridge throws BackendHttpError on 4xx/5xx — caught below.
      const result = await webui.changeUsername.invoke({
        newUsername: values.newUsername,
      });
      const nextUsername = result?.username ?? values.newUsername.trim();
      Message.success(t('settings.webui.usernameChanged'));
      setSetUsernameModalVisible(false);
      usernameForm.resetFields();
      setStatus((prev) => (prev ? { ...prev, adminUsername: nextUsername } : null));
    } catch (error) {
      console.error('Set new username error:', error);
      const fallback = t('settings.webui.usernameChangeFailed');
      const msg = isBackendHttpError(error) && error.backendMessage ? error.backendMessage : fallback;
      Message.error(msg);
    } finally {
      setUsernameLoading(false);
    }
  };

  // 获取实际密码 / Get actual password
  const actualPassword = status?.initialPassword || cachedPassword;
  // 获取显示的密码 / Get display password
  // 密码默认显示 ***，只在首次启动时显示明文 / Password shows *** by default, only show plaintext on first startup
  // 重置中显示加载状态 / Show loading state when resetting
  const getDisplayPassword = () => {
    // 可以显示明文且有密码时显示明文 / Show plaintext when allowed and has password
    if (canShowPlainPassword && actualPassword) return actualPassword;
    // 否则显示 ****** / Otherwise show ******
    return t('settings.webui.passwordHidden');
  };
  const displayPassword = getDisplayPassword();
  const displayUsername = status?.adminUsername || 'admin';

  // 浏览器端只显示 Channels 配置，不显示 WebUI 服务配置 / In browser mode, only show Channels config, not WebUI service config
  if (!isDesktop) {
    return (
      <div className='flex flex-col h-full w-full'>
        <WorkbarnScrollArea className='flex-1 min-h-0 pb-16px' disableOverflow={isPageMode}>
          <div className='space-y-16px'>
            <h2 className='text-20px font-500 text-t-primary m-0'>{t('settings.channels', 'Channels')}</h2>
            <Suspense fallback={<div className='text-13px text-t-secondary'>{t('common.loading')}</div>}>
              <ChannelModalContentLazy />
            </Suspense>
          </div>
        </WorkbarnScrollArea>
      </div>
    );
  }

  const webuiPanel = (
    <WorkbarnScrollArea className='flex-1 min-h-0 pb-16px' disableOverflow={isPageMode}>
      <div className='space-y-12px px-[12px] md:px-[28px]'>
        {/* 标题 / Title */}
        <h2 className='text-20px font-500 text-t-primary m-0'>WebUI</h2>

        {/* 描述说明 / Description */}
        <div className='space-y-6px'>
          <p className='m-0 text-13px text-t-secondary leading-relaxed'>{t('settings.webui.enableDesc')}</p>
        </div>

        {/* Messaging 强引导入口 / Messaging primary entry — disabled, kept for future use
        <div className='rd-12px border border-line bg-2 px-12px py-10px flex items-center justify-between gap-10px'>
            <div className='min-w-0 flex items-center gap-8px'>
              <Communication theme='outline' size='18' className='text-[rgb(var(--primary-6))] shrink-0' />
              <div className='min-w-0'>
                <div className='text-13px text-t-primary font-500'>{t('settings.webui.featureChannelsTitle')}</div>
                <div className='text-12px text-t-secondary truncate'>{t('settings.webui.featureChannelsDesc')}</div>
              </div>
            </div>
            <Button type='primary' size='small' className='rd-100px' onClick={() => setActiveTab('channels')}>
              {t('settings.webui.goToChannels')}
            </Button>
          </div>
        */}

        <PhoneRemoteCard />

        {/* WebUI 服务卡片 / WebUI Service Card */}
        <div className='px-[12px] md:px-[28px] py-14px bg-2 rd-16px'>
          {/* 启用 WebUI / Enable WebUI */}
          <PreferenceRow
            label={t('settings.webui.enable')}
            extra={
              startLoading ? (
                <span className='text-12px text-warning'>{t('settings.webui.starting')}</span>
              ) : status?.running ? (
                <span className='text-12px text-success'>✓ {t('settings.webui.running')}</span>
              ) : null
            }
          >
            <Switch checked={webuiEnabled} loading={startLoading} onChange={handleToggle} />
          </PreferenceRow>

          {/* 访问地址（启用 WebUI 后即显示，不依赖后端 running 状态）/ Access URL (shown whenever WebUI is enabled, not tied to backend running state) */}
          {webuiEnabled && (
            <PreferenceRow label={t('settings.webui.accessUrl')}>
              <div className='flex items-center gap-8px min-w-0'>
                <button
                  className='text-14px text-primary font-mono hover:underline cursor-pointer bg-transparent border-none p-0 truncate'
                  onClick={() => shell.openExternal.invoke(displayUrl).catch(console.error)}
                >
                  {displayUrl}
                </button>
                <Tooltip content={t('common.copy')}>
                  <button
                    className='p-4px text-t-tertiary hover:text-t-primary cursor-pointer bg-transparent border-none'
                    onClick={() => handleCopy(displayUrl)}
                  >
                    <Copy size={16} />
                  </button>
                </Tooltip>
              </div>
            </PreferenceRow>
          )}
        </div>

        {/* 登录信息卡片 / Login Info Card */}
        <div className='px-[12px] md:px-[28px] py-14px bg-2 rd-16px'>
          <div className='text-14px font-500 mb-8px text-t-primary'>{t('settings.webui.loginInfo')}</div>

          {/* 账号 / Account */}
          <div className='flex items-center justify-between gap-12px py-12px'>
            <span className='text-14px text-t-secondary shrink-0'>{t('settings.webui.username')}:</span>
            <div className='inline-flex items-center gap-8px rd-100px border border-line bg-fill-1 px-10px py-4px min-w-0'>
              <span className='text-14px text-t-primary truncate'>{displayUsername}</span>
              <Tooltip content={t('common.copy')}>
                <Button
                  type='text'
                  size='mini'
                  className='rd-100px !px-6px inline-flex items-center !h-24px'
                  onClick={() => handleCopy(displayUsername)}
                >
                  <Copy size={14} />
                </Button>
              </Tooltip>
              <Tooltip content={t('settings.webui.editUsernameTooltip')}>
                <Button
                  type='text'
                  size='mini'
                  className='rd-100px !px-6px inline-flex items-center !h-24px'
                  onClick={handleResetUsername}
                >
                  <EditTwo size={14} />
                </Button>
              </Tooltip>
            </div>
          </div>

          {/* 密码 / Password */}
          <div className='flex items-center justify-between gap-12px py-12px'>
            <span className='text-14px text-t-secondary shrink-0'>{t('settings.webui.initialPassword')}:</span>
            <div className='inline-flex items-center gap-8px rd-100px border border-line bg-fill-1 px-10px py-4px min-w-0'>
              <span className='text-14px text-t-primary truncate'>{displayPassword}</span>
              <Tooltip content={t('settings.webui.resetPasswordTooltip')}>
                <Button
                  type='text'
                  size='mini'
                  className='rd-100px !px-6px inline-flex items-center !h-24px'
                  onClick={handleResetPassword}
                >
                  <EditTwo size={14} />
                </Button>
              </Tooltip>
            </div>
          </div>
        </div>
      </div>
    </WorkbarnScrollArea>
  );

  return (
    <div className='flex flex-col h-full w-full'>
      <Tabs
        activeTab={activeTab}
        onChange={(key) => setActiveTab((key as 'webui' | 'channels') || 'webui')}
        type='line'
        className='mb-12px settings-remote-tabs'
      >
        <Tabs.TabPane
          key='webui'
          title={
            <span
              data-webui-tab='webui'
              className={`inline-flex items-center gap-6px transition-colors ${activeTab === 'webui' ? 'text-t-primary font-600' : 'text-t-secondary'}`}
            >
              <Earth theme='outline' size='15' />
              <span>WebUI</span>
            </span>
          }
        />
        <Tabs.TabPane
          key='channels'
          title={
            <span
              data-webui-tab='channels'
              className={`inline-flex items-center gap-6px transition-colors ${activeTab === 'channels' ? 'text-t-primary font-600' : 'text-t-secondary'}`}
            >
              <Communication theme='outline' size='15' />
              <span>{t('settings.channels', 'Channels')}</span>
              <span className='inline-flex items-center gap-4px ms-2px'>
                {CHANNEL_LOGOS.map((item) => (
                  <span
                    key={item.alt}
                    className='inline-flex items-center justify-center w-16px h-16px rd-50% border border-line bg-fill-1'
                    title={item.alt}
                    aria-label={item.alt}
                  >
                    <img src={item.src} alt={item.alt} className='w-14px h-14px object-contain' />
                  </span>
                ))}
              </span>
            </span>
          }
        />
      </Tabs>

      {activeTab === 'webui' ? (
        webuiPanel
      ) : (
        <div className='flex-1 min-h-0'>
          <Suspense
            fallback={<div className='px-[12px] md:px-[28px] text-13px text-t-secondary'>{t('common.loading')}</div>}
          >
            <ChannelModalContentLazy />
          </Suspense>
        </div>
      )}

      <WorkbarnModal
        visible={setUsernameModalVisible}
        onCancel={() => setSetUsernameModalVisible(false)}
        onOk={handleSetNewUsername}
        confirmLoading={usernameLoading}
        title={t('settings.webui.setNewUsername')}
        size='small'
      >
        <Form form={usernameForm} layout='vertical' className='pt-16px'>
          <Form.Item
            label={t('settings.webui.newUsername')}
            field='newUsername'
            rules={[
              { required: true, message: t('settings.webui.newUsernameRequired') },
              {
                validator: (value, callback) => {
                  if (typeof value !== 'string') {
                    callback();
                    return;
                  }

                  const trimmed = value.trim();
                  if (trimmed.length < 3) {
                    callback(t('settings.webui.usernameMinLength'));
                    return;
                  }

                  if (trimmed.length > 32) {
                    callback(t('settings.webui.usernameMaxLength'));
                    return;
                  }

                  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
                    callback(t('settings.webui.usernameFormatError'));
                    return;
                  }

                  if (/^[_-]|[_-]$/.test(trimmed)) {
                    callback(t('settings.webui.usernameEdgeError'));
                    return;
                  }

                  callback();
                },
              },
            ]}
          >
            <Input placeholder={t('settings.webui.newUsernamePlaceholder')} />
          </Form.Item>
        </Form>
      </WorkbarnModal>

      {/* 设置新密码弹窗 / Set New Password Modal */}
      <WorkbarnModal
        visible={setPasswordModalVisible}
        onCancel={() => setSetPasswordModalVisible(false)}
        onOk={handleSetNewPassword}
        confirmLoading={passwordLoading}
        title={t('settings.webui.setNewPassword')}
        size='small'
      >
        <Form form={form} layout='vertical' className='pt-16px'>
          <Form.Item
            label={t('settings.webui.newPassword')}
            field='newPassword'
            rules={[
              { required: true, message: t('settings.webui.newPasswordRequired') },
              { minLength: 8, message: t('settings.webui.passwordMinLength') },
            ]}
          >
            <Input.Password placeholder={t('settings.webui.newPasswordPlaceholder')} />
          </Form.Item>
          <Form.Item
            label={t('settings.webui.confirmPassword')}
            field='confirmPassword'
            rules={[
              { required: true, message: t('settings.webui.confirmPasswordRequired') },
              {
                validator: (value, callback) => {
                  if (value !== form.getFieldValue('newPassword')) {
                    callback(t('settings.webui.passwordMismatch'));
                  } else {
                    callback();
                  }
                },
              },
            ]}
          >
            <Input.Password placeholder={t('settings.webui.confirmPasswordPlaceholder')} />
          </Form.Item>
        </Form>
      </WorkbarnModal>
    </div>
  );
};

export default WebuiModalContent;
