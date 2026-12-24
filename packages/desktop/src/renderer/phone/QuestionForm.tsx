/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { Button } from '@arco-design/web-react';
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AskBlockQuestion } from '@/common/platformTypes';

type Props = {
  questions: AskBlockQuestion[];
  busy: boolean;
  /** The chosen labels of every question, in order. */
  onSubmit: (answers: string[][]) => void;
  onDismiss?: () => void;
};

/** Questions of the agent with choices to tap. Questions without choices are answered by typing. */
const QuestionForm: React.FC<Props> = ({ questions, busy, onSubmit, onDismiss }) => {
  const { t } = useTranslation();
  const [answers, setAnswers] = useState<string[][]>(() => questions.map((): string[] => []));
  const answerable = questions.every((question) => question.options.length > 0);

  const toggle = (index: number, label: string): void =>
    setAnswers((current) =>
      current.map((labels, row) => {
        if (row !== index) return labels;
        if (!questions[index].multiSelect) return [label];
        return labels.includes(label) ? labels.filter((item) => item !== label) : [...labels, label];
      })
    );

  return (
    <>
      {questions.map((question, index) => (
        <div key={question.question} className='mb-12px'>
          <div className='mb-8px text-16px font-600 break-words' dir='auto'>
            {question.question}
          </div>
          <div className='flex flex-col gap-8px'>
            {question.options.map((option) => {
              const chosen = answers[index].includes(option.label);
              return (
                <Button
                  key={option.label}
                  long
                  type={chosen ? 'primary' : 'secondary'}
                  className='!h-auto min-h-44px !py-8px !text-start whitespace-normal'
                  aria-pressed={chosen}
                  disabled={busy}
                  onClick={() => toggle(index, option.label)}
                >
                  <span className='block text-15px' dir='auto'>
                    {option.label}
                  </span>
                  {option.description && (
                    <span className='block mt-2px text-13px opacity-80' dir='auto'>
                      {option.description}
                    </span>
                  )}
                </Button>
              );
            })}
          </div>
        </div>
      ))}
      <div className='flex gap-8px'>
        {answerable && (
          <Button
            type='primary'
            size='large'
            long
            disabled={busy || answers.some((labels) => !labels.length)}
            onClick={() => onSubmit(answers)}
          >
            {t('phone.submit')}
          </Button>
        )}
        {onDismiss && (
          <Button size='large' disabled={busy} onClick={onDismiss}>
            {t('phone.dismiss')}
          </Button>
        )}
      </div>
    </>
  );
};

export default QuestionForm;
