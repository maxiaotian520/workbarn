import React from 'react';
import { Spin } from '@arco-design/web-react';
import { CheckOne } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import styles from './PlanChecklist.module.css';
import type { PlanItem } from './planEntries';

type Props = {
  items: PlanItem[];
  /** The turn is still running: the in-progress step spins; otherwise it is shown as not done. */
  live: boolean;
};

/**
 * The turn's to-do list, shown where the plan was first published and updated in
 * place: done steps get a check, the current step spins, the rest stay empty.
 */
const PlanChecklist: React.FC<Props> = ({ items, live }) => {
  const { t } = useTranslation();
  const completed = items.filter((item) => item.status === 'completed').length;
  return (
    <div className={styles.checklist} data-testid='plan-checklist'>
      <div className={styles.header}>
        <span>{t('conversation.planBar.title')}</span>
        <span>{t('conversation.planBar.progress', { completed, total: items.length })}</span>
      </div>
      <ol className={styles.items}>
        {items.map((item, index) => {
          const active = live && item.status === 'in_progress';
          return (
            <li
              key={`${index}-${item.content}`}
              className={styles.item}
              data-status={active ? 'in_progress' : item.status === 'completed' ? 'completed' : 'pending'}
            >
              <span className={styles.marker} aria-hidden='true'>
                {item.status === 'completed' ? (
                  <CheckOne size={16} theme='filled' className='flex text-success' />
                ) : active ? (
                  <Spin size={14} />
                ) : (
                  <span className={styles.empty} />
                )}
              </span>
              <span className={item.status === 'completed' ? styles.done : active ? styles.current : styles.waiting}>
                {item.content}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
};

export default React.memo(PlanChecklist);
