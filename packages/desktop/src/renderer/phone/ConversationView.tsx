/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { Button, Input, Message, Spin } from '@arco-design/web-react';
import { Left, PauseOne, SendOne } from '@icon-park/react';
import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PHONE_MESSAGE_MAX, type PhoneConversationView, type PhoneMessage } from '@/common/types/phoneRemote';
import { composeAskAnswer } from '@renderer/pages/conversation/Messages/question/askCard';
import ApprovalCard from './ApprovalCard';
import { StateTag } from './ConversationList';
import MessageBody from './MessageBody';
import QuestionForm from './QuestionForm';
import styles from './phone.module.css';
import { errorKey, phoneApi, PhoneRequestError, usePolling } from './phoneApi';

const BUSY_MS = 2500;
const IDLE_MS = 6000;
/** Within this distance of the end the page keeps following new text. */
const FOLLOW_PX = 120;

/**
 * Adds a page to the messages already shown. Without any message in common the page does not connect to them (the
 * phone was away for long), so it replaces them.
 */
export function mergeMessages(shown: PhoneMessage[], page: PhoneMessage[]): { rows: PhoneMessage[]; joined: boolean } {
  const known = new Set(shown.map((row) => row.id));
  if (!shown.length || !page.some((row) => known.has(row.id))) return { rows: page, joined: false };
  const rows = new Map([...shown, ...page].map((row) => [row.id, row]));
  return { rows: [...rows.values()].toSorted((a, b) => a.createdAt - b.createdAt), joined: true };
}

type Props = { id: string; onBack: () => void; onRefused: () => void };

