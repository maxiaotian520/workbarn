import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Empty,
  Input,
  Message,
  Modal,
  Pagination,
  Popconfirm,
  Space,
  Select,
  Switch,
  InputNumber,
  Tabs,
  Tag,
  Typography,
} from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { ProjectMemoryEntry, ProjectMemoryView, MemorySettings, MemoryStatus } from '@/common/platformTypes';
import CliMemoryReference from './CliMemoryReference';
import ProjectHistory from './ProjectHistory';
import styles from './DesktopModules.module.css';

type EngineStatus = {
  settings: MemorySettings;
  modelReady: boolean;
  vectors: number;
  indexed: number;
  lastError: string;
  queue: { state: string; count: number }[];
  recentRuns: { id: string; state: string; started_at: number; error?: string }[];
  trace: { at: string; query: string; mode: string; entries: { id: string; title: string }[] } | null;
};
type MemoryDetail = { entry: ProjectMemoryEntry; revisions: ProjectMemoryEntry[]; sources: ProjectMemoryEntry[] };
const statusKeys = {
  active: 'statusActive',
  superseded: 'statusSuperseded',
  disputed: 'statusDisputed',
  archived: 'statusArchived',
  all: 'statusAll',
} as const;
export default function UnifiedMemoryEditor({ root }: { root: string }): React.ReactElement {
  const { t } = useTranslation();
  const [view, setView] = useState<ProjectMemoryView | null>(null);
  const [notes, setNotes] = useState('');
  const [preferences, setPreferences] = useState('');
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const requestSequence = useRef(0);
  const [statusFilter, setStatusFilter] = useState('all');
  const [engine, setEngine] = useState<EngineStatus | null>(null);
  const [settings, setSettings] = useState<MemorySettings | null>(null);
  const [detail, setDetail] = useState<MemoryDetail | null>(null);
  const [editing, setEditing] = useState<ProjectMemoryEntry | null>(null);
  const reload = useCallback(async (): Promise<void> => {
    const sequence = ++requestSequence.current;
    const result = (await window.workbarnAPI?.request('memoryView', {
      root,
      query,
      offset,
      status: statusFilter,
    })) as ProjectMemoryView;
    if (!result) throw new Error('The desktop memory service is unavailable.');
    if (sequence !== requestSequence.current) return;
    setView(result);
    setError('');
  }, [root, query, offset, statusFilter]);
  useEffect(() => {
    void reload().catch((cause: Error) => setError(cause.message));
  }, [reload]);
  useEffect(() => {
    if (!view) return;
    setNotes(view.notes);
  }, [view?.project.id, view?.notesHash]);
  useEffect(() => {
    if (!view) return;
    setPreferences(view.preferences);
  }, [view?.preferencesHash]);
  useEffect(() => {
    setDetail(null);
    setEngine(null);
    setSettings(null);
  }, [root]);
  useEffect(() => {
    if (!view) return;
    let cancelled = false;
    const scope = view.project.id;
    const load = async (): Promise<void> => {
      const result = (await window.workbarnAPI?.request('memoryEngineStatus', { scope })) as EngineStatus;
      if (!cancelled && result) {
        setEngine(result);
        setSettings((current) => current || result.settings);
      }
    };
    void load().catch((cause: Error) => {
      if (!cancelled) setError(cause.message);
    });
    const timer = setInterval(() => void load().catch((): void => undefined), 8000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [view?.project.id]);
  const showDetails = async (entry: ProjectMemoryEntry): Promise<void> => {
    if (!view) return;
    try {
      setDetail(
        (await window.workbarnAPI?.request('memoryDetails', { scope: view.project.id, id: entry.id })) as MemoryDetail
      );
    } catch (cause) {
      Message.error((cause as Error).message);
    }
  };
  const act = async (callback: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    try {
      await callback();
      await reload();
      Message.success(t('common.saveSuccess'));
    } catch (cause) {
      Message.error((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className='flex flex-col gap-16px' data-testid='project-memory-panel'>
      {error && <Alert type='error' content={error} />}
      <Alert type='info' content={t('update.workbarn.unifiedMemoryHint')} />
      {view && (
        <>
          <div className={styles.path} data-testid='memory-storage-path'>
            {view.directory}
          </div>
          <Tabs defaultActiveTab='shared'>
            <Tabs.TabPane key='shared' title={t('update.workbarn.sharedNotes')}>
              <div className='flex flex-col gap-16px'>
                <Card title={t('update.workbarn.projectNotes')}>
                  <Typography.Paragraph type='secondary'>{t('update.workbarn.projectNotesHint')}</Typography.Paragraph>
                  <Input.TextArea
                    value={notes}
                    onChange={setNotes}
                    autoSize={{ minRows: 7, maxRows: 20 }}
                    data-testid='project-memory-notes'
                  />
                  <Button
                    type='primary'
                    className='mt-12px'
                    loading={busy}
                    onClick={() =>
                      void act(async () =>
                        window.workbarnAPI?.request('memorySave', {
                          scope: view.project.id,
                          notes,
                          expectedHash: view.notesHash,
                        })
                      )
                    }
                    data-testid='save-project-memory'
                  >
                    {t('common.save')}
                  </Button>
                </Card>
                <Card title={t('update.workbarn.globalPreferences')}>
                  <Typography.Paragraph type='secondary'>
                    {t('update.workbarn.globalPreferencesHint')}
                  </Typography.Paragraph>
                  <Input.TextArea
                    value={preferences}
                    onChange={setPreferences}
                    autoSize={{ minRows: 3, maxRows: 10 }}
                    data-testid='global-memory-notes'
                  />
                  <Button
                    className='mt-12px'
                    loading={busy}
                    onClick={() =>
                      void act(async () =>
                        window.workbarnAPI?.request('memoryPreferences', {
                          text: preferences,
                          expectedHash: view.preferencesHash,
                        })
                      )
                    }
                  >
                    {t('common.save')}
                  </Button>
                </Card>
              </div>
            </Tabs.TabPane>
            <Tabs.TabPane key='engine' title={t('update.workbarn.memoryEngine')}>
              <div className='flex flex-col gap-16px' data-testid='memory-engine-panel'>
                <Alert type='info' content={t('update.workbarn.memoryEngineHint')} />
                {engine && settings && (
                  <>
                    <Card title={t('update.workbarn.memoryEngineSettings')}>
                      <Space direction='vertical' className='w-full'>
                        <Space>
                          <Switch
                            checked={settings.enabled}
                            onChange={(enabled) => setSettings({ ...settings, enabled })}
                          />
                          <Typography.Text>{t('update.workbarn.memoryAutoExtract')}</Typography.Text>
                        </Space>
                        <Typography.Text type='secondary'>{t('update.workbarn.memoryCliHint')}</Typography.Text>
                        <Select
                          value={settings.engine}
                          onChange={(value) =>
                            setSettings({ ...settings, engine: value as MemorySettings['engine'], model: '' })
                          }
                          options={[
                            { value: 'claude', label: 'Claude Code' },
                            { value: 'codex', label: 'Codex CLI' },
                          ]}
                        />
                        <Input
                          value={settings.model}
                          onChange={(model) => setSettings({ ...settings, model })}
                          placeholder={t('update.workbarn.memoryModelPlaceholder')}
                        />
                        <Space>
                          <Typography.Text>{t('update.workbarn.memoryHourlyLimit')}</Typography.Text>
                          <InputNumber
                            min={1}
                            max={60}
                            value={settings.maxCallsPerHour}
                            onChange={(value) => setSettings({ ...settings, maxCallsPerHour: value })}
                          />
                        </Space>
                        <Space>
                          <Button
                            type='primary'
                            loading={busy}
                            onClick={() =>
                              void act(async () => {
                                await window.workbarnAPI?.request('memorySettings', { settings });
                                setEngine(
                                  (await window.workbarnAPI?.request('memoryEngineStatus', {
                                    scope: view.project.id,
                                  })) as EngineStatus
                                );
                              })
                            }
                          >
                            {t('common.save')}
                          </Button>
                          <Button
                            loading={busy}
                            data-testid='memory-process'
                            onClick={() =>
                              void act(async () => {
                                setEngine(
                                  (await window.workbarnAPI?.request('memoryProcess', {
                                    scope: view.project.id,
                                  })) as EngineStatus
                                );
                              })
                            }
                          >
                            {t('update.workbarn.memoryProcess')}
                          </Button>
                        </Space>
                      </Space>
                    </Card>
                    <Card title={t('update.workbarn.memoryProcessingStatus')}>
                      <Space direction='vertical' className='w-full'>
                        <Typography.Text>
                          {engine.modelReady
                            ? t('update.workbarn.memoryLocalReady')
                            : t('update.workbarn.memoryLexicalOnly')}
                        </Typography.Text>
                        <Typography.Text>
                          {t('update.workbarn.memoryIndexCounts', {
                            vectors: engine.vectors,
                            indexed: engine.indexed,
                          })}
                        </Typography.Text>
                        <Typography.Text>
                          {t('update.workbarn.memoryQueueCounts', {
                            queued: engine.queue.filter((q) => q.state === 'queued').reduce((n, q) => n + q.count, 0),
                            done: engine.queue.filter((q) => q.state === 'done').reduce((n, q) => n + q.count, 0),
                            failed: engine.queue.filter((q) => q.state === 'failed').reduce((n, q) => n + q.count, 0),
                          })}
                        </Typography.Text>
                        {engine.lastError && <Alert type='warning' content={engine.lastError} />}
                        {engine.recentRuns.map((run) => (
                          <Typography.Paragraph key={run.id} type='secondary'>
                            {new Date(run.started_at).toLocaleString()} · {run.state} {run.error || ''}
                          </Typography.Paragraph>
                        ))}
                      </Space>
                    </Card>
                    <Card title={t('update.workbarn.memoryRetrievalTrace')}>
                      {engine.trace ? (
                        <Space direction='vertical' className='w-full'>
                          <Typography.Text>{engine.trace.query}</Typography.Text>
                          <Typography.Text type='secondary'>
                            {engine.trace.at} · {engine.trace.mode}
                          </Typography.Text>
                          {engine.trace.entries.map((entry) => (
                            <Button
                              key={entry.id}
                              type='text'
                              onClick={() => void showDetails({ id: entry.id } as ProjectMemoryEntry)}
                            >
                              {entry.title}
                            </Button>
                          ))}
                        </Space>
                      ) : (
                        <Empty description={t('update.workbarn.memoryNoTrace')} />
                      )}
                    </Card>
                  </>
                )}
              </div>
            </Tabs.TabPane>
            <Tabs.TabPane key='automatic' title={t('update.workbarn.automaticMemories')}>
              <div className='flex flex-col gap-12px' data-testid='automatic-memory-list'>
                <div className={styles.toolbar}>
                  <Select
                    value={statusFilter}
                    onChange={(value) => {
                      setStatusFilter(value);
                      setOffset(0);
                    }}
                    options={Object.entries(statusKeys).map(([value, key]) => ({
                      value,
                      label: t(`update.workbarn.${key}`),
                    }))}
                  />
                  <Input.Search
                    value={query}
                    onChange={(text) => {
                      setQuery(text);
                      setOffset(0);
                    }}
                    placeholder={t('update.workbarn.searchMemories')}
                  />
                  <Button onClick={() => void reload().catch((cause: Error) => Message.error(cause.message))}>
                    {t('update.workbarn.refresh')}
                  </Button>
                </div>
                {!view.entries.length && <Empty description={t('update.workbarn.noMemories')} />}
                {view.entries.map((entry) => (
                  <Card
                    key={entry.id}
                    title={<span className='break-words'>{entry.title}</span>}
                    extra={
                      <Space>
                        <Tag>{t(`update.workbarn.${statusKeys[entry.status || 'active']}`)}</Tag>
                        {entry.extracted && <Tag>{t('update.workbarn.memoryExtracted')}</Tag>}
                        <Tag>{entry.category || entry.kind}</Tag>
                        {entry.edited && <Tag>{t('update.workbarn.userEdited')}</Tag>}
                      </Space>
                    }
                  >
                    <Typography.Paragraph className='whitespace-pre-wrap'>
                      {entry.text.slice(0, 1800)}
                    </Typography.Paragraph>
                    <div className={styles.toolbar}>
                      <Typography.Text type='secondary'>
                        {entry.provider} · {entry.updatedAt}
                      </Typography.Text>
                      <Checkbox
                        checked={entry.pinned}
                        onChange={(pinned) =>
                          void act(async () =>
                            window.workbarnAPI?.request('memoryEdit', {
                              scope: view.project.id,
                              id: entry.id,
                              revision: entry.revision,
                              patch: { pinned },
                            })
                          )
                        }
                      >
                        {t('update.workbarn.pinMemory')}
                      </Checkbox>
                      <Button onClick={() => void showDetails(entry)}>{t('update.workbarn.memoryDetails')}</Button>
                      {(entry.status === 'disputed' ||
                        entry.status === 'superseded' ||
                        entry.status === 'archived') && (
                        <Popconfirm
                          title={t('update.workbarn.memoryActivateConfirm')}
                          onOk={() =>
                            act(async () =>
                              window.workbarnAPI?.request('memoryEdit', {
                                scope: view.project.id,
                                id: entry.id,
                                revision: entry.revision,
                                patch: { status: 'active' as MemoryStatus },
                              })
                            )
                          }
                        >
                          <Button>{t('update.workbarn.memoryActivate')}</Button>
                        </Popconfirm>
                      )}
                      {(!entry.status || entry.status === 'active') && (
                        <Button
                          onClick={() =>
                            void act(async () =>
                              window.workbarnAPI?.request('memoryEdit', {
                                scope: view.project.id,
                                id: entry.id,
                                revision: entry.revision,
                                patch: { status: 'archived' as MemoryStatus },
                              })
                            )
                          }
                        >
                          {t('update.workbarn.memoryArchive')}
                        </Button>
                      )}
                      <Button onClick={() => setEditing({ ...entry })}>{t('common.edit')}</Button>
                      <Popconfirm
                        title={t('update.workbarn.deleteMemoryConfirm')}
                        onOk={() =>
                          act(async () =>
                            window.workbarnAPI?.request('memoryEdit', {
                              scope: view.project.id,
                              id: entry.id,
                              revision: entry.revision,
                              patch: { deleted: true },
                            })
                          )
                        }
                      >
                        <Button status='danger'>{t('common.delete')}</Button>
                      </Popconfirm>
                    </div>
                  </Card>
                ))}
                <Pagination
                  total={view.total}
                  pageSize={100}
                  current={Math.floor(offset / 100) + 1}
                  onChange={(page) => setOffset((page - 1) * 100)}
                  hideOnSinglePage
                />
              </div>
            </Tabs.TabPane>
            <Tabs.TabPane key='history' title={t('update.workbarn.projectHistory')}>
              <ProjectHistory scope={view.project.id} />
            </Tabs.TabPane>
            <Tabs.TabPane key='native' title={t('update.workbarn.nativeMemoryReference')}>
              <CliMemoryReference root={root} />
            </Tabs.TabPane>
          </Tabs>
          <Typography.Paragraph type='secondary'>
            {t('update.workbarn.portableStorageHint')}
            <br />
            {view.recordsDirectory}
          </Typography.Paragraph>
        </>
      )}
      <Modal
        className={styles.memoryDetails}
        visible={Boolean(detail)}
        title={t('update.workbarn.memoryDetails')}
        footer={null}
        onCancel={() => setDetail(null)}
      >
        {detail && (
          <Space direction='vertical' className='w-full' data-testid='memory-detail-panel'>
            <Typography.Title heading={6}>{detail.entry.title}</Typography.Title>
            <Typography.Paragraph className='whitespace-pre-wrap'>{detail.entry.text}</Typography.Paragraph>
            <Typography.Text type='secondary'>
              {detail.entry.id} · {detail.entry.semanticKey || detail.entry.kind}
            </Typography.Text>
            <Typography.Text type='secondary'>
              {detail.entry.validFrom || detail.entry.createdAt} ·{' '}
              {detail.entry.verification === 'reported'
                ? t('update.workbarn.memoryReported')
                : t('update.workbarn.memorySourceUser')}
            </Typography.Text>
            <Typography.Title heading={6}>{t('update.workbarn.memorySources')}</Typography.Title>
            {!detail.sources.length && (
              <Typography.Text type='secondary'>{t('update.workbarn.memoryLegacySource')}</Typography.Text>
            )}
            {detail.sources.map((source) => (
              <Card key={source.id} title={source.title}>
                <Typography.Paragraph className='whitespace-pre-wrap'>{source.text}</Typography.Paragraph>
                <Typography.Text type='secondary'>
                  {source.provider} · {source.sourceAt || source.createdAt} · {source.conversationId || source.id}
                </Typography.Text>
              </Card>
            ))}
            <Typography.Title heading={6}>{t('update.workbarn.memoryRevisions')}</Typography.Title>
            {detail.revisions.map((previous) => (
              <Card key={previous.revision} title={`${previous.revision} · ${previous.updatedAt}`}>
                <Typography.Paragraph className='whitespace-pre-wrap'>{previous.text}</Typography.Paragraph>
                <Button
                  loading={busy}
                  onClick={() =>
                    void act(async () => {
                      if (!view) return;
                      await window.workbarnAPI?.request('memoryEdit', {
                        scope: view.project.id,
                        id: detail.entry.id,
                        revision: detail.entry.revision,
                        patch: { title: previous.title, text: previous.text },
                      });
                      setDetail(
                        (await window.workbarnAPI?.request('memoryDetails', {
                          scope: view.project.id,
                          id: detail.entry.id,
                        })) as MemoryDetail
                      );
                    })
                  }
                >
                  {t('update.workbarn.memoryRestoreVersion')}
                </Button>
              </Card>
            ))}
          </Space>
        )}
      </Modal>
      <Modal
        visible={Boolean(editing)}
        title={t('update.workbarn.editMemory')}
        onCancel={() => setEditing(null)}
        confirmLoading={busy}
        onOk={async () => {
          if (!editing || !view) return;
          setBusy(true);
          try {
            await window.workbarnAPI?.request('memoryEdit', {
              scope: view.project.id,
              id: editing.id,
              revision: editing.revision,
              patch: { title: editing.title, text: editing.text },
            });
            await reload();
            setEditing(null);
          } catch (cause) {
            Message.error((cause as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {editing && (
          <Space direction='vertical' className='w-full'>
            <Input value={editing.title} onChange={(title) => setEditing({ ...editing, title })} />
            <Input.TextArea
              autoSize={{ minRows: 8, maxRows: 22 }}
              value={editing.text}
              onChange={(text) => setEditing({ ...editing, text })}
            />
          </Space>
        )}
      </Modal>
    </div>
  );
}
