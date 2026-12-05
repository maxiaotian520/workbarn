import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Empty, Input, Message, Select, Space, Tag, Typography } from '@arco-design/web-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ipcBridge } from '@/common';
import type { ExecutionSelection, ImprovementTask } from '@/common/platformTypes';
import ExecutionControls from './ExecutionControls';
import styles from '../DesktopModules.module.css';

/**
 * The earlier improvement flow: read-only plans reviewed in the Update Center and the read-only self-improve chat.
 * Kept so older tasks stay viewable and resumable.
 */
export default function LegacyTasks(): React.ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [tasks, setTasks] = useState<ImprovementTask[]>([]);
  const [request, setRequest] = useState('');
  const [engine, setEngine] = useState<'claude' | 'codex'>('codex');
  const [choices, setChoices] = useState<Record<'claude' | 'codex', ExecutionSelection>>(() => {
    try {
      return { claude: {}, codex: {}, ...JSON.parse(localStorage.getItem('workbarn.execution') || '{}') };
    } catch {
      return { claude: {}, codex: {} };
    }
  });
  const selection = choices[engine];
  const changeSelection = (value: ExecutionSelection): void => {
    const next = { ...choices, [engine]: value };
    setChoices(next);
    localStorage.setItem('workbarn.execution', JSON.stringify(next));
  };
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState<{ root: string; directory: string } | null>(null);
  const reload = useCallback(async (): Promise<void> => {
    setTasks(((await window.workbarnAPI?.request('improvementList')) as ImprovementTask[]) || []);
  }, []);
  useEffect(() => {
    void window.workbarnAPI
      ?.request('improvementInfo')
      .then((result) => setInfo(result as { root: string; directory: string }));
    void reload();
    const timer = setInterval(() => void reload(), 3000);
    return () => clearInterval(timer);
  }, [reload]);
  const startChat = async (): Promise<void> => {
    try {
      const assistants = await ipcBridge.assistants.list.invoke();
      const rows = Array.isArray(assistants) ? assistants : [];
      const selected = rows.find(
        (row) =>
          row.source === 'generated' && (engine === 'claude' ? /claude/i.test(row.name) : /codex/i.test(row.name))
      );
      if (!selected || !info) throw new Error(t('update.workbarn.cliUnavailable'));
      void navigate('/guid', {
        state: {
          workspace: info.root,
          selectedAssistantId: selected.id,
          workbarnMode: 'self-improve',
          prefillPrompt: request,
          workbarnExecution: { ...selection, assistantId: selected.id },
        },
      });
    } catch (cause) {
      Message.error((cause as Error).message);
    }
  };
  return (
    <div className='flex flex-col gap-16px' data-testid='workbarn-improvements-legacy'>
      <Typography.Paragraph type='secondary'>{t('update.workbarn.moduleIntegrationHint')}</Typography.Paragraph>
      <Alert type='info' content={t('update.workbarn.improvementSafetyHint')} />
      <Card title={t('update.workbarn.newImprovement')}>
        <Space direction='vertical' className='w-full'>
          <Input.TextArea
            autoSize={{ minRows: 4, maxRows: 14 }}
            value={request}
            onChange={setRequest}
            placeholder={t('update.workbarn.improvementPlaceholder')}
            data-testid='improvement-request'
          />
          <div className={styles.toolbar}>
            <Select data-testid='improvement-engine' value={engine} onChange={setEngine} className='w-180px'>
              <Select.Option value='codex'>Codex CLI</Select.Option>
              <Select.Option value='claude'>Claude Code</Select.Option>
            </Select>
            <ExecutionControls engine={engine} value={selection} onChange={changeSelection} />
            <Button
              type='primary'
              disabled={!request.trim()}
              loading={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await window.workbarnAPI?.request('improvementCreate', { request, engine, ...selection });
                  setRequest('');
                  await reload();
                } catch (cause) {
                  Message.error((cause as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {t('update.workbarn.generateImprovementPlan')}
            </Button>
            <Button onClick={() => void startChat()} data-testid='start-platform-chat'>
              {t('update.workbarn.openImprovementChat')}
            </Button>
            <Button onClick={() => void navigate('/workspace', { state: { root: info?.root, tab: 'memory' } })}>
              {t('update.workbarn.platformMemory')}
            </Button>
          </div>
        </Space>
      </Card>
      {!tasks.length && <Empty description={t('update.workbarn.noImprovementTasks')} />}
      {tasks.map((task) => (
        <Card
          key={task.id}
          title={task.title || task.request.slice(0, 120)}
          extra={<Tag>{task.buildStatus || task.status}</Tag>}
        >
          <Typography.Paragraph className='whitespace-pre-wrap'>{task.request}</Typography.Paragraph>
          {task.plan && <Typography.Paragraph className='whitespace-pre-wrap'>{task.plan}</Typography.Paragraph>}
          {task.error && <Alert type='error' content={task.error} />}
          {!!task.replaces?.length && <Alert type='warning' content={task.replaces.join('\n')} />}
          <div className={`${styles.toolbar} mt-12px`}>
            {task.featureId && (
              <Button
                type='primary'
                onClick={() => void navigate('/updates', { state: { featureId: task.featureId } })}
              >
                {t('update.workbarn.reviewImprovement')}
              </Button>
            )}
            {(['failed', 'interrupted', 'queued'].includes(task.status) || task.buildStatus === 'failed') && (
              <Button
                onClick={async () => {
                  try {
                    await window.workbarnAPI?.request('improvementResume', { id: task.id, engine, ...selection });
                    await reload();
                  } catch (cause) {
                    Message.error((cause as Error).message);
                  }
                }}
              >
                {t('update.workbarn.resumeImprovement')}
              </Button>
            )}
            <Typography.Text type='secondary'>
              {task.engine} · {task.updatedAt}
            </Typography.Text>
          </div>
          <Typography.Paragraph className='mt-12px break-all select-text' type='secondary'>
            {info?.directory}\{task.id}\handoff.json
          </Typography.Paragraph>
        </Card>
      ))}
      <Typography.Paragraph type='secondary'>
        {t('update.workbarn.improvementStorageHint')}
        <br />
        {info?.directory}
      </Typography.Paragraph>
    </div>
  );
}
