import React, { useMemo, useState } from 'react';
import { Alert, Button, Input, Select, Space, Spin, Tabs, Typography } from '@arco-design/web-react';
import { Refresh } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import useSWR from 'swr';
import type { LibraryCatalog, LibraryItem, LibraryKind } from '@/common/platformTypes';
import WorkbarnScrollArea from '@/renderer/components/base/WorkbarnScrollArea';
import { useSettingsViewMode } from '@/renderer/components/settings/SettingsModal/settingsViewContext';
import SettingsPageWrapper from '../components/SettingsPageWrapper';
import LibraryDrawer from './LibraryDrawer';
import LibraryList from './LibraryList';
import {
  countByKind,
  filterItems,
  ORIGIN_LABEL,
  ORIGINS,
  OWNER_NAMES,
  OWNERS,
  type LibraryFilter,
} from './libraryModel';

export const LIBRARY_SWR_KEY = 'workbarn.library';
const KINDS: { kind: LibraryKind; label: string }[] = [
  { kind: 'rule', label: 'settings.library.tabRules' },
  { kind: 'memory', label: 'settings.library.tabMemory' },
  { kind: 'skill', label: 'settings.library.tabSkills' },
];

const scan = async (): Promise<LibraryCatalog | undefined> =>
  window.workbarnAPI ? ((await window.workbarnAPI.request('libraryScan')) as LibraryCatalog) : undefined;

/**
 * Settings → Rules, memory & skills: every rule file, memory note and skill of Claude Code, Codex and Workbarn on
 * this computer, sorted by where it came from (project, learned, imported, configured, built in).
 */
export default function LibrarySettings(): React.ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const isPageMode = useSettingsViewMode() === 'page';
  const { data, error, isLoading, isValidating, mutate } = useSWR(LIBRARY_SWR_KEY, scan);
  const [filter, setFilter] = useState<LibraryFilter>({ kind: 'rule', origin: 'all', owner: 'all', query: '' });
  const [open, setOpen] = useState<LibraryItem | null>(null);
  const items = data?.items ?? [];
  const counts = useMemo(() => countByKind(items), [items]);
  const shown = useMemo(() => filterItems(items, filter), [items, filter]);
  const update = (next: Partial<LibraryFilter>): void => setFilter((current) => ({ ...current, ...next }));

  return (
    <SettingsPageWrapper>
      <WorkbarnScrollArea className='flex-1 min-h-0 pb-16px' disableOverflow={isPageMode}>
        <Space direction='vertical' className='w-full' size={16} data-testid='library-settings'>
          <div className='flex items-start justify-between gap-12px'>
            <div className='flex flex-col gap-4px'>
              <Typography.Title heading={5} className='!m-0'>
                {t('settings.library.title')}
              </Typography.Title>
              <Typography.Text type='secondary'>{t('settings.library.description')}</Typography.Text>
            </div>
            <Button
              icon={<Refresh />}
              loading={isValidating}
              onClick={() => void mutate()}
              data-testid='library-refresh'
            >
              {t('settings.library.refresh')}
            </Button>
          </div>
          {error && (
            <Alert type='error' content={t('settings.library.loadFailed', { reason: (error as Error).message })} />
          )}
          <Tabs activeTab={filter.kind} onChange={(kind) => update({ kind: kind as LibraryKind })}>
            {KINDS.map((row) => (
              <Tabs.TabPane key={row.kind} title={`${t(row.label)} (${counts[row.kind]})`} />
            ))}
          </Tabs>
          {filter.kind === 'memory' && (
            <Alert
              type='info'
              content={t('settings.library.memoryHint')}
              action={
                <Button size='mini' type='text' onClick={() => void navigate('/workspace')}>
                  {t('settings.library.openMemory')}
                </Button>
              }
            />
          )}
          <div className='flex flex-wrap items-center gap-8px'>
            <Select
              className='w-180px'
              value={filter.origin}
              onChange={(origin) => update({ origin })}
              options={[
                { label: t('settings.library.allOrigins'), value: 'all' },
                ...ORIGINS.map((origin) => ({ label: t(ORIGIN_LABEL[origin]), value: origin })),
              ]}
              data-testid='library-origin'
            />
            <Select
              className='w-160px'
              value={filter.owner}
              onChange={(owner) => update({ owner })}
              options={[
                { label: t('settings.library.allTools'), value: 'all' },
                ...OWNERS.map((owner) => ({ label: OWNER_NAMES[owner], value: owner })),
              ]}
              data-testid='library-owner'
            />
            <Input.Search
              allowClear
              className='flex-1 min-w-200px'
              placeholder={t('settings.library.search')}
              value={filter.query}
              onChange={(query) => update({ query })}
              data-testid='library-search'
            />
          </div>
          {isLoading ? <Spin className='w-full' /> : <LibraryList items={shown} onOpen={setOpen} />}
          {data && (
            <Typography.Text type='secondary' className='text-12px'>
              {t('settings.library.scannedAt', { time: new Date(data.scannedAt).toLocaleString() })}
            </Typography.Text>
          )}
        </Space>
      </WorkbarnScrollArea>
      <LibraryDrawer item={open} onClose={() => setOpen(null)} onSaved={() => void mutate()} />
    </SettingsPageWrapper>
  );
}
