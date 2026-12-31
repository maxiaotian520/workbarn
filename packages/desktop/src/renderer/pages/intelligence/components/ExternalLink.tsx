import React from 'react';
import { Button, Message } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { openExternalUrl } from '@renderer/utils/platform';
import styles from '../Intelligence.module.css';
import { safeHttpUrl } from './safeUrl';

type Props = { url: string; children: React.ReactNode; 'data-testid'?: string };

/** Text that opens a web address in the system browser. An address that is not http(s) stays plain text. */
const ExternalLink: React.FC<Props> = ({ url, children, 'data-testid': testId }) => {
  const { t } = useTranslation();
  const safe = safeHttpUrl(url);
  if (!safe) {
    return (
      <span className={styles.wrapText} data-testid={testId}>
        {children}
        {url && <span className={styles.muted}> ({t('intelligence.link.blocked')})</span>}
      </span>
    );
  }
  return (
    <Button
      type='text'
      size='mini'
      className={styles.link}
      title={safe}
      onClick={() => void openExternalUrl(safe).catch(() => Message.error(t('intelligence.link.failed')))}
      data-testid={testId}
    >
      {children}
    </Button>
  );
};

export default ExternalLink;
