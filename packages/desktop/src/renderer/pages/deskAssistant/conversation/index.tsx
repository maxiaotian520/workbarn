import React, { useCallback, useEffect } from 'react';
import { Button } from '@arco-design/web-react';
import { Close } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import useSWR from 'swr';
import { deskAssistant } from '@/common/adapter/ipcBridge';
import type { TChatConversation } from '@/common/config/storage';
import { ConversationOpenContext } from '@/renderer/hooks/context/ConversationOpenContext';
import { LayoutContext, type LayoutContextValue } from '@renderer/hooks/context/LayoutContext';
import { getConversationOrNull } from '@renderer/pages/conversation/utils/conversationCache';
import EmbeddedConversation, {
  embeddedConversationKey,
} from '@renderer/pages/settings/Workbarn/SelfImprovementPage/EmbeddedChat/EmbeddedConversation';
import { useConversationTeam } from '@renderer/pages/team/groupChat/conversationTeam';
import { deskWindowRequest, openDeskTarget } from '../deskApi';
import styles from './DeskConversation.module.css';

/**
 * Route of this page; the main process opens the window as `#/desk-conversation/<id>?side=…&project=…`, or without
 * an id when it only makes the window ready for a click that may follow.
 */
export const DESK_CONVERSATION_ROUTE = '/desk-conversation';
/** The window is shown at the latest this long after a conversation was asked for, also when it could not be read. */
export const READY_FALLBACK_MS = 400;

/** The chat asks the layout whether it is on a phone and whether the side bar is open; this window has neither. */
const LAYOUT: LayoutContextValue = { isMobile: false, siderCollapsed: true, setSiderCollapsed: () => {} };

/** A conversation that belongs to a team (a member's, or one that gained teammates): its chat is the group chat. */
const isTeamMember = (conversation: TChatConversation | null | undefined): boolean => {
  const extra = (conversation?.extra ?? {}) as Record<string, unknown>;
  return ['team_id', 'teamId', 'team_slot', 'teamSlot'].some((key) => extra[key] !== undefined && extra[key] !== null);
};

/** A menu, dialog or picker that is open takes Escape for itself. */
const overlayOpen = (): boolean =>
  Array.from(
    document.querySelectorAll('.arco-modal-wrapper, .arco-drawer-wrapper, .arco-trigger, .arco-image-preview')
  ).some((element) => element.getClientRects().length > 0);

const pathOf = (conversationId: string, side: string, project: string): string =>
  `${DESK_CONVERSATION_ROUTE}${conversationId ? `/${encodeURIComponent(conversationId)}` : ''}?${new URLSearchParams({ side, project }).toString()}`;

/**
 * All the desk assistant's conversation window shows: a head (the conversation's title and project, 「在主窗口打开」
 * and close) and, below it, Workbarn's normal chat for that one conversation — the same embedded conversation the
 * application pages and the improvement workbench use, so it has what the chat window has: agent switch, model and
 * effort, send and stop, attachments, voice, permissions, the message list. Nothing of the chat is rebuilt here.
 *
 * A team's group chat is not shown in this window; it says so and offers the main window.
 */
const DeskConversationPage: React.FC = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { id = '' } = useParams<{ id: string }>();
  const [query] = useSearchParams();
  const side = query.get('side') === 'right' ? 'right' : 'left';
  const project = query.get('project') ?? '';
  // The same key as the embedded conversation below, so the conversation is read once.
  const { data: conversation } = useSWR(id ? embeddedConversationKey(id) : null, () => getConversationOrNull(id));
  const team = useConversationTeam(conversation ?? undefined);
  const groupChat = Boolean(team) || isTeamMember(conversation);

  // The main process shows the window only once the page says it has drawn the conversation asked for, so no empty
  // window and no other conversation ever appears. Said as soon as the conversation is read, not after a wait: the
  // window is hidden until then, and a hidden window's timers run only about once a second.
  const drawn = !id || conversation !== undefined;
  useEffect(() => {
    const tell = (): void =>
      void deskWindowRequest('conversationReady', { conversationId: id }).catch((): null => null);
    if (drawn) {
      tell();
      return undefined;
    }
    const timer = setTimeout(tell, READY_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [id, drawn]);

  // Another row was clicked in the panel: this same window shows that conversation. An empty id: none (the window was
  // closed and is kept ready for the next one).
  useEffect(
    () =>
      deskAssistant.conversationShown.on((shown) => {
        void navigate(pathOf(shown.conversationId, shown.side, shown.project), { replace: true });
      }),
    [navigate]
  );

  const close = useCallback(() => {
    void deskWindowRequest('closeConversation').catch((): null => null);
  }, []);

  const openInMain = useCallback(() => {
    void openDeskTarget({ kind: 'conversation', conversationId: id }).catch((error: unknown) =>
      console.warn('[DeskAssistant] could not open the main window:', error)
    );
  }, [id]);

  // Escape closes this window only (not the panel), unless something inside is using it.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || overlayOpen()) return;
      close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close]);

  // A re-run or a fork continues in another conversation: it is shown here, and the panel marks that row.
  const switchTo = useCallback((conversationId: string) => {
    void deskWindowRequest('openConversation', { conversationId }).catch((): null => null);
  }, []);

  const title = conversation?.name?.trim() || t('desk.task.untitled');

  return (
    <LayoutContext.Provider value={LAYOUT}>
      <div className={`${styles.root} ${side === 'right' ? styles.sideRight : styles.sideLeft}`}>
        <div className={styles.card} role='dialog' aria-label={title} data-testid='desk-conversation' data-side={side}>
          {/* The head is also the handle the window is dragged by. */}
          <div className={styles.head} data-testid='desk-conversation-head'>
            <div className={styles.titles}>
              <span className={styles.title} title={title} data-testid='desk-conversation-title'>
                {title}
              </span>
              {project ? (
                <span className={styles.project} title={project} data-testid='desk-conversation-project'>
                  {project}
                </span>
              ) : null}
            </div>
            <Button
              className={styles.headButton}
              size='mini'
              type='text'
              data-testid='desk-conversation-open-main'
              onClick={openInMain}
            >
              {t('desk.conversation.openMain')}
            </Button>
            <Button
              className={styles.iconButton}
              size='mini'
              type='text'
              icon={<Close theme='outline' size='16' strokeWidth={3} />}
              aria-label={t('desk.conversation.close')}
              data-testid='desk-conversation-close'
              onClick={close}
            />
          </div>
          <div className={styles.body}>
            {groupChat ? (
              <div className={styles.notice} data-testid='desk-conversation-team'>
                <p>{t('desk.conversation.team')}</p>
                <Button type='primary' onClick={openInMain} data-testid='desk-conversation-team-open'>
                  {t('desk.conversation.openMain')}
                </Button>
              </div>
            ) : id ? (
              <ConversationOpenContext.Provider value={switchTo}>
                <EmbeddedConversation
                  // A conversation of its own: nothing of the one shown before is kept.
                  key={id}
                  id={id}
                  testId='desk-conversation-chat'
                  newLabel={t('update.embeddedChat.newChat')}
                  missingLabel={t('update.embeddedChat.missing')}
                  // A new conversation is started on the main window's start page.
                  onNew={() => void openDeskTarget({ kind: 'newConversation' }).catch((): null => null)}
                />
              </ConversationOpenContext.Provider>
            ) : null}
          </div>
        </div>
      </div>
    </LayoutContext.Provider>
  );
};

export default DeskConversationPage;
