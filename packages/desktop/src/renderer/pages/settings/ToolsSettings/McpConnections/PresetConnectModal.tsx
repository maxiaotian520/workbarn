import { Button, Input, Modal, Typography } from '@arco-design/web-react';
import { LinkOne } from '@icon-park/react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { shell } from '@/common/adapter/ipcBridge';
import type { IMcpServerTransport } from '@/common/config/storage';
import { CLAUDE_CONNECTORS_URL, presetCliCommands, transportTarget, type McpPreset } from './presets';

type PresetConnectModalProps = {
  preset: McpPreset | null;
  onCancel: () => void;
  /** Persist the preset as a Workbarn connection. */
  onAdd: (preset: McpPreset, value: string) => Promise<void>;
  /** Re-scan Claude Code / Codex after the user connected an account app. */
  onRefresh: () => void;
};

/** Guided setup for a preset: account apps go through the CLI login, the rest are added here. */
const PresetConnectModal: React.FC<PresetConnectModalProps> = ({ preset, onCancel, onAdd, onRefresh }) => {
  const { t } = useTranslation();
  const [value, setValue] = React.useState('');
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => setValue(''), [preset?.id]);

  if (!preset) return null;

  const isAccount = preset.setup === 'account';
  const needsValue = preset.setup === 'token' || preset.setup === 'path';
  const commands = presetCliCommands(preset);
  const endpoint: IMcpServerTransport = preset.transport;

  const handleAdd = async (): Promise<void> => {
    setSaving(true);
    try {
      await onAdd(preset, value);
    } finally {
      setSaving(false);
    }
  };

  const footer = isAccount ? (
    <div className='flex justify-end gap-8px'>
      <Button onClick={onCancel}>{t('common.cancel')}</Button>
      <Button
        type='primary'
        onClick={() => {
          onRefresh();
          onCancel();
        }}
      >
        {t('mcp.connections.doneRefresh')}
      </Button>
    </div>
  ) : (
    <div className='flex justify-end gap-8px'>
      <Button onClick={onCancel}>{t('common.cancel')}</Button>
      <Button
        type='primary'
        loading={saving}
        disabled={needsValue && !value.trim()}
        onClick={() => void handleAdd()}
        data-testid='mcp-preset-add'
      >
        {t('mcp.connections.add')}
      </Button>
    </div>
  );

  return (
    <Modal
      visible
      title={t('mcp.connections.connectTitle', { name: preset.name })}
      onCancel={onCancel}
      footer={footer}
      unmountOnExit
    >
      <div className='flex flex-col gap-12px text-13px text-t-primary'>
        {isAccount ? (
          <>
            <div>{t('mcp.connections.accountIntro', { name: preset.name })}</div>
            <Button
              type='outline'
              icon={<LinkOne theme='outline' size='14' />}
              onClick={() => void shell.openExternal.invoke(CLAUDE_CONNECTORS_URL)}
            >
              {t('mcp.connections.openClaudeConnectors')}
            </Button>
            {commands ? (
              <div className='flex flex-col gap-6px'>
                <div className='text-t-secondary'>{t('mcp.connections.cliAlternative')}</div>
                <Typography.Text code copyable className='break-all'>
                  {commands.claude}
                </Typography.Text>
                <Typography.Text code copyable className='break-all'>
                  {commands.codex}
                </Typography.Text>
              </div>
            ) : (
              <div className='text-t-secondary'>{t('mcp.connections.connectorOnly')}</div>
            )}
          </>
        ) : (
          <>
            <div>{t('mcp.connections.localIntro', { name: preset.name })}</div>
            <Typography.Text code className='break-all'>
              {transportTarget(endpoint)}
            </Typography.Text>
            {preset.setup === 'token' ? (
              <Input.Password
                value={value}
                onChange={setValue}
                placeholder={t('mcp.connections.tokenPlaceholder')}
                data-testid='mcp-preset-value'
              />
            ) : null}
            {preset.setup === 'path' ? (
              <Input
                value={value}
                onChange={setValue}
                placeholder={t('mcp.connections.pathPlaceholder')}
                data-testid='mcp-preset-value'
              />
            ) : null}
            <div className='text-12px text-t-secondary'>{t('mcp.connections.localHint')}</div>
          </>
        )}
      </div>
    </Modal>
  );
};

export default PresetConnectModal;
