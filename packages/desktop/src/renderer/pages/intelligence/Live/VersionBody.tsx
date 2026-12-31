import React from 'react';
import classNames from 'classnames';
import { Button, Tag } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { IntelVersion } from '@/common/types/intelligence';
import TextSection from '../components/TextSection';
import styles from '../Intelligence.module.css';

type Props = {
  version: IntelVersion;
  /** Shown number of each source id. */
  numbers: ReadonlyMap<number, number>;
  onCite: (sourceId: number) => void;
};

/** The full text of one version: facts, analysis and projection are three visibly different blocks. */
const VersionBody: React.FC<Props> = ({ version, numbers, onCite }) => {
  const { t } = useTranslation();
  return (
    <>
      {version.whatChanged && version.kind !== 'new' && (
        <section
          className={classNames(styles.block, version.kind === 'correction' ? styles.correction : styles.change)}
          data-testid='intel-changed'
        >
          <h3 className={styles.blockTitle}>{t(`intelligence.detail.changed.${version.kind}`)}</h3>
          <p className={styles.text}>{version.whatChanged}</p>
        </section>
      )}
      {version.summary && <p className={styles.lead}>{version.summary}</p>}
      {version.facts.length > 0 && (
        <section className={classNames(styles.block, styles.facts)} data-testid='intel-facts'>
          <h3 className={styles.blockTitle}>{t('intelligence.detail.facts')}</h3>
          <div className={styles.blockHint}>{t('intelligence.detail.factsHint')}</div>
          <ul className={styles.bullets}>
            {version.facts.map((fact, index) => {
              const known = fact.sources.filter((id) => numbers.has(id));
              return (
                <li key={index}>
                  <span className={styles.text}>{fact.text}</span>
                  {known.map((id) => (
                    <Button
                      key={id}
                      type='text'
                      size='mini'
                      className={styles.cite}
                      aria-label={t('intelligence.detail.goToSource', { n: numbers.get(id) })}
                      onClick={() => onCite(id)}
                      data-testid={`intel-cite-${id}`}
                    >
                      [{numbers.get(id)}]
                    </Button>
                  ))}
                  {known.length === 0 && (
                    <Tag size='small' color='orange' className='ms-4px'>
                      {t('intelligence.detail.noSource')}
                    </Tag>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {version.analysis && (
        <section className={classNames(styles.block, styles.analysis)} data-testid='intel-analysis'>
          <h3 className={styles.blockTitle}>
            {t('intelligence.detail.analysis')}
            {version.confidence && (
              <Tag size='small' className='ms-8px'>
                {t(`intelligence.confidence.${version.confidence}`)}
              </Tag>
            )}
          </h3>
          <div className={styles.blockHint}>{t('intelligence.detail.analysisHint')}</div>
          <p className={styles.text}>{version.analysis}</p>
        </section>
      )}
      {version.projection && (
        <section className={classNames(styles.block, styles.projection)} data-testid='intel-projection'>
          <h3 className={styles.blockTitle}>{t('intelligence.detail.projection')}</h3>
          <div className={styles.blockHint}>{t('intelligence.detail.projectionHint')}</div>
          <p className={styles.text}>{version.projection}</p>
        </section>
      )}
      {!version.analysedAt && <p className={styles.muted}>{t('intelligence.detail.notAnalysed')}</p>}
      <TextSection title={t('intelligence.detail.impact')} text={version.impact} />
      <TextSection title={t('intelligence.detail.counterEvidence')} text={version.counterEvidence} />
      <TextSection title={t('intelligence.detail.relevance')} text={version.relevance} />
      <TextSection title={t('intelligence.detail.watch')} items={version.watch} />
    </>
  );
};

export default VersionBody;
