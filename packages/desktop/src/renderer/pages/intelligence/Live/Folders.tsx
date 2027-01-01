import React, { useState } from 'react';
import { Button, Tag } from '@arco-design/web-react';
import { Down, FolderClose, FolderOpen, Right } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { IntelBoard, IntelCategory, IntelFolder } from '@/common/types/intelligence';
import { pressable } from '../components/pressable';
import { ErrorState, LoadingState, StaleNotice } from '../components/StateBlock';
import { useIntelFormat } from '../useIntelFormat';
import { useIntelFolder } from '../useIntelligence';
import styles from '../Intelligence.module.css';
import EventRow from './EventRow';

type Selection = { selectedId: string | null; onSelect: (id: string) => void };

const FolderContent: React.FC<Selection & { category: IntelCategory }> = ({ category, selectedId, onSelect }) => {
  const { t } = useTranslation();
  const [pages, setPages] = useState(1);
  const { data, error, isLoading, mutate } = useIntelFolder(category, pages);
  const retry = (): void => void mutate();
  if (!data) return error ? <ErrorState error={error} onRetry={retry} /> : <LoadingState />;
  return (
    <div className={styles.folderContent}>
      {error && <StaleNotice onRetry={retry} />}
      <div className={styles.rows}>
        {data.events.map((event) => (
          <EventRow key={event.id} event={event} selected={event.id === selectedId} onSelect={onSelect} />
        ))}
      </div>
      {data.events.length < data.total && (
        <Button
          long
          className='mt-8px'
          loading={isLoading}
          onClick={() => setPages((current) => current + 1)}
          data-testid={`intel-folder-more-${category}`}
        >
          {t('intelligence.loadMore')}
        </Button>
      )}
    </div>
  );
};

const Folder: React.FC<Selection & { folder: IntelFolder }> = ({ folder, ...selection }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  const [open, setOpen] = useState(false);
  const Icon = open ? FolderOpen : FolderClose;
  const Arrow = open ? Down : Right;
  return (
    <div>
      <div
        className={styles.folder}
        {...pressable(() => setOpen((current) => !current))}
        aria-expanded={open}
        data-testid={`intel-folder-${folder.category}`}
      >
        <Arrow size='14' className='flex' />
        <Icon size='16' className='flex' />
        <span className={styles.folderName}>{t(`intelligence.category.${folder.category}`)}</span>
        <span className={styles.muted}>{format.number(folder.total)}</span>
        {folder.important > 0 && (
          <Tag size='small' color='orangered'>
            {t('intelligence.live.folderImportant', { n: format.number(folder.important) })}
          </Tag>
        )}
        <span className={styles.folderTime} title={format.time(folder.newestAt)}>
          {t('intelligence.live.updated', { time: format.relative(folder.newestAt) })}
        </span>
      </div>
      {open && <FolderContent category={folder.category} {...selection} />}
    </div>
  );
};

/** Older events by category, folded up until the user opens one. */
const Folders: React.FC<Selection & { board: Omit<IntelBoard, 'events'> }> = ({ board, ...selection }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  if (board.folders.length === 0) return null;
  return (
    <section className={styles.folders} data-testid='intel-folders'>
      <h3 className={styles.foldersTitle}>{t('intelligence.live.folders')}</h3>
      {board.folders.map((folder) => (
        <Folder key={folder.category} folder={folder} {...selection} />
      ))}
      <div className={styles.muted} data-testid='intel-keep'>
        {t('intelligence.live.keep', {
          days: format.number(board.keepDays),
          important: format.number(board.keepImportantDays),
        })}
      </div>
    </section>
  );
};

export default Folders;
