import React from 'react';
import classNames from 'classnames';
import { Button } from '@arco-design/web-react';
import { Left } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import styles from '../Intelligence.module.css';

type Props = {
  list: React.ReactNode;
  detail: React.ReactNode;
  /** The user picked something: in a narrow window the detail then covers the list. */
  open: boolean;
  onBack: () => void;
  listRef?: React.Ref<HTMLDivElement>;
};

/** List on the left, detail on the right. The list stays mounted, so it keeps its scroll position. */
const SplitView: React.FC<Props> = ({ list, detail, open, onBack, listRef }) => {
  const { t } = useTranslation();
  return (
    <div className={styles.split}>
      <div className={classNames(styles.splitRow, open && styles.splitOpen)}>
        <div className={styles.listPane} ref={listRef} data-testid='intel-list-pane'>
          {list}
        </div>
        <div className={styles.detailPane} data-testid='intel-detail-pane'>
          <Button className={styles.back} size='small' icon={<Left />} onClick={onBack} data-testid='intel-back'>
            {t('intelligence.back')}
          </Button>
          {detail}
        </div>
      </div>
    </div>
  );
};

export default SplitView;
