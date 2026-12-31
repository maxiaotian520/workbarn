import React from 'react';
import classNames from 'classnames';
import { Tag } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { IntelVersion } from '@/common/types/intelligence';
import { pressable } from '../components/pressable';
import { useIntelFormat } from '../useIntelFormat';
import styles from '../Intelligence.module.css';

const KIND_COLOR: Record<IntelVersion['kind'], string> = { new: 'blue', update: 'green', correction: 'red' };

type Props = { versions: IntelVersion[]; shown: number; onPick: (version: number) => void };

/** Every version of the event, newest first; picking one opens its text as it was then. */
const VersionTimeline: React.FC<Props> = ({ versions, shown, onPick }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  return (
    <section data-testid='intel-versions'>
      <h3 className={styles.sectionTitle}>{t('intelligence.detail.versions')}</h3>
      <div className={styles.timeline}>
        {versions.map((version) => (
          <div
            key={version.version}
            className={classNames(styles.timelineItem, version.version === shown && styles.rowSelected)}
            {...pressable(() => onPick(version.version))}
            aria-current={version.version === shown}
            data-testid={`intel-version-${version.version}`}
          >
            <div className={styles.tags}>
              <strong>{t('intelligence.detail.version', { version: version.version })}</strong>
              <Tag size='small' color={KIND_COLOR[version.kind]}>
                {t(`intelligence.kind.${version.kind}`)}
              </Tag>
              <span className={styles.muted}>{format.time(version.visibleAt)}</span>
            </div>
            <div className={styles.text}>{version.whatChanged || version.title}</div>
          </div>
        ))}
      </div>
    </section>
  );
};

export default VersionTimeline;
