import React, { useState } from 'react';
import { Down, Right } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { IntelVersion } from '@/common/types/intelligence';
import { pressable } from '../components/pressable';
import TextSection from '../components/TextSection';
import styles from '../Intelligence.module.css';

/** How the user left it: folded until opened once, then the same for every item. */
const OPEN_KEY = 'workbarn.intelligence.outlookOpen';
/** How long an item without one may still be waiting for it. */
const WAIT_MS = 2 * 24 * 60 * 60_000;

/** The deeper analysis of one version: industries, stock market, what comes later. Folded up by default. */
const Outlook: React.FC<{ version: IntelVersion }> = ({ version }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(() => localStorage.getItem(OPEN_KEY) === '1');
  const { outlook } = version;
  if (!outlook) {
    if (Date.now() - Date.parse(version.visibleAt) > WAIT_MS) return null;
    return <p className={styles.muted}>{t('intelligence.detail.outlook.waiting')}</p>;
  }
  const toggle = (): void => {
    localStorage.setItem(OPEN_KEY, open ? '0' : '1');
    setOpen(!open);
  };
  const Arrow = open ? Down : Right;
  return (
    <section>
      <div className={styles.folder} {...pressable(toggle)} aria-expanded={open} data-testid='intel-outlook-toggle'>
        <Arrow size='14' className='flex' />
        <span className={styles.folderName}>{t('intelligence.detail.outlook.title')}</span>
      </div>
      {open && (
        <div className={styles.outlook} data-testid='intel-outlook'>
          <div className={styles.muted}>{t('intelligence.detail.outlook.hint')}</div>
          <TextSection title={t('intelligence.detail.outlook.industry')} text={outlook.industry} />
          <TextSection title={t('intelligence.detail.outlook.market')} text={outlook.market} />
          <TextSection title={t('intelligence.detail.outlook.future')} text={outlook.future} />
        </div>
      )}
    </section>
  );
};

export default Outlook;
