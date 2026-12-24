/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { Button, Spin } from '@arco-design/web-react';
import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ConversationList from './ConversationList';
import ConversationView from './ConversationView';
import styles from './phone.module.css';
import { errorKey, phoneApi, PhoneRequestError } from './phoneApi';
import { setPhoneLanguage } from './phoneI18n';

type Access = 'checking' | 'pairing' | 'unpaired' | 'offline' | 'paired';

/** Takes the one-time code out of the address, so it does not stay in the phone's history. */
function takePairingCode(): string {
  const code = /^#pair=([\w-]+)$/.exec(window.location.hash)?.[1] ?? '';
  if (code) window.history.replaceState(null, '', '/');
  return code;
}

const openId = (): string => /^#c=([\w-]+)$/.exec(window.location.hash)?.[1] ?? '';

/** The page a paired phone opens: the list of conversations, and one conversation at a time. */
const PhoneApp: React.FC = () => {
  const { t } = useTranslation();
  const [access, setAccess] = useState<Access>('checking');
  const [problem, setProblem] = useState('');
  const [conversationId, setConversationId] = useState(openId);

  const enter = useCallback(async (code: string) => {
    setProblem('');
    if (code) setAccess('pairing');
    let failure = '';
    if (code)
      await phoneApi.pair(code).catch((error: unknown) => {
        failure = errorKey(error);
      });
    try {
      // Also after a failed pairing: the phone may have been paired before.
      const session = await phoneApi.session();
      await setPhoneLanguage(session.language);
      setAccess('paired');
    } catch (error) {
      const refused = error instanceof PhoneRequestError && error.code === 'unauthorized';
      setProblem(failure);
      setAccess(refused ? 'unpaired' : 'offline');
    }
  }, []);

  useEffect(() => {
    void enter(takePairingCode());
    const onHash = (): void => {
      const code = takePairingCode();
      if (code) void enter(code);
      setConversationId(openId());
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [enter]);

  const onRefused = useCallback(() => setAccess('unpaired'), []);
  const open = useCallback((id: string) => {
    window.location.hash = `c=${id}`;
  }, []);
  const back = useCallback(() => {
    window.history.replaceState(null, '', '/');
    setConversationId('');
  }, []);

  if (access === 'checking' || access === 'pairing')
    return (
      <div className={styles.center}>
        <Spin size={28} />
        {access === 'pairing' && <p className='m-0 text-t-secondary'>{t('phone.pairing')}</p>}
      </div>
    );
  if (access === 'offline')
    return (
      <div className={styles.center} data-testid='phone-offline'>
        <p className='m-0 text-t-secondary'>{t('phone.offline')}</p>
        <Button type='primary' onClick={() => void enter('')}>
          {t('phone.retry')}
        </Button>
      </div>
    );
  if (access === 'unpaired')
    return (
      <div className={styles.center} data-testid='phone-unpaired'>
        <h1 className='m-0 text-20px font-600 text-t-primary'>{t('phone.pairTitle')}</h1>
        {problem && <p className='m-0 text-danger'>{t(problem)}</p>}
        <p className='m-0 text-t-secondary'>{t('phone.pairHelp')}</p>
      </div>
    );
  return conversationId ? (
    <ConversationView key={conversationId} id={conversationId} onBack={back} onRefused={onRefused} />
  ) : (
    <ConversationList onOpen={open} onRefused={onRefused} />
  );
};

export default PhoneApp;
