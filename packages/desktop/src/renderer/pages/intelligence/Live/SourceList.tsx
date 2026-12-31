import React from 'react';
import classNames from 'classnames';
import { Tag } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { IntelSource } from '@/common/types/intelligence';
import ExternalLink from '../components/ExternalLink';
import { useIntelFormat } from '../useIntelFormat';
import styles from '../Intelligence.module.css';

type Props = { sources: IntelSource[]; numbers: ReadonlyMap<number, number>; highlighted: number | null };

/** Where the facts come from. Titles and quotes are outside text: shown as it is, never as markup. */
const SourceList: React.FC<Props> = ({ sources, numbers, highlighted }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  return (
    <section data-testid='intel-sources'>
      <h3 className={styles.sectionTitle}>{t('intelligence.detail.sources')}</h3>
      <div className={styles.rows}>
        {sources.map((source) => (
          <div
            key={source.id}
            className={classNames(styles.source, highlighted === source.id && styles.sourceHighlighted)}
            aria-current={highlighted === source.id}
            data-source-id={source.id}
            data-testid={`intel-source-${source.id}`}
          >
            <div className={styles.tags}>
              <strong>
                [{numbers.get(source.id)}] {source.publisher}
              </strong>
              <Tag size='small' color={source.official ? 'green' : undefined}>
                {t(source.official ? 'intelligence.official' : 'intelligence.notOfficial')}
              </Tag>
            </div>
            <ExternalLink url={source.url} data-testid={`intel-source-link-${source.id}`}>
              <bdi>{source.title || source.url}</bdi>
            </ExternalLink>
            {source.quote && (
              <blockquote className={styles.quote} dir='auto' lang={source.lang || undefined}>
                {source.quote}
              </blockquote>
            )}
            <div className={styles.rowMeta}>
              <span>
                {source.publishedAt
                  ? t('intelligence.detail.published', { time: format.time(source.publishedAt) })
                  : t('intelligence.detail.noPublishTime')}
              </span>
              <span>{t('intelligence.detail.firstSeen', { time: format.time(source.firstSeenAt) })}</span>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
};

export default SourceList;
