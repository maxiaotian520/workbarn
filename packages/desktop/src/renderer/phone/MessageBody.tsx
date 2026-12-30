/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import type { PhoneMessage } from '@/common/types/phoneRemote';
import { withoutInteractive } from './phoneFormat';
import styles from './phone.module.css';

const isWeb = (href = ''): boolean => /^https?:\/\//i.test(href);

const components: Components = {
  // Links to files of the computer lead nowhere on a phone: they stay as text.
  a: ({ href, children }) =>
    isWeb(href) ? (
      <a href={href} target='_blank' rel='noopener noreferrer'>
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  // Pictures are not loaded: a reply must not make the phone contact other sites.
  img: ({ alt }) => <span>{alt}</span>,
  table: ({ children }) => (
    <div className={styles.table}>
      <table>{children}</table>
    </div>
  ),
};
const plugins = [remarkGfm, remarkBreaks];

const MessageBody: React.FC<{ message: PhoneMessage }> = React.memo(
  ({ message }) => {
    const { t } = useTranslation();
    if (message.role !== 'assistant') {
      const files = (message.files ?? []).map((name) => `📎 ${name}`);
      return <span className='whitespace-pre-wrap'>{[message.text, ...files].join('\n')}</span>;
    }
    return (
      <div className={styles.markdown}>
        <ReactMarkdown remarkPlugins={plugins} components={components}>
          {withoutInteractive(message.text, t('phone.onComputer'))}
        </ReactMarkdown>
      </div>
    );
  },
  (a, b) => a.message.id === b.message.id && a.message.text === b.message.text
);

export default MessageBody;
