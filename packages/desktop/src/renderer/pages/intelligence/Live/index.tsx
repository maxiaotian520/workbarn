import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Spin } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { useIsActiveTab } from '@renderer/components/layout/Navigation/AppTabsContext';
import { EmptyState, ErrorState, LoadingState, StaleNotice } from '../components/StateBlock';
import SplitView from '../components/SplitView';
import { useIntelFormat } from '../useIntelFormat';
import { filterKeyOf, NO_FILTER, useIntelFeed, useMarkIntelSeen, type FeedFilter } from '../useIntelligence';
import styles from '../Intelligence.module.css';
import EventDetail from './EventDetail';
import EventRow from './EventRow';
import FeedFilters from './FeedFilters';
import Folders from './Folders';

type Props = {
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  /** Nothing has ever been collected as an event (from the status answer). */
  noEvents: boolean;
};

const LivePanel: React.FC<Props> = ({ selectedId, onSelect, noEvents }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  const activeTab = useIsActiveTab();
  const markSeen = useMarkIntelSeen();
  const [filter, setFilter] = useState<FeedFilter>(NO_FILTER);
  const [pages, setPages] = useState(1);
  const listRef = useRef<HTMLDivElement>(null);
  const { data, error, isLoading, mutate } = useIntelFeed(filter, pages);

  const filtered = filterKeyOf(filter) !== filterKeyOf(NO_FILTER);
  // While a new filter loads, the previous rows stay (dimmed); they never stand in for the new answer.
  const outdated = data !== undefined && data.filterKey !== filterKeyOf(filter);
  const loadingMore = isLoading && !outdated && data !== undefined;
  const retry = (): void => void mutate();

  const updateFilter = useCallback((patch: Partial<FeedFilter>) => {
    setFilter((current) => ({ ...current, ...patch }));
    setPages(1);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, []);

  // Coming back to this tab shows the newest state at once instead of after the next minute.
  const wasActive = useRef(activeTab);
  useEffect(() => {
    if (activeTab && !wasActive.current) void mutate();
    wasActive.current = activeTab;
  }, [activeTab, mutate]);

  const fetchedAt = data?.fetchedAt;
  useEffect(() => {
    if (fetchedAt && activeTab && document.visibilityState !== 'hidden') markSeen(fetchedAt);
  }, [fetchedAt, activeTab, markSeen]);

  const renderRows = (): React.ReactNode => {
    if (error && (!data || outdated)) return <ErrorState error={error} onRetry={retry} />;
    if (!data) return <LoadingState />;
    if (data.events.length === 0 && !outdated) {
      if (noEvents || !filtered) {
        return (
          <EmptyState
            title={t('intelligence.live.firstRunTitle')}
            hint={t('intelligence.live.firstRunHint')}
            data-testid='intel-first-run'
          />
        );
      }
      return (
        <EmptyState
          title={t('intelligence.live.noMatch')}
          action={
            <Button onClick={() => updateFilter(NO_FILTER)} data-testid='intel-clear-filters'>
              {t('intelligence.filter.clear')}
            </Button>
          }
          data-testid='intel-no-match'
        />
      );
    }
    return (
      <Spin loading={outdated} block>
        {error && <StaleNotice onRetry={retry} />}
        <div className={styles.muted}>
          {data.board
            ? t('intelligence.live.newest', { n: format.number(data.total) })
            : t('intelligence.live.total', { n: format.number(data.total) })}
        </div>
        <div className={styles.rows}>
          {data.events.map((event) => (
            <EventRow key={event.id} event={event} selected={event.id === selectedId} onSelect={onSelect} />
          ))}
        </div>
        {data.board && <Folders board={data.board} selectedId={selectedId} onSelect={onSelect} />}
        {data.events.length < data.total && (
          <Button
            long
            className='mt-8px'
            loading={loadingMore}
            onClick={() => setPages((current) => current + 1)}
            data-testid='intel-load-more'
          >
            {t('intelligence.loadMore')}
          </Button>
        )}
      </Spin>
    );
  };

  return (
    <div className={styles.column}>
      <FeedFilters filter={filter} onChange={updateFilter} />
      <SplitView
        listRef={listRef}
        open={selectedId !== null}
        onBack={() => onSelect(null)}
        list={renderRows()}
        detail={
          selectedId ? (
            <EventDetail key={selectedId} id={selectedId} />
          ) : (
            <EmptyState title={t('intelligence.live.pick')} />
          )
        }
      />
    </div>
  );
};

export default LivePanel;
