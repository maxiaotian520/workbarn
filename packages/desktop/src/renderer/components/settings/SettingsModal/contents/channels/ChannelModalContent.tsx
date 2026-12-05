/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IChannelPluginStatus } from '@/common/types/channel/channel';
import { channel, webui, type IWebUIStatus } from '@/common/adapter/ipcBridge';
import WorkbarnScrollArea from '@/renderer/components/base/WorkbarnScrollArea';
import { Input, InputNumber, Message, Select, Switch } from '@arco-design/web-react';
import { CheckOne } from '@icon-park/react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSettingsViewMode } from '../../settingsViewContext';
import ChannelItem from './ChannelItem';
import type { ChannelConfig } from './types';
import DingTalkConfigForm from './DingTalkConfigForm';
import DiscordConfigForm from './DiscordConfigForm';
import LarkConfigForm from './LarkConfigForm';
import SlackConfigForm from './SlackConfigForm';
import TelegramConfigForm from './TelegramConfigForm';
import WeixinConfigForm from './WeixinConfigForm';
import WecomConfigForm from './WecomConfigForm';

type ExtensionFieldType = 'text' | 'password' | 'select' | 'number' | 'boolean';

type ExtensionFieldSchema = {
  key: string;
  label: string;
  type: ExtensionFieldType;
  required?: boolean;
  options?: string[];
  default?: string | number | boolean;
};

type ExtensionFieldValues = Record<string, Record<string, string | number | boolean>>;

const BUILTIN_CHANNEL_TYPES = new Set(['telegram', 'lark', 'dingtalk', 'weixin', 'wecom', 'slack', 'discord']);

/**
 * Assistant Settings Content Component
 */
