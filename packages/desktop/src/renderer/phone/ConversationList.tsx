/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { Button, Message, Popconfirm, Spin, Tag } from '@arco-design/web-react';
import React, { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PhoneConversation, PhoneConversationState } from '@/common/types/phoneRemote';
import { formatDateTime } from './phoneFormat';
import styles from './phone.module.css';
import { errorKey, phoneApi, PhoneRequestError, usePolling } from './phoneApi';

const LIST_MS = 6000;

const TONES: Record<Exclude<PhoneConversationState, 'idle'>, string> = {
  approval: 'orangered',
  running: 'arcoblue',
  waiting: 'gold',
};

export const StateTag: React.FC<{ state: PhoneConversationState }> = ({ state }) => {
  const { t } = useTranslation();
  if (state === 'idle') return null;
  return (
    <Tag size='small' color={TONES[state]} data-state={state}>
      {t(`phone.state.${state}`)}
    </Tag>
  );
};

type Props = { onOpen: (id: string) => void; onRefused: () => void };

const ConversationList: React.FC<Props> = ({ onOpen, onRefused }) => {
  const { t, i18n } = useTranslation();
  const [rows, setRows] = useState<PhoneConversation[] | null>(null);
  const [problem, setProblem] = useState('');

  const load = useCallback(async () => {
    try {
      setRows(await phoneApi.conversations());
      setProblem('');
    } catch (error) {
      if (error instanceof PhoneRequestError && error.code === 'unauthorized') onRefused();
      else setProblem(errorKey(error));
    }
  }, [onRefused]);
  usePolling(load, () => LIST_MS);

  const unpair = (): void => {
    phoneApi.unpair().then(onRefused, (error: unknown) => Message.error(t(errorKey(error))));
  };

  return (
    <div className={styles.page}>
      <header className={styles.bar}>
        <h1 className='flex-1 m-0 text-18px font-600 text-t-primary'>{t('phone.conversations')}</h1>
        <Popconfirm
          position='br'
          title={t('phone.unpairConfirm')}
          okText={t('phone.confirm')}
          cancelText={t('phone.cancel')}
          onOk={unpair}
        >
          <Button type='text'>{t('phone.unpair')}</Button>
        </Popconfirm>
      </header>
      {problem && <div className={styles.problem}>{t(problem)}</div>}
      <main className={styles.scroll}>
        {!rows && !problem && (
          <div className='py-40px text-center'>
            <Spin />
          </div>
        )}
        {rows?.length === 0 && <p className='text-center text-t-secondary'>{t('phone.empty')}</p>}
        {rows?.map((row) => (
          <Button
            key={row.id}
            type='text'
            long
            className={styles.row}
            onClick={() => onOpen(row.id)}
            data-testid='phone-conversation'
          >
            <span className='flex items-center gap-8px'>
              <span className='flex-1 truncate text-16px text-t-primary' dir='auto'>
                {row.title || t('phone.untitled')}
              </span>
              <StateTag state={row.state} />
            </span>
            <span className='flex gap-8px mt-4px text-13px text-t-secondary'>
              <span className='flex-1 truncate'>{row.project}</span>
              <span>{formatDateTime(row.updatedAt, i18n.language)}</span>
            </span>
          </Button>
        ))}
      </main>
    </div>
  );
};

export default ConversationList;
