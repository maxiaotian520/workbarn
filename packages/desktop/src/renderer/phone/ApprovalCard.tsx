/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { Button } from '@arco-design/web-react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import type { PhoneApproval } from '@/common/types/phoneRemote';
import QuestionForm from './QuestionForm';
import styles from './phone.module.css';

type Props = {
  approval: PhoneApproval;
  busy: boolean;
  onOption: (value: string) => void;
  onAnswer: (answers: string[][] | null) => void;
};

/** A request that holds the agent up: the same choices as on the computer. */
const ApprovalCard: React.FC<Props> = ({ approval, busy, onOption, onAnswer }) => {
  const { t } = useTranslation();
  if (approval.questions)
    return (
      <div className={styles.card} data-testid='phone-approval'>
        <QuestionForm questions={approval.questions} busy={busy} onSubmit={onAnswer} onDismiss={() => onAnswer(null)} />
      </div>
    );
  return (
    <div className={styles.card} data-testid='phone-approval'>
      <div className='text-13px text-t-secondary'>{t('phone.approvalTitle')}</div>
      <div className='mt-4px text-16px font-600 break-words' dir='auto'>
        {approval.title}
      </div>
      {approval.detail && (
        <pre className={styles.detail} dir='auto'>
          {approval.detail}
        </pre>
      )}
      <div className='flex flex-col gap-8px mt-12px'>
        {approval.options.map((option) => (
          <Button
            key={option.value}
            long
            size='large'
            className='!h-auto min-h-44px whitespace-normal'
            disabled={busy}
            onClick={() => onOption(option.value)}
          >
            {option.label || option.value}
          </Button>
        ))}
      </div>
    </div>
  );
};

export default ApprovalCard;