const ConversationView: React.FC<Props> = ({ id, onBack, onRefused }) => {
  const { t } = useTranslation();
  const [view, setView] = useState<PhoneConversationView | null>(null);
  const [messages, setMessages] = useState<PhoneMessage[]>([]);
  const [older, setOlder] = useState('');
  const [problem, setProblem] = useState('');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState('');
  const shown = useRef<PhoneMessage[]>([]);
  const scroll = useRef<HTMLElement>(null);
  const follow = useRef(true);
  /** Height before older messages were put on top, to keep the reader's place. */
  const heightBefore = useRef(0);

  const refused = useCallback(
    (error: unknown): boolean => {
      const gone = error instanceof PhoneRequestError && error.code === 'unauthorized';
      if (gone) onRefused();
      return gone;
    },
    [onRefused]
  );

  const load = useCallback(async () => {
    try {
      const next = await phoneApi.conversation(id);
      const merged = mergeMessages(shown.current, next.messages);
      shown.current = merged.rows;
      setMessages(merged.rows);
      if (!merged.joined) setOlder(next.older);
      setView(next);
      setProblem('');
    } catch (error) {
      if (!refused(error)) setProblem(errorKey(error));
    }
  }, [id, refused]);
  const refresh = usePolling(load, () => (view && view.state !== 'idle' ? BUSY_MS : IDLE_MS));

  useLayoutEffect(() => {
    const box = scroll.current;
    if (!box) return;
    if (heightBefore.current) {
      box.scrollTop += box.scrollHeight - heightBefore.current;
      heightBefore.current = 0;
    } else if (follow.current) box.scrollTop = box.scrollHeight;
  }, [messages, view]);

  /** One action at a time; whatever happened, the conversation is read again afterwards. */
  const act = async (name: string, action: () => Promise<unknown>): Promise<boolean> => {
    if (busy) return false;
    setBusy(name);
    try {
      await action();
      return true;
    } catch (error) {
      if (!refused(error)) Message.error(t(errorKey(error)));
      return false;
    } finally {
      setBusy('');
      refresh();
    }
  };

  const loadOlder = (): Promise<boolean> =>
    act('older', async () => {
      const page = await phoneApi.conversation(id, older);
      const rows = new Map([...page.messages, ...shown.current].map((row) => [row.id, row]));
      heightBefore.current = scroll.current?.scrollHeight ?? 0;
      shown.current = [...rows.values()].toSorted((a, b) => a.createdAt - b.createdAt);
      setMessages(shown.current);
      setOlder(page.older);
    });

  const send = async (text: string): Promise<boolean> => {
    follow.current = true;
    return act('send', () => phoneApi.send(id, text));
  };
  const sendDraft = async (): Promise<void> => {
    const text = draft.trim();
    if (text && (await send(text))) setDraft('');
  };

  const working = view?.state === 'running' || view?.state === 'approval';
  return (
    <div className={styles.page}>
      <header className={styles.bar}>
        <Button
          type='text'
          shape='circle'
          aria-label={t('phone.back')}
          icon={<Left size={22} className='rtl:rotate-180' />}
          onClick={onBack}
        />
        <div className='flex-1 min-w-0'>
          <div className='truncate text-16px font-600 text-t-primary' dir='auto'>
            {view ? view.title || t('phone.untitled') : ''}
          </div>
          <div className='truncate text-12px text-t-secondary'>
            {[view?.project, view?.agent].filter(Boolean).join(' · ')}
          </div>
        </div>
        {view && <StateTag state={view.state} />}
      </header>
      {problem && <div className={styles.problem}>{t(problem)}</div>}
      <main
        ref={scroll}
        className={styles.scroll}
        onScroll={({ currentTarget: box }) => {
          follow.current = box.scrollHeight - box.scrollTop - box.clientHeight < FOLLOW_PX;
        }}
      >
        {!view && !problem && (
          <div className='py-40px text-center'>
            <Spin />
          </div>
        )}
        {older && (
          <Button long type='text' loading={busy === 'older'} onClick={() => void loadOlder()}>
            {t('phone.older')}
          </Button>
        )}
        {messages.map((message, index) => (
          <div key={message.id} className={styles[message.role]} dir='auto' data-role={message.role}>
            {message.from && message.from !== messages[index - 1]?.from && (
              <div className='text-12px text-t-secondary'>{message.from}</div>
            )}
            <MessageBody message={message} />
          </div>
        ))}
        {working && view.state === 'running' && (
          <div className='flex items-center gap-8px py-8px text-13px text-t-secondary'>
            <Spin size={14} />
            <span className='truncate' dir='auto'>
              {view.activity || t('phone.working')}
            </span>
          </div>
        )}
        {view?.approvals.map((approval) => (
          <ApprovalCard
            key={approval.id}
            approval={approval}
            busy={busy !== ''}
            onOption={(value) => void act('approve', () => phoneApi.approve(id, approval.id, value))}
            onAnswer={(answers) => void act('approve', () => phoneApi.answer(id, approval.id, answers))}
          />
        ))}
        {view && view.ask.length > 0 && (
          <div className={styles.card} data-testid='phone-ask'>
            <QuestionForm
              key={JSON.stringify(view.ask)}
              questions={view.ask}
              busy={busy !== ''}
              onSubmit={(answers) =>
                void send(
                  composeAskAnswer(
                    view.ask,
                    answers.map((labels) => ({ labels, text: '' })),
                    {
                      heading: t('phone.answerHeading'),
                      unanswered: '',
                      labelSeparator: t('phone.separator'),
                      textSeparator: '',
                    }
                  )
                )
              }
            />
            <p className='mt-8px mb-0 text-13px text-t-secondary'>{t('phone.ownAnswer')}</p>
          </div>
        )}
      </main>
      <footer className={styles.composer}>
        <Input.TextArea
          className={styles.input}
          value={draft}
          onChange={setDraft}
          placeholder={t('phone.placeholder')}
          aria-label={t('phone.placeholder')}
          autoSize={{ minRows: 1, maxRows: 6 }}
          maxLength={PHONE_MESSAGE_MAX}
          dir='auto'
        />
        {working && (
          <Button
            status='danger'
            size='large'
            shape='circle'
            aria-label={t('phone.stop')}
            icon={<PauseOne size={22} />}
            disabled={busy !== ''}
            onClick={() => void act('stop', () => phoneApi.stop(id))}
          />
        )}
        <Button
          type='primary'
          size='large'
          shape='circle'
          aria-label={t('phone.send')}
          icon={<SendOne size={20} />}
          loading={busy === 'send'}
          disabled={!draft.trim() || !view?.canSend || busy !== ''}
          onClick={() => void sendDraft()}
        />
      </footer>
    </div>
  );
};

export default ConversationView;
