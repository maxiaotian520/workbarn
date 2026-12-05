import React, { useMemo } from 'react';
import { Badge, Button, Collapse, Dropdown, Menu, Typography } from '@arco-design/web-react';
import { CheckCorrect, Delete, Download, FolderClose, More, Plus } from '@icon-park/react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import type { TChatConversation } from '@/common/config/storage';
import type { ImprovementCategory } from '@/common/platformTypes';
import { agentLabel } from '@renderer/pages/inbox/AssistantStart';
import AddCategoryButton from './AddCategoryButton';
import { categoryLabel, groupConversations } from './workbenchModel';
import styles from './Workbench.module.css';

const when = (row: TChatConversation): string =>
  new Date(row.modified_at || row.created_at).toLocaleString([], {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

const agentOf = (row: TChatConversation): string => {
  const backend = (row.extra as { backend?: string; workbarn_engine?: string } | undefined) ?? {};
  return row.assistant?.name || agentLabel(row.assistant?.backend || backend.workbarn_engine || backend.backend || '');
};

/** Left column: weekly maintenance, then each category with its conversations (newest first). */
export default function Directory({
  categories,
  conversations,
  selectedId,
  maintenanceOpen,
  openFindings,
  onOpen,
  onArchive,
  onDelete,
  onNew,
  onMaintenance,
  onAddCategory,
  importable,
  importing,
  onImport,
}: {
  categories: ImprovementCategory[];
  conversations: TChatConversation[];
  selectedId: string | null;
  maintenanceOpen: boolean;
  openFindings: number;
  onOpen: (conversationId: string) => void;
  onArchive: (conversation: TChatConversation) => void;
  onDelete: (conversation: TChatConversation) => void;
  onNew: () => void;
  onMaintenance: () => void;
  onAddCategory: (name: string) => Promise<ImprovementCategory>;
  /** Platform conversations still in the normal sidebar. */
  importable: number;
  importing: boolean;
  onImport: () => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const groups = useMemo(() => groupConversations(conversations, categories), [conversations, categories]);
  return (
    <div className={styles.directory} data-testid='workbench-directory'>
      <div className={styles.directoryHeader}>
        <Typography.Text bold>{t('update.workbench.directory')}</Typography.Text>
        <span className='flex-1' />
        <Button size='small' icon={<Plus theme='outline' size='12' />} onClick={onNew} data-testid='workbench-new'>
          {t('update.workbench.newChat')}
        </Button>
        <AddCategoryButton categories={categories} onAdd={onAddCategory} />
      </div>
      <Button
        long
        type={maintenanceOpen ? 'secondary' : 'text'}
        className={styles.entry}
        icon={<CheckCorrect theme='outline' size='14' />}
        onClick={onMaintenance}
        data-testid='workbench-maintenance'
      >
        <span className='flex-1 text-left'>{t('update.workbench.maintenance')}</span>
        {openFindings > 0 && <Badge count={openFindings} maxCount={99} />}
      </Button>
      {importable > 0 && (
        <Button
          long
          type='text'
          loading={importing}
          className={styles.entry}
          icon={<Download theme='outline' size='14' />}
          onClick={onImport}
          data-testid='workbench-import'
        >
          <span className='flex-1 text-left truncate'>
            {t('update.workbench.importPlatform', { count: importable })}
          </span>
        </Button>
      )}
      <Collapse
        bordered={false}
        defaultActiveKey={categories.map((row) => row.id)}
        key={categories.map((row) => row.id).join(',')}
        className={styles.categories}
      >
        {categories.map((category) => {
          const rows = groups[category.id] ?? [];
          return (
            <Collapse.Item
              key={category.id}
              name={category.id}
              header={
                <span className='flex items-center gap-6px min-w-0' data-testid='workbench-category'>
                  <span className='truncate'>{categoryLabel(category, t)}</span>
                  <span className='text-12px text-t-secondary'>{rows.length}</span>
                </span>
              }
            >
              {rows.length === 0 ? (
                <Typography.Text type='secondary' className='text-12px'>
                  {t('update.workbench.categoryEmptyList')}
                </Typography.Text>
              ) : (
                rows.map((row) => (
                  <div key={row.id} className={styles.conversationRow}>
                    <Button
                      long
                      type={row.id === selectedId ? 'secondary' : 'text'}
                      className={classNames(styles.entry, styles.conversation)}
                      onClick={() => onOpen(row.id)}
                      data-testid='workbench-conversation'
                    >
                      <span className='flex flex-col items-start min-w-0 w-full'>
                        <span className={classNames('truncate w-full text-left', row.id === selectedId && 'font-bold')}>
                          {row.name}
                        </span>
                        <span className='truncate w-full text-left text-12px text-t-secondary'>
                          {agentOf(row)} · {when(row)}
                        </span>
                      </span>
                    </Button>
                    <Dropdown
                      trigger='click'
                      position='br'
                      getPopupContainer={() => document.body}
                      droplist={
                        <Menu
                          onClickMenuItem={(key) => {
                            if (key === 'archive') onArchive(row);
                            if (key === 'delete') onDelete(row);
                          }}
                        >
                          <Menu.Item key='archive' data-testid='workbench-conversation-archive'>
                            <span className='flex items-center gap-8px'>
                              <FolderClose theme='outline' size='14' />
                              {t('conversation.history.archive')}
                            </span>
                          </Menu.Item>
                          <Menu.Item key='delete' data-testid='workbench-conversation-delete'>
                            <span className='flex items-center gap-8px text-danger-6'>
                              <Delete theme='outline' size='14' />
                              {t('conversation.history.deleteTitle')}
                            </span>
                          </Menu.Item>
                        </Menu>
                      }
                    >
                      <Button
                        type='text'
                        size='mini'
                        className={styles.rowMenu}
                        icon={<More theme='outline' size='14' />}
                        aria-label={t('conversation.commandQueue.moreActions')}
                        data-testid='workbench-conversation-menu'
                      />
                    </Dropdown>
                  </div>
                ))
              )}
            </Collapse.Item>
          );
        })}
      </Collapse>
    </div>
  );
}
