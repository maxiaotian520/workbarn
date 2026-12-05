import { useLocation, useNavigate } from 'react-router-dom';
import { FolderOpen, FileText } from '@icon-park/react';
import SettingsPageHeader from '../components/SettingsPageHeader';
import ProjectMemory from './ProjectMemory';
import styles from './DesktopModules.module.css';
import React, { useEffect, useState } from 'react';
import { Alert, Button, Card, Input, Space, Tabs, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { NativeSession, WorkspaceView } from '@/common/platformTypes';

type View = WorkspaceView & { native: NativeSession[] };
export default function WorkspacePanel(): React.ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const requested = location.state as { root?: string; tab?: string } | null;
  const [tab, setTab] = useState(requested?.tab || 'files');
  const [view, setView] = useState<View | null>(null);
  const [text, setText] = useState('');
  const [command, setCommand] = useState('git status --short --branch');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = async (root?: string): Promise<void> => {
    try {
      const result = await window.workbarnAPI?.request('workspace', root ? { root } : undefined);
      setView(result as View);
      setError('');
    } catch (cause) {
      setError((cause as Error).message);
    }
  };
  useEffect(() => {
    void load(requested?.root);
    setTab(requested?.tab || 'files');
  }, [requested?.root, requested?.tab]);
  const choose = async (): Promise<void> => {
    const root = await window.workbarnAPI?.request('chooseWorkspace');
    if (typeof root === 'string' && root) await load(root);
  };
  const execute = async (): Promise<void> => {
    setBusy(true);
    try {
      setText(String(await window.workbarnAPI?.request('command', { root: view?.root, command })));
    } catch (cause) {
      setText((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={styles.page} data-testid='workbarn-workspace'>
      <div className={styles.content}>
        <SettingsPageHeader
          sticky={false}
          title={t('update.workbarn.workspace')}
          description={t('update.workbarn.workspaceDescription')}
          actions={
            <Button
              disabled={!view}
              onClick={() => void navigate('/guid', { state: { workspace: view?.root } })}
              data-testid='workspace-new-conversation'
            >
              {t('update.workbarn.newProjectConversation')}
            </Button>
          }
        />
        <div className={styles.toolbar}>
          <Button type='primary' onClick={() => void choose()}>
            {t('update.workbarn.chooseFolder')}
          </Button>
          <Button onClick={() => void load(view?.root)}>{t('update.workbarn.refresh')}</Button>
          <div className={styles.path} data-testid='workspace-path'>
            {view?.root}
          </div>
        </div>
        {error && <Alert type='error' content={error} />}
        <Tabs activeTab={tab} onChange={setTab}>
          <Tabs.TabPane key='files' title={t('update.workbarn.files')}>
            <div className={styles.fileList}>
              {view?.files.map((file) => (
                <Button
                  key={file.name}
                  className={styles.fileRow}
                  icon={
                    file.directory ? <FolderOpen theme='outline' size={16} /> : <FileText theme='outline' size={16} />
                  }
                  type='text'
                  onClick={() => {
                    if (file.directory) return;
                    void window.workbarnAPI
                      ?.request('readFile', { root: view.root, relative: file.name })
                      .then((result) => setText(String(result)))
                      .catch((cause: Error) => setText(cause.message));
                  }}
                >
                  <span>{file.name}</span>
                </Button>
              ))}
            </div>
          </Tabs.TabPane>
          <Tabs.TabPane key='git' title={t('update.workbarn.git')}>
            <pre className={styles.code}>{view?.git || t('update.workbarn.noGit')}</pre>
          </Tabs.TabPane>
          <Tabs.TabPane key='shell' title={t('update.workbarn.shell')}>
            <Alert type='info' content={t('update.workbarn.shellHint')} />
            <div className={styles.command}>
              <Input value={command} onChange={setCommand} onPressEnter={() => void execute()} />
              <Button type='primary' loading={busy} onClick={() => void execute()}>
                {t('update.workbarn.run')}
              </Button>
            </div>
          </Tabs.TabPane>
          <Tabs.TabPane key='native' title={t('update.workbarn.native')}>
            <Alert type='info' content={t('update.workbarn.nativeHint')} />
            {(view?.native || []).map((session) => (
              <Card
                key={session.engine + session.id}
                className='mt-8px'
                title={
                  <Space>
                    <Typography.Text bold>{session.engine}</Typography.Text>
                    <Typography.Text>{session.title}</Typography.Text>
                  </Space>
                }
              >
                <Typography.Paragraph>
                  {session.workspace} · {session.id} · {session.date}
                </Typography.Paragraph>
                <Button
                  onClick={() =>
                    void window.workbarnAPI
                      ?.request('resume', { id: session.id, engine: session.engine })
                      .then((result) => setText(String(result)))
                  }
                >
                  {t('update.workbarn.viewHistory')}
                </Button>
              </Card>
            ))}
          </Tabs.TabPane>
          <Tabs.TabPane key='memory' title={t('update.workbarn.projectMemory')}>
            {view && <ProjectMemory key={view.root} root={view.root} />}
          </Tabs.TabPane>
        </Tabs>
        {text && (
          <Card title={t('update.workbarn.output')}>
            <pre className={styles.code}>{text}</pre>
          </Card>
        )}
      </div>
    </div>
  );
}
