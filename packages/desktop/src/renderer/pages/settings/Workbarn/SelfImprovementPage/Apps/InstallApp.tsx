import React, { useState } from 'react';
import { Button, Checkbox, Form, Input, Message, Modal, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { formatLaunchArgs, parseLaunchArgs } from '@/common/platformTypes';
import type { InstalledApp } from '@/common/platformTypes';

export default function InstallApp({
  app,
  onClose,
  onInstalled,
}: {
  app?: InstalledApp;
  onClose: () => void;
  onInstalled: () => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const [name, setName] = useState(app?.name || '');
  const [url, setUrl] = useState(app?.url || 'http://127.0.0.1:');
  const [workspace, setWorkspace] = useState(app?.workspace || '');
  const [memory, setMemory] = useState(!app);
  const [microphone, setMicrophone] = useState(app?.microphone || false);
  const [command, setCommand] = useState(app?.launch?.command || '');
  const [args, setArgs] = useState(app?.launch ? formatLaunchArgs(app.launch.args) : '');
  const [autoStart, setAutoStart] = useState(app?.autoStart || false);
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      title={t(app ? 'update.apps.edit' : 'update.apps.install')}
      visible
      onCancel={onClose}
      confirmLoading={busy}
      onOk={async () => {
        setBusy(true);
        try {
          const installed = (await window.workbarnAPI?.request('appInstall', {
            name,
            url,
            workspace,
            microphone,
            launch: command.trim() ? { command: command.trim(), args: parseLaunchArgs(args) } : null,
            autoStart: autoStart && Boolean(command.trim()),
          })) as InstalledApp;
          if (memory) {
            const receipt = (await window.workbarnAPI?.request('appImportMemory', { id: installed.id })) as {
              skipped: string[];
            };
            if (receipt.skipped.length)
              Message.warning(t('update.apps.partialImport', { count: receipt.skipped.length }));
          }
          onInstalled();
        } catch (cause) {
          Message.error((cause as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <Form layout='vertical'>
        <Form.Item label={t('update.apps.name')} required>
          <Input value={name} onChange={setName} data-testid='app-install-name' />
        </Form.Item>
        <Form.Item label={t('update.apps.url')} required>
          <Input value={url} onChange={setUrl} data-testid='app-install-url' />
        </Form.Item>
        <Form.Item label={t('update.apps.source')} required>
          <Typography.Paragraph>{workspace || t('update.apps.chooseSource')}</Typography.Paragraph>
          <Button
            onClick={async () => {
              const folder = await window.workbarnAPI?.request('chooseWorkspace');
              if (typeof folder === 'string') setWorkspace(folder);
            }}
            data-testid='app-install-folder'
          >
            {t('update.apps.chooseSource')}
          </Button>
        </Form.Item>
        <Form.Item label={t('update.apps.launchCommand')} extra={t('update.apps.launchHint')}>
          <Input
            value={command}
            onChange={setCommand}
            placeholder={t('update.apps.launchCommandPlaceholder')}
            data-testid='app-install-launch-command'
          />
        </Form.Item>
        <Form.Item label={t('update.apps.launchArgs')}>
          <Input
            value={args}
            onChange={setArgs}
            disabled={!command.trim()}
            placeholder={t('update.apps.launchArgsPlaceholder')}
            data-testid='app-install-launch-args'
          />
        </Form.Item>
        <Form.Item>
          <Checkbox
            checked={autoStart && Boolean(command.trim())}
            disabled={!command.trim()}
            onChange={setAutoStart}
            data-testid='app-install-auto-start'
          >
            {t('update.apps.autoStart')}
          </Checkbox>
        </Form.Item>
        <Form.Item>
          <Checkbox checked={memory} onChange={setMemory}>
            {t('update.apps.importOption')}
          </Checkbox>
        </Form.Item>
        <Form.Item>
          <Checkbox checked={microphone} onChange={setMicrophone}>
            {t('update.apps.microphone')}
          </Checkbox>
        </Form.Item>
        <Typography.Paragraph type='secondary'>{t('update.apps.installHint')}</Typography.Paragraph>
      </Form>
    </Modal>
  );
}
