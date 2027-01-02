import React from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { BRIEF, briefOf, type IntelVersion } from '@/common/types/intelligence';
import Prose from '../components/Prose';
import TextSection from '../components/TextSection';
import styles from '../Intelligence.module.css';

/** One version as a brief: what happened, the view on it, its impact. Everything else is in the originals below. */
const VersionBody: React.FC<{ version: IntelVersion }> = ({ version }) => {
  const { t } = useTranslation();
  const changed = version.kind !== 'new' && version.whatChanged !== version.summary && version.whatChanged;
  return (
    <>
      {changed && (
        <section
          className={classNames(styles.block, version.kind === 'correction' && styles.correction)}
          data-testid='intel-changed'
        >
          <h3 className={styles.blockTitle}>{t(`intelligence.detail.changed.${version.kind}`)}</h3>
          <Prose text={changed} />
        </section>
      )}
      {version.summary && <p className={styles.lead}>{version.summary}</p>}
      {/* Versions from before the short form are longer; they are shown as briefs too. */}
      <TextSection
        title={t('intelligence.detail.analysis')}
        text={briefOf(version.analysis, BRIEF.take)}
        data-testid='intel-analysis'
      />
      <TextSection
        title={t('intelligence.detail.impact')}
        text={briefOf(version.impact, BRIEF.impact)}
        data-testid='intel-impact'
      />
      <TextSection title={t('intelligence.detail.relevance')} text={version.relevance} />
      {!version.analysis && !version.analysedAt && (
        <p className={styles.muted}>{t('intelligence.detail.notAnalysed')}</p>
      )}
    </>
  );
};

export default VersionBody;
