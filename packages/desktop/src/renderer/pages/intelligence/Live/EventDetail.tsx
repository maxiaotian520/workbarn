import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Tag } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { IntelEventDetail } from '@/common/types/intelligence';
import { EmptyState, ErrorState, LoadingState, StaleNotice } from '../components/StateBlock';
import { CategoryTag, DelayTag, ImportanceTag, StatusTag } from '../components/Tags';
import { useIntelFormat } from '../useIntelFormat';
import { useIntelEvent } from '../useIntelligence';
import styles from '../Intelligence.module.css';
import Outlook from './Outlook';
import SourceList from './SourceList';
import VersionBody from './VersionBody';
import VersionTimeline from './VersionTimeline';

const EventView: React.FC<{ event: IntelEventDetail }> = ({ event }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  /** Null follows the newest version; an older one stays open while newer ones come in. */
  const [picked, setPicked] = useState<number | null>(null);
  const topRef = useRef<HTMLDivElement>(null);

  // Another version is read from its beginning, after the notice about an old version has taken its place there.
  const shownPick = useRef(picked);
  useEffect(() => {
    if (shownPick.current === picked) return;
    shownPick.current = picked;
    topRef.current?.scrollIntoView({ block: 'start' });
  }, [picked]);

  const versions = useMemo(() => event.versions.toSorted((a, b) => b.version - a.version), [event.versions]);
  const latest = versions[0];
  const shown = versions.find((version) => version.version === picked) ?? latest;

  const ordered = useMemo(
    () => event.sources.toSorted((a, b) => Number(b.official) - Number(a.official) || a.id - b.id),
    [event.sources]
  );

  if (!shown) return <EmptyState title={t('intelligence.detail.gone')} />;

  const cited = new Set(shown.facts.flatMap((fact) => fact.sources));
  const sources = ordered.filter((source) => source.version <= shown.version || cited.has(source.id));

  const pickVersion = (version: number) => setPicked(version === latest.version ? null : version);

  return (
    <article className={styles.detail} ref={topRef} data-testid='intel-detail' data-version={shown.version}>
      {shown !== latest && (
        <Alert
          type='warning'
          content={t('intelligence.detail.oldVersion', {
            version: shown.version,
            latest: latest.version,
            time: format.time(shown.visibleAt),
          })}
          action={
            <Button size='mini' onClick={() => pickVersion(latest.version)} data-testid='intel-latest'>
              {t('intelligence.detail.toLatest')}
            </Button>
          }
          data-testid='intel-old-version'
        />
      )}
      <h2 className={styles.detailTitle}>{shown.title}</h2>
      <div className={styles.tags}>
        <CategoryTag category={event.category} />
        <ImportanceTag importance={shown.importance} />
        <StatusTag status={shown.status} />
        <DelayTag minutes={shown.delayedMinutes} />
        {[...event.symbols, ...event.industries].map((name) => (
          <Tag key={name} size='small' bordered>
            {name}
          </Tag>
        ))}
      </div>
      <div className={styles.rowMeta}>
        <span>{t('intelligence.detail.firstSeen', { time: format.time(event.firstVisibleAt) })}</span>
        <span>{t('intelligence.detail.thisVersion', { time: format.time(shown.visibleAt) })}</span>
        {event.mailedAt && <span>{t('intelligence.detail.mailedAt', { time: format.time(event.mailedAt) })}</span>}
      </div>
      <VersionBody version={shown} />
      <Outlook version={shown} />
      {sources.length > 0 && <SourceList sources={sources} />}
      {versions.length > 1 && <VersionTimeline versions={versions} shown={shown.version} onPick={pickVersion} />}
    </article>
  );
};

const EventDetail: React.FC<{ id: string }> = ({ id }) => {
  const { t } = useTranslation();
  const { data, error, mutate } = useIntelEvent(id);
  const retry = (): void => void mutate();

  if (data) {
    return (
      <>
        {error && <StaleNotice onRetry={retry} />}
        <EventView event={data} />
      </>
    );
  }
  if (error) return <ErrorState error={error} onRetry={retry} />;
  if (data === null) return <EmptyState title={t('intelligence.detail.gone')} />;
  return <LoadingState />;
};

export default EventDetail;
