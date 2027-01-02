import React from 'react';
import { Tag } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { IntelSource } from '@/common/types/intelligence';
import ExternalLink from '../components/ExternalLink';
import { useIntelFormat } from '../useIntelFormat';
import styles from '../Intelligence.module.css';

/** The originals to open. Titles are outside text: shown as they are, never as markup. */
const SourceList: React.FC<{ sources: IntelSource[] }> = ({ sources }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  return (
    <section data-testid='intel-sources'>
      <h3 className={styles.sectionTitle}>{t('intelligence.detail.sources')}</h3>
      <div className={styles.rows}>
        {sources.map((source) => (
          <div key={source.id} data-testid={`intel-source-${source.id}`}>
            <ExternalLink url={source.url} data-testid={`intel-source-link-${source.id}`}>
              <bdi>{source.title || source.url}</bdi>
            </ExternalLink>
            <div className={styles.rowMeta}>
              <span>{source.publisher}</span>
              {source.official && (
                <Tag size='small' color='green'>
                  {t('intelligence.official')}
                </Tag>
              )}
              <span>
                {source.publishedAt ? format.time(source.publishedAt) : t('intelligence.detail.noPublishTime')}
              </span>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
};

export default SourceList;