const ChannelModalContent: React.FC = () => {
  const { t } = useTranslation();
  const viewMode = useSettingsViewMode();
  const isPageMode = viewMode === 'page';

  // Plugin state
  const [pluginStatus, setPluginStatus] = useState<IChannelPluginStatus | null>(null);
  const [slackPluginStatus, setSlackPluginStatus] = useState<IChannelPluginStatus | null>(null);
  const [discordPluginStatus, setDiscordPluginStatus] = useState<IChannelPluginStatus | null>(null);
  const [larkPluginStatus, setLarkPluginStatus] = useState<IChannelPluginStatus | null>(null);
  const [dingtalkPluginStatus, setDingtalkPluginStatus] = useState<IChannelPluginStatus | null>(null);
  const [weixinPluginStatus, setWeixinPluginStatus] = useState<IChannelPluginStatus | null>(null);
  const [wecomPluginStatus, setWecomPluginStatus] = useState<IChannelPluginStatus | null>(null);
  const [enableLoading, setEnableLoading] = useState(false);
  const [slackEnableLoading, setSlackEnableLoading] = useState(false);
  const [discordEnableLoading, setDiscordEnableLoading] = useState(false);
  const [larkEnableLoading, setLarkEnableLoading] = useState(false);
  const [dingtalkEnableLoading, setDingtalkEnableLoading] = useState(false);
  const [weixinEnableLoading, setWeixinEnableLoading] = useState(false);
  const [wecomEnableLoading, setWecomEnableLoading] = useState(false);
  const [extensionStatuses, setExtensionStatuses] = useState<Record<string, IChannelPluginStatus>>({});
  const [extensionLoadingMap, setExtensionLoadingMap] = useState<Record<string, boolean>>({});
  const [extensionFieldValues, setExtensionFieldValues] = useState<ExtensionFieldValues>({});
  const [webuiStatus, setWebuiStatus] = useState<IWebUIStatus | null>(null);

  // Track the token entered in TelegramConfigForm so the toggle handler can use it
  const telegramTokenRef = React.useRef<string>('');

  // Track the Bot Token entered in SlackConfigForm so the toggle handler can use it
  const slackTokenRef = React.useRef<string>('');

  // Track the Bot Token entered in DiscordConfigForm so the toggle handler can use it
  const discordTokenRef = React.useRef<string>('');

  // Collapse state - true means collapsed (closed), false means expanded (open)
  const [collapseKeys, setCollapseKeys] = useState<Record<string, boolean>>({
    telegram: true, // Default to collapsed
    slack: true,
    discord: true,
    lark: true,
    dingtalk: true,
    weixin: true,
    wecom: true,
  });

  // Model selection state — uses unified hook with backend-owned channel settings

  // Load plugin status
  const loadPluginStatus = useCallback(async () => {
    try {
      // getPluginStatus returns IChannelPluginStatus[] directly
      const plugins = await channel.getPluginStatus.invoke();
      if (plugins) {
        const telegramPlugin = plugins.find((p) => p.type === 'telegram');
        const slackPlugin = plugins.find((p) => p.type === 'slack');
        const discordPlugin = plugins.find((p) => p.type === 'discord');
        const larkPlugin = plugins.find((p) => p.type === 'lark');
        const dingtalkPlugin = plugins.find((p) => p.type === 'dingtalk');
        const weixinPlugin = plugins.find((p) => p.type === 'weixin');
        const wecomPlugin = plugins.find((p) => p.type === 'wecom');
        const extensionPlugins = plugins.filter((p) => !BUILTIN_CHANNEL_TYPES.has(p.type));

        setPluginStatus(telegramPlugin || null);
        setSlackPluginStatus(slackPlugin || null);
        setDiscordPluginStatus(discordPlugin || null);
        setLarkPluginStatus(larkPlugin || null);
        setDingtalkPluginStatus(dingtalkPlugin || null);
        setWeixinPluginStatus(weixinPlugin || null);
        setWecomPluginStatus(wecomPlugin || null);
        setExtensionStatuses(() => {
          const next: Record<string, IChannelPluginStatus> = {};
          for (const plugin of extensionPlugins) {
            next[plugin.type] = plugin;
          }
          return next;
        });

        setExtensionFieldValues((prev) => {
          const next: ExtensionFieldValues = { ...prev };
          for (const plugin of extensionPlugins) {
            const fields = [
              ...(plugin.extensionMeta?.credentialFields || []),
              ...(plugin.extensionMeta?.configFields || []),
            ] as ExtensionFieldSchema[];
            if (!next[plugin.type]) {
              next[plugin.type] = {};
            }
            for (const field of fields) {
              if (next[plugin.type][field.key] === undefined && field.default !== undefined) {
                next[plugin.type][field.key] = field.default;
              }
            }
          }
          return next;
        });
      }
    } catch (error) {
      console.error('[ChannelSettings] Failed to load plugin status:', error);
    }
  }, []);

  // Initial load
  useEffect(() => {
    void loadPluginStatus();
  }, [loadPluginStatus]);

  useEffect(() => {
    const loadWebuiStatus = async () => {
      try {
        // getStatus returns IWebUIStatus directly
        const status = await webui.getStatus.invoke();
        if (status) {
          setWebuiStatus(status);
        }
      } catch {
        // Best-effort only: channel settings should not fail if webui status is unavailable.
      }
    };
    void loadWebuiStatus();
  }, []);

  // Listen for plugin status changes
  useEffect(() => {
    const unsubscribe = channel.pluginStatusChanged.on(({ status }) => {
      if (status.type === 'telegram') {
        setPluginStatus(status);
      } else if (status.type === 'slack') {
        setSlackPluginStatus(status);
      } else if (status.type === 'discord') {
        setDiscordPluginStatus(status);
      } else if (status.type === 'lark') {
        setLarkPluginStatus(status);
      } else if (status.type === 'dingtalk') {
        setDingtalkPluginStatus(status);
      } else if (status.type === 'weixin') {
        setWeixinPluginStatus(status);
      } else if (status.type === 'wecom') {
        setWecomPluginStatus(status);
      } else if (!BUILTIN_CHANNEL_TYPES.has(status.type)) {
        setExtensionStatuses((prev) => ({
          ...prev,
          [status.type]: {
            ...prev[status.type],
            ...status,
            extensionMeta: status.extensionMeta || prev[status.type]?.extensionMeta,
          },
        }));
      }
    });
    return () => unsubscribe();
  }, []);

  // Toggle collapse
  const handleToggleCollapse = (channelId: string) => {
    setCollapseKeys((prev) => ({
      ...prev,
      [channelId]: !prev[channelId],
    }));
  };

  // Enable/Disable plugin
  const handleTogglePlugin = async (enabled: boolean) => {
    setEnableLoading(true);
    try {
      if (enabled) {
        // Check if we have a token - either saved in database or entered in the form
        const pendingToken = telegramTokenRef.current.trim();
        if (!pluginStatus?.hasToken && !pendingToken) {
          Message.warning(t('settings.assistant.tokenRequired', 'Please enter a bot token first'));
          setEnableLoading(false);
          return;
        }

        // enablePlugin returns void; success if no throw
        await channel.enablePlugin.invoke({
          plugin_id: 'telegram',
          config: pendingToken ? { credentials: { token: pendingToken } } : {},
        });

        Message.success(t('settings.assistant.pluginEnabled', 'Telegram bot enabled'));
        await loadPluginStatus();
      } else {
        // disablePlugin returns void; success if no throw
        await channel.disablePlugin.invoke({
          plugin_id: 'telegram',
        });

        Message.success(t('settings.assistant.pluginDisabled', 'Telegram bot disabled'));
        await loadPluginStatus();
      }
    } catch (error: unknown) {
      Message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setEnableLoading(false);
    }
  };

  // Enable/Disable Slack plugin
  const handleToggleSlackPlugin = async (enabled: boolean) => {
    setSlackEnableLoading(true);
    try {
      if (enabled) {
        // Slack requires two tokens (Bot Token + App-Level Token) supplied via
        // SlackConfigForm's "Test" flow (which auto-enables on success). The
        // manual toggle only re-enables when tokens are already saved.
        if (!slackPluginStatus?.hasToken) {
          Message.warning(t('settings.assistant.slackTokensRequired', 'Please enter and test your Slack tokens first'));
          setSlackEnableLoading(false);
          return;
        }

        await channel.enablePlugin.invoke({
          plugin_id: 'slack',
          config: {},
        });

        Message.success(t('settings.assistant.slackPluginEnabled', 'Slack bot enabled'));
        await loadPluginStatus();
      } else {
        await channel.disablePlugin.invoke({
          plugin_id: 'slack',
        });

        Message.success(t('settings.assistant.slackPluginDisabled', 'Slack bot disabled'));
        await loadPluginStatus();
      }
    } catch (error: unknown) {
      Message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSlackEnableLoading(false);
    }
  };

  // Enable/Disable Discord plugin
  const handleToggleDiscordPlugin = async (enabled: boolean) => {
    setDiscordEnableLoading(true);
    try {
      if (enabled) {
        // Discord uses a single Bot Token, supplied either from a prior save or
        // typed into DiscordConfigForm (which also auto-enables on a successful Test).
        const pendingToken = discordTokenRef.current.trim();
        if (!discordPluginStatus?.hasToken && !pendingToken) {
          Message.warning(t('settings.assistant.tokenRequired', 'Please enter a bot token first'));
          setDiscordEnableLoading(false);
          return;
        }

        await channel.enablePlugin.invoke({
          plugin_id: 'discord',
          config: pendingToken ? { credentials: { token: pendingToken } } : {},
        });

        Message.success(t('settings.assistant.discordPluginEnabled', 'Discord bot enabled'));
        await loadPluginStatus();
      } else {
        await channel.disablePlugin.invoke({
          plugin_id: 'discord',
        });

        Message.success(t('settings.assistant.discordPluginDisabled', 'Discord bot disabled'));
        await loadPluginStatus();
      }
    } catch (error: unknown) {
      Message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setDiscordEnableLoading(false);
    }
  };

  // Enable/Disable Lark plugin
  const handleToggleLarkPlugin = async (enabled: boolean) => {
    setLarkEnableLoading(true);
    try {
      if (enabled) {
        if (!larkPluginStatus?.hasToken) {
          Message.warning(t('settings.lark.credentialsRequired', 'Please configure Lark credentials first'));
          setLarkEnableLoading(false);
          return;
        }

        await channel.enablePlugin.invoke({
          plugin_id: 'lark',
          config: {},
        });

        Message.success(t('settings.lark.pluginEnabled', 'Lark bot enabled'));
        await loadPluginStatus();
      } else {
        await channel.disablePlugin.invoke({
          plugin_id: 'lark',
        });

        Message.success(t('settings.lark.pluginDisabled', 'Lark bot disabled'));
        await loadPluginStatus();
      }
    } catch (error: unknown) {
      Message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setLarkEnableLoading(false);
    }
  };

  // Enable/Disable DingTalk plugin
  const handleToggleDingtalkPlugin = async (enabled: boolean) => {
    setDingtalkEnableLoading(true);
    try {
      if (enabled) {
        if (!dingtalkPluginStatus?.hasToken) {
          Message.warning(t('settings.dingtalk.credentialsRequired', 'Please configure DingTalk credentials first'));
          setDingtalkEnableLoading(false);
          return;
        }

        await channel.enablePlugin.invoke({
          plugin_id: 'dingtalk',
          config: {},
        });

        Message.success(t('settings.dingtalk.pluginEnabled', 'DingTalk bot enabled'));
        await loadPluginStatus();
      } else {
        await channel.disablePlugin.invoke({
          plugin_id: 'dingtalk',
        });

        Message.success(t('settings.dingtalk.pluginDisabled', 'DingTalk bot disabled'));
        await loadPluginStatus();
      }
    } catch (error: unknown) {
      Message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setDingtalkEnableLoading(false);
    }
  };

  // Enable/Disable WeChat plugin
  const handleToggleWeixinPlugin = async (enabled: boolean) => {
    setWeixinEnableLoading(true);
    try {
      if (enabled) {
        if (!weixinPluginStatus?.hasToken) {
          Message.warning(t('settings.weixin.loginRequired', 'Please login with WeChat QR code first'));
          setWeixinEnableLoading(false);
          return;
        }
        await channel.enablePlugin.invoke({
          plugin_id: 'weixin',
          config: {},
        });
        Message.success(t('settings.weixin.pluginEnabled', 'WeChat channel enabled'));
        await loadPluginStatus();
      } else {
        await channel.disablePlugin.invoke({
          plugin_id: 'weixin',
        });
        Message.success(t('settings.weixin.pluginDisabled', 'WeChat channel disabled'));
        await loadPluginStatus();
      }
    } catch (error: unknown) {
      Message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setWeixinEnableLoading(false);
    }
  };

  const handleToggleWecomPlugin = async (enabled: boolean) => {
    setWecomEnableLoading(true);
    try {
      if (enabled) {
        if (!wecomPluginStatus?.hasToken) {
          Message.warning(t('settings.wecom.configureFirst', 'Please save Token and EncodingAESKey first'));
          setWecomEnableLoading(false);
          return;
        }
        await channel.enablePlugin.invoke({
          plugin_id: 'wecom',
          config: {},
        });
        Message.success(t('settings.wecom.pluginEnabled', 'WeCom channel enabled'));
        await loadPluginStatus();
      } else {
        await channel.disablePlugin.invoke({
          plugin_id: 'wecom',
        });
        Message.success(t('settings.wecom.pluginDisabled', 'WeCom channel disabled'));
        await loadPluginStatus();
      }
    } catch (error: unknown) {
      Message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setWecomEnableLoading(false);
    }
  };

  const updateExtensionFieldValue = useCallback((pluginType: string, key: string, value: string | number | boolean) => {
    setExtensionFieldValues((prev) => ({
      ...prev,
      [pluginType]: {
        ...prev[pluginType],
        [key]: value,
      },
    }));
  }, []);

  const handleToggleExtensionPlugin = useCallback(
    async (pluginType: string, enabled: boolean) => {
      const status = extensionStatuses[pluginType];
      if (!status) return;

      setExtensionLoadingMap((prev) => ({ ...prev, [pluginType]: true }));
      try {
        if (enabled) {
          const fieldValues = extensionFieldValues[pluginType] || {};
          const credentialFields = (status.extensionMeta?.credentialFields || []) as ExtensionFieldSchema[];
          const missingField = credentialFields.find((field) => {
            if (!field.required) return false;
            const value = fieldValues[field.key];
            if (field.type === 'boolean') return value === undefined;
            return value === undefined || value === '';
          });

          if (missingField) {
            Message.warning(
              t('settings.channels.extension.requiredField', {
                defaultValue: 'Please fill required field: {{field}}',
                field: missingField.label,
              })
            );
            return;
          }

          await channel.enablePlugin.invoke({
            plugin_id: status.id || pluginType,
            config: fieldValues,
          });

          Message.success(
            t('settings.channels.extension.enabled', {
              defaultValue: 'Channel enabled',
            })
          );
          await loadPluginStatus();
        } else {
          await channel.disablePlugin.invoke({
            plugin_id: status.id || pluginType,
          });
          Message.success(
            t('settings.channels.extension.disabled', {
              defaultValue: 'Channel disabled',
            })
          );
          await loadPluginStatus();
        }
      } catch (error: unknown) {
        Message.error(error instanceof Error ? error.message : String(error));
      } finally {
        setExtensionLoadingMap((prev) => ({ ...prev, [pluginType]: false }));
      }
    },
    [extensionStatuses, extensionFieldValues, t, loadPluginStatus]
  );

  const renderExtensionConfigForm = useCallback(
    (status: IChannelPluginStatus) => {
      const pluginType = status.type;
      const fields = [
        ...((status.extensionMeta?.credentialFields || []) as ExtensionFieldSchema[]),
        ...((status.extensionMeta?.configFields || []) as ExtensionFieldSchema[]),
      ];
      const values = extensionFieldValues[pluginType] || {};
      const callbackPath = '/ext-wecom-bot/webhook';
      const localCallbackUrl = webuiStatus?.localUrl
        ? `${webuiStatus.localUrl}${callbackPath}`
        : `http://localhost:25808${callbackPath}`;
      const lanCallbackUrl = webuiStatus?.networkUrl ? `${webuiStatus.networkUrl}${callbackPath}` : null;
      const publicBaseUrl =
        typeof values.publicBaseUrl === 'string' ? values.publicBaseUrl.trim().replace(/\/+$/, '') : '';
      const publicCallbackUrl = publicBaseUrl ? `${publicBaseUrl}${callbackPath}` : null;

      if (fields.length === 0) {
        return (
          <div className='text-14px text-t-secondary py-12px'>
            {status.extensionMeta?.description ||
              t('settings.channels.extension.noConfig', {
                defaultValue: 'No extra configuration required.',
              })}
          </div>
        );
      }

      return (
        <div className='space-y-10px py-4px'>
          {status.extensionMeta?.description && (
            <div className='text-13px text-t-secondary leading-relaxed'>{status.extensionMeta.description}</div>
          )}
          {pluginType === 'ext-wecom-bot' && (
            <div className='text-12px leading-relaxed p-10px rd-8px bg-[rgba(var(--orange-6),0.08)] border border-[rgba(var(--orange-6),0.3)] text-t-secondary'>
              <div className='font-500 text-t-primary mb-6px'>{t('settings.wecom.callbackTitle')}</div>
              <div>
                {t('settings.wecom.callbackLocal')} Callback URL: {localCallbackUrl}
              </div>
              {lanCallbackUrl ? (
                <div>
                  {t('settings.wecom.callbackLan')} Callback URL: {lanCallbackUrl}
                </div>
              ) : null}
              {publicCallbackUrl ? (
                <div>
                  {t('settings.wecom.callbackPublic')} Callback URL: {publicCallbackUrl}
                </div>
              ) : null}
              <div className='mt-6px'>{t('settings.wecom.callbackHint')}</div>
              <div>{t('settings.wecom.callbackRecommendation')}</div>
            </div>
          )}
          {fields.map((field) => {
            const rawValue = values[field.key];
            const label = `${field.label}${field.required ? ' *' : ''}`;

            if (field.type === 'boolean') {
              return (
                <div key={`${pluginType}-${field.key}`} className='flex items-center justify-between'>
                  <span className='text-13px text-t-primary'>{label}</span>
                  <Switch
                    checked={Boolean(rawValue)}
                    onChange={(checked) => updateExtensionFieldValue(pluginType, field.key, checked)}
                  />
                </div>
              );
            }

            if (field.type === 'number') {
              return (
                <div key={`${pluginType}-${field.key}`} className='space-y-6px'>
                  <div className='text-13px text-t-primary'>{label}</div>
                  <InputNumber
                    value={typeof rawValue === 'number' ? rawValue : undefined}
                    onChange={(value) => updateExtensionFieldValue(pluginType, field.key, Number(value || 0))}
                    className='w-full'
                  />
                </div>
              );
            }

            if (field.type === 'select') {
              return (
                <div key={`${pluginType}-${field.key}`} className='space-y-6px'>
                  <div className='text-13px text-t-primary'>{label}</div>
                  <Select
                    value={typeof rawValue === 'string' ? rawValue : undefined}
                    options={(field.options || []).map((option) => ({
                      label: option,
                      value: option,
                    }))}
                    onChange={(value) => updateExtensionFieldValue(pluginType, field.key, String(value))}
                    placeholder={t('settings.channels.extension.selectPlaceholder', { defaultValue: 'Please select' })}
                    allowClear
                  />
                </div>
              );
            }

            return (
              <div key={`${pluginType}-${field.key}`} className='space-y-6px'>
                <div className='text-13px text-t-primary'>{label}</div>
                <Input
                  value={typeof rawValue === 'string' ? rawValue : ''}
                  onChange={(value) => updateExtensionFieldValue(pluginType, field.key, value)}
                  placeholder={field.label}
                  type={field.type === 'password' ? 'password' : 'text'}
                />
              </div>
            );
          })}
        </div>
      );
    },
    [extensionFieldValues, t, updateExtensionFieldValue, webuiStatus]
  );

  // Build channel configurations
  const channels: ChannelConfig[] = useMemo(() => {
    const telegramChannel: ChannelConfig = {
      id: 'telegram',
      title: t('settings.channels.telegramTitle', 'Telegram'),
      description: t('settings.channels.telegramDesc', 'Chat with Workbarn assistant via Telegram'),
      status: 'active',
      enabled: pluginStatus?.enabled || false,
      disabled: enableLoading,
      is_connected: pluginStatus?.connected || false,
      botUsername: pluginStatus?.botUsername,
      content: (
        <TelegramConfigForm
          pluginStatus={pluginStatus}
          onStatusChange={setPluginStatus}
          onTokenChange={(token) => {
            telegramTokenRef.current = token;
          }}
        />
      ),
    };

    const slackChannel: ChannelConfig = {
      id: 'slack',
      title: t('settings.channels.slackTitle', 'Slack'),
      description: t('settings.channels.slackDesc', 'Chat with Workbarn assistant via Slack'),
      status: 'active',
      enabled: slackPluginStatus?.enabled || false,
      disabled: slackEnableLoading,
      is_connected: slackPluginStatus?.connected || false,
      botUsername: slackPluginStatus?.botUsername,
      content: (
        <SlackConfigForm
          pluginStatus={slackPluginStatus}
          onStatusChange={setSlackPluginStatus}
          onTokenChange={(token) => {
            slackTokenRef.current = token;
          }}
        />
      ),
    };

    const discordChannel: ChannelConfig = {
      id: 'discord',
      title: t('settings.channels.discordTitle', 'Discord'),
      description: t('settings.channels.discordDesc', 'Chat with Workbarn assistant via Discord'),
      status: 'active',
      enabled: discordPluginStatus?.enabled || false,
      disabled: discordEnableLoading,
      is_connected: discordPluginStatus?.connected || false,
      botUsername: discordPluginStatus?.botUsername,
      content: (
        <DiscordConfigForm
          pluginStatus={discordPluginStatus}
          onStatusChange={setDiscordPluginStatus}
          onTokenChange={(token) => {
            discordTokenRef.current = token;
          }}
        />
      ),
    };

    const larkChannel: ChannelConfig = {
      id: 'lark',
      title: t('settings.channels.larkTitle', 'Lark / Feishu'),
      description: t('settings.channels.larkDesc', 'Chat with Workbarn assistant via Lark or Feishu'),
      status: 'active',
      enabled: larkPluginStatus?.enabled || false,
      disabled: larkEnableLoading,
      is_connected: larkPluginStatus?.connected || false,
      content: <LarkConfigForm pluginStatus={larkPluginStatus} onStatusChange={setLarkPluginStatus} />,
    };

    const dingtalkChannel: ChannelConfig = {
      id: 'dingtalk',
      title: t('settings.channels.dingtalkTitle', 'DingTalk'),
      description: t('settings.channels.dingtalkDesc', 'Chat with Workbarn assistant via DingTalk'),
      status: 'active',
      enabled: dingtalkPluginStatus?.enabled || false,
      disabled: dingtalkEnableLoading,
      is_connected: dingtalkPluginStatus?.connected || false,
      content: <DingTalkConfigForm pluginStatus={dingtalkPluginStatus} onStatusChange={setDingtalkPluginStatus} />,
    };

    const weixinChannel: ChannelConfig = {
      id: 'weixin',
      title: t('settings.channels.weixinTitle', 'WeChat'),
      description: t('settings.channels.weixinDesc', 'Chat with Workbarn assistant via WeChat'),
      status: 'active',
      enabled: weixinPluginStatus?.enabled || false,
      disabled: weixinEnableLoading,
      is_connected: weixinPluginStatus?.connected || false,
      content: <WeixinConfigForm pluginStatus={weixinPluginStatus} onStatusChange={setWeixinPluginStatus} />,
    };

    const wecomChannel: ChannelConfig = {
      id: 'wecom',
      title: t('settings.channels.wecomTitle', 'WeCom'),
      description: t('settings.channels.wecomDesc', 'Chat with Workbarn assistant via WeCom (Enterprise WeChat)'),
      status: 'coming_soon' as const,
      enabled: false,
      disabled: true,
      content: (
        <div className='text-14px text-t-secondary py-12px'>
          {t('settings.channels.comingSoonDesc', 'Support for {{channel}} is coming soon', {
            channel: t('settings.channels.wecomTitle', 'WeCom'),
          })}
        </div>
      ),
    };

    const extensionChannels: ChannelConfig[] = Object.values(extensionStatuses)
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .map((status) => ({
        id: status.type,
        title: status.name,
        description:
          status.extensionMeta?.description ||
          t('settings.channels.extension.defaultDesc', {
            defaultValue: 'Extension channel plugin',
          }),
        status: 'active',
        enabled: status.enabled || false,
        disabled: extensionLoadingMap[status.type] || false,
        is_connected: status.connected || false,
        icon: status.extensionMeta?.icon,
        isExtension: true,
        content: renderExtensionConfigForm(status),
      }));

    return [
      telegramChannel,
      slackChannel,
      discordChannel,
      larkChannel,
      dingtalkChannel,
      weixinChannel,
      wecomChannel,
      ...extensionChannels,
    ];
  }, [
    pluginStatus,
    slackPluginStatus,
    discordPluginStatus,
    larkPluginStatus,
    dingtalkPluginStatus,
    extensionStatuses,
    extensionLoadingMap,
    enableLoading,
    slackEnableLoading,
    discordEnableLoading,
    larkEnableLoading,
    dingtalkEnableLoading,
    weixinPluginStatus,
    weixinEnableLoading,
    wecomPluginStatus,
    wecomEnableLoading,
    webuiStatus,
    renderExtensionConfigForm,
    t,
  ]);

  // Get toggle handler for each channel
  const getToggleHandler = (channelId: string) => {
    if (channelId === 'telegram') return handleTogglePlugin;
    if (channelId === 'slack') return handleToggleSlackPlugin;
    if (channelId === 'discord') return handleToggleDiscordPlugin;
    if (channelId === 'lark') return handleToggleLarkPlugin;
    if (channelId === 'dingtalk') return handleToggleDingtalkPlugin;
    if (channelId === 'weixin') return handleToggleWeixinPlugin;
    if (channelId === 'wecom') return handleToggleWecomPlugin;
    if (extensionStatuses[channelId]) {
      return (enabled: boolean) => {
        void handleToggleExtensionPlugin(channelId, enabled);
      };
    }
    return undefined;
  };
  const channelGuideText = t('settings.webui.featureChannelsDesc', {
    defaultValue: 'Connect Telegram, Lark, and DingTalk to interact with Workbarn from IM apps.',
  });
  const channelSetupSteps = [
    t('settings.channels.selectFirst', {
      defaultValue: 'Select a channel and configure credentials.',
    }),
    t('settings.channels.enableAfterConfig', {
      defaultValue: 'Enable it and start chatting with your AI assistant.',
    }),
  ];

  return (
    <WorkbarnScrollArea className={isPageMode ? 'h-full' : ''}>
      <div className='px-[12px] md:px-[28px]'>
        <h2 className='text-20px font-500 text-t-primary m-0'>{t('settings.channels.title', 'Channels')}</h2>
        <div className='space-y-8px mt-10px'>
          <div className='text-13px text-t-secondary leading-relaxed'>{channelGuideText}</div>
          <div className='flex flex-wrap gap-x-12px gap-y-6px'>
            {channelSetupSteps.map((stepLabel, idx) => (
              <div key={stepLabel} className='inline-flex items-center gap-6px'>
                <span className='inline-flex items-center justify-center w-16px h-16px rd-50% text-10px font-600 bg-[rgba(var(--primary-6),0.12)] text-[rgb(var(--primary-6))]'>
                  {idx + 1}
                </span>
                <CheckOne theme='outline' size='12' className='text-[rgb(var(--primary-6))]' />
                <span className='text-12px text-t-secondary'>{stepLabel}</span>
              </div>
            ))}
          </div>
        </div>

        <div className='space-y-12px mt-12px'>
          {channels.map((channelConfig) => (
            <ChannelItem
              key={channelConfig.id}
              channel={channelConfig}
              isCollapsed={collapseKeys[channelConfig.id] || false}
              onToggleCollapse={() => handleToggleCollapse(channelConfig.id)}
              onToggleEnabled={getToggleHandler(channelConfig.id)}
            />
          ))}
        </div>
      </div>
    </WorkbarnScrollArea>
  );
};

export default ChannelModalContent;
