import React, { useMemo, useState } from 'react';
import { Alert, Button, Card, Empty, Link, Radio, Space, Tag, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { Discovery, OfficialRelease, PlatformAction, PlatformState } from '@/common/platformTypes';

type Props = {
  state: PlatformState;
  busy: boolean;
  act: (action: PlatformAction, payload?: Record<string, unknown>) => Promise<void>;
};
type View = Discovery['status'];

const RELEVANCE_ORDER = { high: 0, medium: 1, low: 2 } as const;
const RELEVANCE_COLORS = { high: 'red', medium: 'orange', low: 'gray' } as const;
const OFFICIAL_NAMES: Record<string, string> = { 'anthropics/claude-code': 'Claude Code', 'openai/codex': 'Codex CLI' };
const RECENT_RELEASE_DAYS = 14;

/** Weekly related-project scan and official CLI release digest; following needs the user's click. */
export default function DiscoveryCard({ state, busy, act }: Props): React.ReactElement {
  const { t } = useTranslation();
  const [view, setView] = useState<View>('new');
  const discoveries = state.discoveries || [];
  const counts = useMemo(
    () => ({
      new: discoveries.filter((item) => item.status === 'new').length,
      followed: discoveries.filter((item) => item.status === 'followed').length,
      ignored: discoveries.filter((item) => item.status === 'ignored').length,
    }),
    [discoveries]
  );
  const rows = useMemo(
    () =>
      discoveries
        .filter((item) => item.status === view)
        .sort(
          (a, b) => RELEVANCE_ORDER[a.relevance || 'low'] - RELEVANCE_ORDER[b.relevance || 'low'] || b.stars - a.stars
        ),
    [discoveries, view]
  );
  const releases = useMemo(() => {
    const since = Date.now() - RECENT_RELEASE_DAYS * 24 * 60 * 60 * 1000;
    return (state.officialReleases || [])
      .filter((item) => Date.parse(item.publishedAt) >= since)
      .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
  }, [state.officialReleases]);
  const decide = (item: Discovery, status: View): Promise<void> =>
    act('discoveryDecide', { repository: item.repository, status });

  return (
    <Card title={t('update.workbarn.discovery.title')} data-testid='discovery-card'>
      <Typography.Paragraph type='secondary'>{t('update.workbarn.discovery.description')}</Typography.Paragraph>
      <Space wrap className='mb-12px'>
        <Button size='small' disabled={busy} onClick={() => void act('check')}>
          {t('update.workbarn.discovery.scanNow')}
        </Button>
        <Typography.Text type='secondary'>
          {t('update.workbarn.discovery.lastScan')}:{' '}
          {state.discovery?.lastCheck
            ? new Date(state.discovery.lastCheck).toLocaleString()
            : t('update.workbarn.never')}
        </Typography.Text>
      </Space>
      {state.discovery?.error && <Alert className='mb-12px' type='warning' content={state.discovery.error} />}

      <Typography.Text bold>{t('update.workbarn.discovery.official')}</Typography.Text>
      <div className='mt-8px mb-16px flex flex-col gap-8px' data-testid='official-releases'>
        {!releases.length && (
          <Typography.Text type='secondary'>{t('update.workbarn.discovery.noReleases')}</Typography.Text>
        )}
        {releases.map((release: OfficialRelease) => (
          <div key={release.repository + release.tag} className='flex flex-col gap-2px min-w-0'>
            <Space wrap size={6}>
              <Tag color='arcoblue'>{OFFICIAL_NAMES[release.repository] || release.repository}</Tag>
              <Link href={release.url} target='_blank' rel='noreferrer'>
                {release.tag}
              </Link>
              <Typography.Text type='secondary'>{new Date(release.publishedAt).toLocaleDateString()}</Typography.Text>
            </Space>
            <Typography.Text type='secondary' className='text-12px break-words'>
              {release.summary || release.notes.replace(/\s+/g, ' ').slice(0, 220)}
            </Typography.Text>
          </div>
        ))}
      </div>

      <Radio.Group type='button' size='small' value={view} onChange={(value: View) => setView(value)}>
        <Radio value='new'>
          {t('update.workbarn.discovery.viewNew')} ({counts.new})
        </Radio>
        <Radio value='followed'>
          {t('update.workbarn.discovery.viewFollowed')} ({counts.followed})
        </Radio>
        <Radio value='ignored'>
          {t('update.workbarn.discovery.viewIgnored')} ({counts.ignored})
        </Radio>
      </Radio.Group>
      <div className='mt-12px flex flex-col' data-testid='discovery-list'>
        {!rows.length && <Empty description={t('update.workbarn.discovery.empty')} />}
        {rows.map((item) => {
          const delta = item.previousStars === null ? null : item.stars - item.previousStars;
          return (
            <div
              key={item.repository}
              data-testid={'discovery-' + item.repository}
              className='flex flex-col gap-4px py-10px border-b border-b-solid border-border-2 min-w-0'
            >
              <Space wrap size={6}>
                <Link href={item.url} target='_blank' rel='noreferrer'>
                  {item.repository}
                </Link>
                {item.categories.map((category) => (
                  <Tag key={category} size='small'>
                    {t(`update.workbarn.discovery.category.${category === 'multi-agent' ? 'multiAgent' : category}`)}
                  </Tag>
                ))}
                {item.relevance && (
                  <Tag size='small' color={RELEVANCE_COLORS[item.relevance]}>
                    {t(`update.workbarn.discovery.relevance.${item.relevance}`)}
                  </Tag>
                )}
                <Typography.Text type='secondary' className='text-12px'>
                  ★ {item.stars}
                  {delta ? ` (${delta > 0 ? '+' : ''}${delta})` : ''} · {item.license || '-'} ·{' '}
                  {new Date(item.pushedAt).toLocaleDateString()}
                </Typography.Text>
              </Space>
              <Typography.Text className='text-13px break-words'>{item.summary || item.description}</Typography.Text>
              {item.reason && (
                <Typography.Text type='secondary' className='text-12px break-words'>
                  {t('update.workbarn.discovery.reason')}: {item.reason}
                </Typography.Text>
              )}
              <Space size={8}>
                {item.status !== 'followed' && (
                  <Button size='mini' type='primary' disabled={busy} onClick={() => void decide(item, 'followed')}>
                    {t('update.workbarn.discovery.follow')}
                  </Button>
                )}
                {item.status === 'new' && (
                  <Button size='mini' disabled={busy} onClick={() => void decide(item, 'ignored')}>
                    {t('update.workbarn.discovery.ignore')}
                  </Button>
                )}
                {item.status === 'followed' && (
                  <Button size='mini' disabled={busy} onClick={() => void decide(item, 'new')}>
                    {t('update.workbarn.discovery.unfollow')}
                  </Button>
                )}
                {item.status === 'ignored' && (
                  <Button size='mini' disabled={busy} onClick={() => void decide(item, 'new')}>
                    {t('update.workbarn.discovery.restore')}
                  </Button>
                )}
              </Space>
            </div>
          );
        })}
      </div>
      <Typography.Paragraph type='secondary' className='mt-12px text-12px'>
        {t('update.workbarn.discovery.followHint')}
      </Typography.Paragraph>
    </Card>
  );
}
