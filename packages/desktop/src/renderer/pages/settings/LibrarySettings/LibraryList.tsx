import React from 'react';
import { Button, Collapse, Empty, Tag, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { LibraryItem } from '@/common/platformTypes';
import { GROUP_KEYS, groupByOrigin, ORIGIN_HINT, ORIGIN_LABEL, OWNER_NAMES } from './libraryModel';
import styles from './LibrarySettings.module.css';

/** One entry: name, tool, where it applies, and its description. */
function Row({ item, onOpen }: { item: LibraryItem; onOpen: (item: LibraryItem) => void }): React.ReactElement {
  const { t } = useTranslation();
  return (
    <Button long type='text' className={styles.row} onClick={() => onOpen(item)} data-testid='library-item'>
      <span className='flex flex-col items-start gap-2px min-w-0 w-full'>
        <span className='flex items-center gap-6px min-w-0 w-full'>
          <Typography.Text bold className='truncate'>
            {item.name}
          </Typography.Text>
          <Tag size='small'>{OWNER_NAMES[item.owner]}</Tag>
          <Tag size='small' color={item.project ? 'arcoblue' : 'gray'}>
            {item.project ?? t('settings.library.global')}
          </Tag>
          {item.group && <Tag size='small'>{GROUP_KEYS[item.group] ? t(GROUP_KEYS[item.group]) : item.group}</Tag>}
          {item.disabled && (
            <Tag size='small' color='orange'>
              {t('settings.library.pluginOff')}
            </Tag>
          )}
          {!item.editable && <Tag size='small'>{t('settings.library.readOnly')}</Tag>}
        </span>
        {item.description && (
          <Typography.Text type='secondary' className='text-12px truncate w-full text-left'>
            {item.description}
          </Typography.Text>
        )}
        <Typography.Text type='secondary' className='text-11px truncate w-full text-left'>
          {item.path}
        </Typography.Text>
      </span>
    </Button>
  );
}

/** Entries of the current tab, in one collapsible section per origin. */
export default function LibraryList({
  items,
  onOpen,
}: {
  items: LibraryItem[];
  onOpen: (item: LibraryItem) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const sections = groupByOrigin(items);
  if (!sections.length) return <Empty description={t('settings.library.empty')} />;
  return (
    <Collapse
      bordered={false}
      defaultActiveKey={sections.map((section) => section.origin)}
      key={sections.map((section) => section.origin).join(',')}
    >
      {sections.map((section) => (
        <Collapse.Item
          key={section.origin}
          name={section.origin}
          header={
            <span className='flex items-center gap-8px' data-testid='library-section'>
              <Typography.Text bold>{t(ORIGIN_LABEL[section.origin])}</Typography.Text>
              <Typography.Text type='secondary' className='text-12px'>
                {section.items.length} · {t(ORIGIN_HINT[section.origin])}
              </Typography.Text>
            </span>
          }
        >
          <div className='flex flex-col gap-2px'>
            {section.items.map((item) => (
              <Row key={item.id} item={item} onOpen={onOpen} />
            ))}
          </div>
        </Collapse.Item>
      ))}
    </Collapse>
  );
}
