import { LocalFileLinkModeContext } from '@/renderer/components/Markdown/LocalFileLink';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Dropdown,
  Empty,
  Input,
  Menu,
  Message,
  Modal,
  Radio,
  Select,
  Spin,
  Tag,
} from '@arco-design/web-react';
import {
  Copy,
  Delete,
  Browser,
  Flag,
  Inbox as InboxIcon,
  InboxIn,
  LinkOne,
  Mail,
  MailOpen,
  MessageOne,
  People,
  Peoples,
  Refresh,
  ShoppingBag,
  Star,
} from '@icon-park/react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { useSWRConfig } from 'swr';
import { shell } from '@/common/adapter/ipcBridge';
import type {
  InboxAccount,
  InboxAccountKind,
  InboxAction,
  InboxCategory,
  InboxMessage,
  InboxProvider,
  InboxReminder,
  InboxState,
} from '@/common/platformTypes';
import { isInboxServiceUnavailable } from '@/common/platformTypes';
import GmailLogo from '@renderer/assets/mcp-logos/gmail.svg';
import SettingsPageHeader from '@renderer/pages/settings/components/SettingsPageHeader';
import AgentBrowserPanel, {
  useAgentBrowserActivity,
} from '@renderer/pages/conversation/Preview/browser/AgentBrowserPanel';
import BrowserPanel from '@renderer/pages/conversation/Preview/browser/native/BrowserPanel';
import {
  onBrowserEvent,
  useBrowserEngine,
  useViewedConversation,
} from '@renderer/pages/conversation/Preview/browser/native/browserApi';
import { BROWSER_USER_GROUP } from '@renderer/pages/conversation/Preview/browser/native/types';
import InboxAssistant from './InboxAssistant';
import BackfillBar from './insights/BackfillBar';
import ReminderList from './insights/ReminderList';
import TopicDetail from './insights/TopicDetail';
import TopicList from './insights/TopicList';
import { useInboxInsights } from './insights/useInboxInsights';
import MailReader, { useAssistantPaneWidth, useBrowserPaneWidth } from './MailReader';
import { INBOX_SWR_KEY, checkedRecently, requestInbox, useInbox } from './useInbox';
import styles from './Inbox.module.css';

const PROVIDER_LABEL: Record<InboxProvider, string> = {
  gmail: 'Gmail',
  outlook: 'Outlook',
  teams: 'Teams',
  whatsapp: 'WhatsApp',
};
/** Chats (Teams, WhatsApp): no archive, delete, ad marking or sender address. */
const isChat = (provider: InboxProvider): boolean => provider === 'teams' || provider === 'whatsapp';
const ALL = 'all';
/**
 * The inbox holds what matters: ads and routine notices (orders, bills, system mail) have folders of their own.
 * "Awaiting reply" and "Topics" list reminders and topic records instead of messages. The page always opens on the
 * inbox.
 */
type Folder = 'inbox' | 'awaiting' | 'topics' | 'routine' | 'starred' | 'flagged' | 'ads';
/** The folders that show one class of message. */
const FOLDER_CLASS: Partial<Record<Folder, InboxCategory>> = { inbox: 'main', routine: 'routine', ads: 'ad' };
/** A chat row has no class and counts as 'main'; the ad flag (rules and the user's own choice) comes first. */
const classOf = (row: InboxMessage): InboxCategory =>
  row.isAd ? 'ad' : row.category === 'routine' ? 'routine' : 'main';

/** "Alice <a@x.com>" → name and address; a bare address is both. */
export const splitSender = (from: string): { name: string; address: string } => {
  const match = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (match) return { name: match[1].trim() || match[2], address: match[2] };
  return { name: from, address: from.includes('@') ? from : '' };
};

const dayKey = (iso: string): string => new Date(iso).toDateString();

/** Red Gmail, blue Outlook, purple Teams or green WhatsApp mark, so the source of every row is visible at a glance. */
function ProviderMark({ provider, large }: { provider: InboxProvider; large?: boolean }): React.ReactElement {
  return (
    <span
      className={classNames(styles.mark, large ? styles.markLarge : styles.markSmall, styles[provider])}
      data-testid={'inbox-mark-' + provider}
    >
      {provider === 'gmail' ? (
        <span
          className={styles.logo}
          style={{ maskImage: `url("${GmailLogo}")`, WebkitMaskImage: `url("${GmailLogo}")` }}
        />
      ) : provider === 'teams' ? (
        <Peoples theme='filled' size={large ? 18 : 12} fill='currentColor' />
      ) : provider === 'whatsapp' ? (
        <MessageOne theme='filled' size={large ? 18 : 12} fill='currentColor' />
      ) : (
        <Mail theme='filled' size={large ? 18 : 12} fill='currentColor' />
      )}
    </span>
  );
}

function MessageCard({
  row,
  account,
  isNew,
  onOpen,
  onAction,
  onSetAd,
}: {
  row: InboxMessage;
  account: InboxAccount | undefined;
  isNew: boolean;
  onOpen: (row: InboxMessage) => void;
  onAction: (row: InboxMessage, action: InboxAction) => void;
  onSetAd: (row: InboxMessage, ad: boolean) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const sender = splitSender(row.from);
  const toggle = (): void => onOpen(row);
  const chat = isChat(row.provider);
  const item = (key: string, icon: React.ReactNode, label: string): React.ReactElement => (
    <Menu.Item key={key}>
      <span className='flex items-center gap-8px' data-testid={'inbox-menu-' + key}>
        {icon}
        {label}
      </span>
    </Menu.Item>
  );
  const onMenu = (key: string): void => {
    if (key === 'ad') onSetAd(row, !row.isAd);
    else if (key === 'open') void shell.openExternal.invoke(row.link as string);
    else if (key === 'copy') void navigator.clipboard.writeText(sender.address || row.from);
    else onAction(row, key as InboxAction);
  };
  const menu = (
    <Menu onClickMenuItem={onMenu} style={{ maxHeight: 'none' }}>
      {row.unread
        ? item('read', <MailOpen size='14' />, t('update.inbox.actRead'))
        : item('unread', <Mail size='14' />, t('update.inbox.actUnread'))}
      {row.starred
        ? item('unstar', <Star size='14' />, t('update.inbox.actUnstar'))
        : item('star', <Star size='14' />, t('update.inbox.actStar'))}
      {row.flagged
        ? item('unflag', <Flag size='14' />, t('update.inbox.actUnflag'))
        : item('flag', <Flag size='14' />, t('update.inbox.actFlag'))}
      {!chat && item('archive', <InboxIn size='14' />, t('update.inbox.actArchive'))}
      {!chat && item('delete', <Delete size='14' />, t('update.inbox.actDelete'))}
      {!chat &&
        item(
          'ad',
          row.isAd ? <InboxIcon size='14' /> : <ShoppingBag size='14' />,
          t(row.isAd ? 'update.inbox.notAd' : 'update.inbox.markAd')
        )}
      {row.link &&
        item(
          'open',
          <LinkOne size='14' />,
          t(row.provider === 'teams' ? 'update.inbox.openTeams' : 'update.inbox.open')
        )}
      {!chat && item('copy', <Copy size='14' />, t('update.inbox.actCopySender'))}
    </Menu>
  );
  return (
    <Dropdown trigger='contextMenu' droplist={menu} position='bl' triggerProps={{ alignPoint: true }}>
      <div
        role='button'
        tabIndex={0}
        data-testid='inbox-row'
        data-provider={row.provider}
        className={classNames(styles.card, row.unread && styles.unread, row.isAd && styles.cardAd)}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            toggle();
          }
        }}
      >
        <ProviderMark provider={row.provider} large />
        <div className={styles.cardMain}>
          <div className={styles.topLine}>
            <span className={styles.sender}>{sender.name || t('update.inbox.unknownSender')}</span>
            <span className={classNames(styles.source, styles[row.provider])} data-testid='inbox-source'>
              {PROVIDER_LABEL[row.provider]}
            </span>
            <span className={styles.sourceEmail}>{account?.email}</span>
            {isNew && (
              <Tag size='small' color='arcoblue' className='shrink-0' data-testid='inbox-new'>
                {t('update.inbox.new')}
              </Tag>
            )}
            {row.awaitingReply && (
              <Tag size='small' color='orangered' className='shrink-0' data-testid='inbox-awaiting'>
                {t('update.inbox.awaitingTag')}
              </Tag>
            )}
            {row.isAd && (
              <Tag size='small' className='shrink-0' data-testid='inbox-ad'>
                {t('update.inbox.ad')}
              </Tag>
            )}
            <span className={styles.spacer} />
            {row.flagged && (
              <span className={styles.markFlag} data-testid='inbox-flagged'>
                <Flag theme='filled' size='14' fill='currentColor' />
              </span>
            )}
            {row.starred && (
              <span className={styles.markStar} data-testid='inbox-starred'>
                <Star theme='filled' size='14' fill='currentColor' />
              </span>
            )}
            <span className={styles.time}>
              {new Date(row.receivedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </span>
            {row.unread && <span className={styles.dot} data-testid='inbox-unread' />}
          </div>
          <div className={styles.subject}>{row.subject || t('update.inbox.noSubject')}</div>
          <div className={styles.preview}>{row.preview}</div>
        </div>
      </div>
    </Dropdown>
  );
}

const ACCOUNT_KINDS: InboxAccountKind[] = ['outlook-work', 'outlook-personal', 'gmail'];
const KIND_LABEL: Record<InboxAccountKind, string> = {
  'outlook-work': 'update.inbox.kindOutlookWork',
  'outlook-personal': 'update.inbox.kindOutlookPersonal',
  gmail: 'update.inbox.kindGmail',
};
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The Accounts dialog: every mailbox and chat account with its state and a sign-in button, and a form to add an
 * Outlook or Gmail mailbox by hand (its sign-in page opens in the browser).
 */
function AccountsDialog({
  visible,
  accounts,
  signingIn,
  onClose,
  onSignIn,
  onAdd,
}: {
  visible: boolean;
  accounts: InboxAccount[];
  signingIn: string | null;
  onClose: () => void;
  onSignIn: (account: InboxAccount) => void;
  onAdd: (kind: InboxAccountKind, email: string) => Promise<boolean>;
}): React.ReactElement {
  const { t } = useTranslation();
  const [kind, setKind] = useState<InboxAccountKind>('outlook-work');
  const [email, setEmail] = useState('');
  const [adding, setAdding] = useState(false);
  const valid = EMAIL.test(email.trim());
  const outlookOf = (account: InboxAccount): InboxAccount | undefined =>
    accounts.find((item) => item.provider === 'outlook' && item.email === account.email);
  const submit = async (): Promise<void> => {
    if (!valid) return;
    setAdding(true);
    try {
      if (await onAdd(kind, email.trim())) setEmail('');
    } finally {
      setAdding(false);
    }
  };
  return (
    <Modal
      visible={visible}
      title={t('update.inbox.accountsTitle')}
      onCancel={onClose}
      footer={null}
      style={{ width: 640 }}
      data-testid='inbox-accounts-dialog'
    >
      <div className='text-13px text-t-secondary mb-12px'>{t('update.inbox.accountsHint')}</div>
      <div className='flex flex-col gap-8px' data-testid='inbox-accounts-list'>
        {accounts.map((account) => {
          const sharesOutlook = account.provider === 'teams' && outlookOf(account);
          return (
            <div
              key={account.id}
              className='flex items-center gap-10px px-12px py-8px rd-8px bg-fill-2'
              data-testid={'inbox-account-' + account.id}
            >
              <ProviderMark provider={account.provider} />
              <div className='flex-1 min-w-0'>
                <div className='text-14px'>
                  {PROVIDER_LABEL[account.provider]} <span className='text-t-secondary'>{account.email}</span>
                </div>
                <div
                  className={classNames('text-12px truncate', account.error ? 'text-danger' : 'text-t-secondary')}
                  title={account.error ?? undefined}
                >
                  {account.error
                    ? t('update.inbox.accountBroken', { reason: account.error })
                    : sharesOutlook
                      ? t('update.inbox.accountTeamsShared', { email: account.email })
                      : t('update.inbox.accountOk')}
                </div>
              </div>
              {!sharesOutlook && (
                <Button
                  size='small'
                  type={account.error ? 'primary' : 'secondary'}
                  loading={signingIn === account.id}
                  disabled={signingIn !== null && signingIn !== account.id}
                  onClick={() => onSignIn(account)}
                  data-testid={'inbox-account-sign-in-' + account.id}
                >
                  {t(account.provider === 'whatsapp' ? 'update.inbox.signInWhatsApp' : 'update.inbox.signInAgain')}
                </Button>
              )}
            </div>
          );
        })}
      </div>
      <div className='mt-20px mb-8px text-14px font-500'>{t('update.inbox.addAccount')}</div>
      <div className='flex items-center gap-8px'>
        <Select
          value={kind}
          onChange={(value: InboxAccountKind) => setKind(value)}
          style={{ width: 230 }}
          data-testid='inbox-add-kind'
        >
          {ACCOUNT_KINDS.map((item) => (
            <Select.Option key={item} value={item}>
              {t(KIND_LABEL[item])}
            </Select.Option>
          ))}
        </Select>
        <Input
          className='flex-1'
          value={email}
          onChange={setEmail}
          onPressEnter={() => void submit()}
          placeholder={t('update.inbox.addEmailPlaceholder')}
          data-testid='inbox-add-email'
        />
        <Button
          type='primary'
          loading={adding}
          disabled={!valid || (signingIn !== null && !adding)}
          onClick={() => void submit()}
          data-testid='inbox-add-submit'
        >
          {t('update.inbox.addSubmit')}
        </Button>
      </div>
      <div className='text-12px text-t-secondary mt-8px'>
        {t(kind === 'gmail' ? 'update.inbox.addGmailNote' : 'update.inbox.addOutlookNote')}
      </div>
    </Modal>
  );
}

/** What the user is told while a sign-in page is open in the browser. */
const signInHintKey = (provider: InboxProvider): string =>
  provider === 'whatsapp'
    ? 'update.inbox.signInQr'
    : provider === 'gmail'
      ? 'update.inbox.signInGoogleAs'
      : 'update.inbox.signInMicrosoft';

/** Messages: the newest inbox mail of Workbarn's Gmail and Outlook connections; open one to read and reply. */
export default function InboxPage(): React.ReactElement {
  const { t } = useTranslation();
  const { data, isLoading } = useInbox();
  const insights = useInboxInsights();
  // Keyed (not bound) mutate: the result of "seen" may arrive after this page has unmounted.
  const { mutate } = useSWRConfig();
  const [filter, setFilter] = useState<string>(ALL);
  const [folder, setFolder] = useState<Folder>('inbox');
  const location = useLocation();
  const [refreshing, setRefreshing] = useState(false);
  /** The message open in the reader; the list is shown when none is. */
  const [reading, setReading] = useState<InboxMessage | null>(null);
  /** The topic record on screen (in place of the list), and the message it was opened from, if any. */
  const [topicView, setTopicView] = useState<{ id: string; from: InboxMessage | null } | null>(null);
  // The built-in browser the assistants drive; it opens by itself when an agent starts using it.
  const [browserOpen, setBrowserOpen] = useState(false);
  useAgentBrowserActivity(() => setBrowserOpen(true));
  // Workbarn's own browser (`native`) shows the tab group of the assistant conversation on screen. Its pages live
  // in the main process, so the panel is simply not there while closed; the old webview has to stay off-screen.
  const browserEngine = useBrowserEngine();
  const browserGroup = useViewedConversation() ?? BROWSER_USER_GROUP;
  useEffect(() => {
    if (browserEngine !== 'native') return undefined;
    // An agent waits for the user on a page (sign in, a check): the browser comes up by itself.
    return onBrowserEvent((event) => {
      if (event.type === 'tabs' && event.groupId === browserGroup && event.tabs.some((tab) => tab.attention))
        setBrowserOpen(true);
    });
  }, [browserEngine, browserGroup]);
  const pane = useAssistantPaneWidth();
  const browserPane = useBrowserPaneWidth();
  /** What was "new" when the page opened stays marked while it is open. */
  const [newSince, setNewSince] = useState<string | null | undefined>(undefined);
  const firstLoad = useRef(true);

  /** Puts a fresh state into the shared cache (page + sidebar badge); a cache already torn down is ignored. */
  const apply = (next: InboxState | undefined): void => {
    if (!next) return;
    void Promise.resolve()
      .then(() => mutate(INBOX_SWR_KEY, next, { revalidate: false }))
      .catch((): undefined => undefined);
  };

  const refresh = async (): Promise<void> => {
    setRefreshing(true);
    try {
      apply(await requestInbox('inboxRefresh'));
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    if (!data || !firstLoad.current) return;
    firstLoad.current = false;
    setNewSince(data.seenAt);
    // Opening the page counts as reading the list; a fresh check runs in the background unless the main process
    // checked moments ago (it does so every 30 seconds while Workbarn runs).
    void requestInbox('inboxSeen')
      .then(apply)
      .catch((): undefined => undefined);
    if (!checkedRecently(data)) void refresh().catch((): undefined => undefined);
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once, on the first loaded state
  }, [data]);

  useEffect(
    () => () => {
      void requestInbox('inboxSeen')
        .then(apply)
        .catch((): undefined => undefined);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mark as read when leaving the page
    []
  );

  const [signingIn, setSigningIn] = useState<string | null>(null);
  const [accountsOpen, setAccountsOpen] = useState(false);
  /**
   * Opens the sign-in page of a mailbox whose sign-in expired (Google or Microsoft in the browser), or WhatsApp's QR
   * code for linking, and reads it again once signed in.
   */
  const signIn = async (account: InboxAccount): Promise<void> => {
    setSigningIn(account.id);
    const hint = Message.loading({
      content: t(signInHintKey(account.provider), { email: account.email }),
      duration: 0,
    });
    try {
      apply((await window.workbarnAPI.request('inboxReconnect', { accountId: account.id })) as InboxState);
      Message.success(t('update.inbox.signedIn', { email: account.email }));
    } catch (error) {
      Message.error(t('update.inbox.actionFailed', { reason: error instanceof Error ? error.message : String(error) }));
    } finally {
      hint();
      setSigningIn(null);
    }
  };

  /** Adds a mailbox the user typed in and opens its sign-in page; true when it is connected. */
  const addAccount = async (kind: InboxAccountKind, email: string): Promise<boolean> => {
    setSigningIn('new');
    const hint = Message.loading({
      content: t(kind === 'gmail' ? 'update.inbox.signInGoogleAs' : 'update.inbox.signInMicrosoft', { email }),
      duration: 0,
    });
    try {
      apply((await window.workbarnAPI.request('inboxAddAccount', { kind, email })) as InboxState);
      Message.success(t('update.inbox.added', { email }));
      return true;
    } catch (error) {
      Message.error(t('update.inbox.actionFailed', { reason: error instanceof Error ? error.message : String(error) }));
      return false;
    } finally {
      hint();
      setSigningIn(null);
    }
  };

  /** Applies what the user chose in the row's right-click menu. */
  const act = async (row: InboxMessage, action: InboxAction): Promise<void> => {
    try {
      apply((await window.workbarnAPI.request('inboxAction', { key: row.key, action })) as InboxState);
      if (action === 'delete') Message.success(t('update.inbox.deleted'));
      if (action === 'archive') Message.success(t('update.inbox.archived'));
    } catch (error) {
      Message.error(t('update.inbox.actionFailed', { reason: error instanceof Error ? error.message : String(error) }));
    }
  };

  /**
   * Opens a message; an unread one becomes read at once (the dot goes) and in its mailbox. If the mailbox refuses, the
   * next check shows it unread again; there is no error here, since the user only opened a message.
   */
  const openRow = (row: InboxMessage): void => {
    setReading(row);
    if (!row.unread) return;
    void Promise.resolve()
      .then(() =>
        mutate(
          INBOX_SWR_KEY,
          (current: InboxState | undefined) =>
            current && {
              ...current,
              messages: current.messages.map((item) => (item.key === row.key ? { ...item, unread: false } : item)),
            },
          { revalidate: false }
        )
      )
      .then(() => window.workbarnAPI.request('inboxAction', { key: row.key, action: 'read' }))
      .then((next) => apply(next as InboxState))
      .catch((): undefined => undefined);
  };

  /** Remembers the user's choice for the sender of `row` and moves its mail to the inbox or to ads. */
  const setAd = async (row: InboxMessage, ad: boolean): Promise<void> => {
    try {
      apply((await window.workbarnAPI.request('inboxAdRule', { key: row.key, ad })) as InboxState);
      const sender = splitSender(row.from).address || row.from;
      Message.success(t(ad ? 'update.inbox.movedToAds' : 'update.inbox.movedToInbox', { sender }));
    } catch (error) {
      Message.error(error instanceof Error ? error.message : String(error));
    }
  };

  const accounts = data?.accounts ?? [];
  const accountOf = useMemo(() => new Map(accounts.map((account) => [account.id, account])), [accounts]);
  const all = data?.messages ?? [];
  // Choosing "Messages" in the sidebar again (a new navigation to this page) goes back to the list. A conversation
  // asked for by the route (a notification, search, an old tab) opens its message, or shows in the assistant.
  const asked = location.state as { inboxConversation?: string; inboxMail?: string } | null;
  const askedRow = asked?.inboxMail ? all.find((item) => item.key === asked.inboxMail) : undefined;
  useEffect(() => {
    setReading(askedRow ?? null);
    setTopicView(null);
  }, [location.key, Boolean(askedRow)]);
  const inAccount = (accountId: string): boolean => filter === ALL || accountId === filter;
  const inMailbox = (row: InboxMessage): boolean => inAccount(row.accountId);
  /** Whether the folder lists messages (the other two list reminders and topics). */
  const listing = folder !== 'awaiting' && folder !== 'topics';
  const inFolder = (row: InboxMessage): boolean =>
    folder === 'starred'
      ? Boolean(row.starred)
      : folder === 'flagged'
        ? Boolean(row.flagged)
        : classOf(row) === FOLDER_CLASS[folder];
  const visible = all.filter(inFolder);
  const allReminders = insights.data?.reminders ?? [];
  const reminders = allReminders.filter((reminder) => inAccount(reminder.accountId));
  const topics = (insights.data?.topics ?? []).filter((topic) => inAccount(topic.accountId));
  /** The number on a mailbox pill: unread messages of the folder, or the replies that mailbox is waiting for. */
  const unreadOf = (accountId?: string): number =>
    folder === 'awaiting'
      ? allReminders.filter((reminder) => !accountId || reminder.accountId === accountId).length
      : visible.filter((row) => row.unread && (!accountId || row.accountId === accountId)).length;
  const rows = visible.filter(inMailbox);
  const inboxUnread = all.filter((row) => classOf(row) === 'main' && row.unread && inMailbox(row)).length;
  const routineCount = all.filter((row) => classOf(row) === 'routine' && inMailbox(row)).length;
  const adCount = all.filter((row) => row.isAd && inMailbox(row)).length;
  const starredCount = all.filter((row) => row.starred && inMailbox(row)).length;
  const flaggedCount = all.filter((row) => row.flagged && inMailbox(row)).length;
  /** The open message as currently classified (a correction may have moved it). */
  const readingNow = reading ? (all.find((row) => row.key === reading.key) ?? reading) : null;
  const readingIsAd = readingNow?.isAd ?? false;
  const since = newSince ? Date.parse(newSince) : null;
  const failing = accounts.filter((account) => account.error);

  const today = dayKey(new Date().toISOString());
  const yesterday = dayKey(new Date(Date.now() - 86_400_000).toISOString());
  const dayTitle = (key: string, iso: string): string =>
    key === today
      ? t('update.inbox.today')
      : key === yesterday
        ? t('update.inbox.yesterday')
        : new Date(iso).toLocaleDateString([], { month: 'long', day: 'numeric', weekday: 'short' });
  const groups: Array<{ key: string; title: string; rows: InboxMessage[] }> = [];
  for (const row of rows) {
    const key = dayKey(row.receivedAt);
    const last = groups.at(-1);
    if (last?.key === key) last.rows.push(row);
    else groups.push({ key, title: dayTitle(key, row.receivedAt), rows: [row] });
  }

  /** Opens the message a reminder is about; one that has left the list (archived, too old) only says so. */
  const openReminder = (reminder: InboxReminder): void => {
    const row = all.find((item) => item.key === reminder.key);
    if (row) openRow(row);
    else Message.warning(t('update.inbox.awaitingGone'));
  };
  const senderName = (from: string): string => splitSender(from).name;

  const pill = (id: string, label: React.ReactNode, count: number, mark?: InboxProvider): React.ReactElement => (
    <div
      key={id}
      role='button'
      tabIndex={0}
      className={classNames(styles.accountPill, !mark && styles.allPill, filter === id && styles.accountPillActive)}
      onClick={() => setFilter(id)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          setFilter(id);
        }
      }}
      data-testid={'inbox-filter-' + id}
    >
      {mark && <ProviderMark provider={mark} />}
      {label}
      {count > 0 && <span className={styles.pillCount}>{count}</span>}
    </div>
  );

  return (
    // No preview panel here: local file links in AI replies download instead.
    <LocalFileLinkModeContext.Provider value='download'>
      <div className={styles.page} data-testid='workbarn-inbox'>
        <div className={styles.header}>
          <SettingsPageHeader
            sticky={false}
            title={t('update.inbox.title')}
            description={t('update.inbox.description')}
            actions={
              <div className='flex items-center gap-16px'>
                <Button
                  icon={<People />}
                  status={failing.length > 0 ? 'warning' : 'default'}
                  onClick={() => setAccountsOpen(true)}
                  data-testid='inbox-accounts'
                >
                  {t('update.inbox.accounts')}
                </Button>
                <Button
                  icon={<Browser />}
                  type={browserOpen ? 'primary' : 'secondary'}
                  onClick={() => setBrowserOpen((value) => !value)}
                  data-testid='inbox-browser-toggle'
                >
                  {t('update.inbox.browser')}
                </Button>
                <Button
                  icon={<Refresh />}
                  loading={refreshing || Boolean(data?.checking)}
                  onClick={() => void refresh()}
                  data-testid='inbox-refresh'
                >
                  {t('update.inbox.refresh')}
                </Button>
              </div>
            }
          />
        </div>
        <AccountsDialog
          visible={accountsOpen}
          accounts={accounts}
          signingIn={signingIn}
          onClose={() => setAccountsOpen(false)}
          onSignIn={(account) => void signIn(account)}
          onAdd={addAccount}
        />
        <div className={classNames(styles.body, styles.bodyRow)}>
          <div className={styles.bodyMain}>
            {reading ? (
              <div className={styles.contentWide}>
                <MailReader
                  key={reading.key}
                  row={reading}
                  sourceLabel={[PROVIDER_LABEL[reading.provider], accountOf.get(reading.accountId)?.email]
                    .filter(Boolean)
                    .join(' · ')}
                  onBack={() => setReading(null)}
                  isAd={readingIsAd}
                  onSetAd={(ad) => void setAd(reading, ad)}
                  topicId={readingNow?.topicId}
                  onOpenTopic={(id) => {
                    setTopicView({ id, from: reading });
                    setReading(null);
                  }}
                />
              </div>
            ) : (
              <div className={styles.contentWide}>
                <div className={styles.reader}>
                  <div className={styles.readerGrid} style={pane.gridStyle}>
                    <div className={styles.listColumn} data-testid='inbox-list-column'>
                      <div className={styles.content}>
                        {topicView ? (
                          <TopicDetail
                            key={topicView.id}
                            id={topicView.id}
                            summary={insights.data?.topics.find((topic) => topic.id === topicView.id)}
                            rows={all}
                            senderName={senderName}
                            onBack={() => {
                              setTopicView(null);
                              setFolder('topics');
                            }}
                            onBackToMail={
                              topicView.from
                                ? () => {
                                    setReading(topicView.from);
                                    setTopicView(null);
                                  }
                                : undefined
                            }
                            onOpenMessage={openRow}
                          />
                        ) : (
                          <>
                            {accounts.length > 0 && (
                              <Radio.Group
                                type='button'
                                className={styles.folders}
                                value={folder}
                                onChange={(value: Folder) => setFolder(value)}
                                data-testid='inbox-folder'
                              >
                                <Radio value='inbox' data-testid='inbox-folder-inbox'>
                                  {t('update.inbox.inboxFolder')}
                                  {inboxUnread > 0 && <span className={styles.folderCount}>{inboxUnread}</span>}
                                </Radio>
                                <Radio value='awaiting' data-testid='inbox-folder-awaiting'>
                                  {t('update.inbox.awaitingFolder')}
                                  {reminders.length > 0 && (
                                    <span className={classNames(styles.folderCount, styles.folderCountAlert)}>
                                      {reminders.length}
                                    </span>
                                  )}
                                </Radio>
                                <Radio value='topics' data-testid='inbox-folder-topics'>
                                  {t('update.inbox.topicsFolder')}
                                </Radio>
                                <Radio value='routine' data-testid='inbox-folder-routine'>
                                  {t('update.inbox.routineFolder')}
                                  {routineCount > 0 && <span className={styles.folderCount}>{routineCount}</span>}
                                </Radio>
                                <Radio value='starred' data-testid='inbox-folder-starred'>
                                  {t('update.inbox.starredFolder')}
                                  {starredCount > 0 && <span className={styles.folderCount}>{starredCount}</span>}
                                </Radio>
                                <Radio value='flagged' data-testid='inbox-folder-flagged'>
                                  {t('update.inbox.flaggedFolder')}
                                  {flaggedCount > 0 && <span className={styles.folderCount}>{flaggedCount}</span>}
                                </Radio>
                                <Radio value='ads' data-testid='inbox-folder-ads'>
                                  {t('update.inbox.adsFolder')}
                                  {adCount > 0 && <span className={styles.folderCount}>{adCount}</span>}
                                </Radio>
                              </Radio.Group>
                            )}
                            {accounts.length > 0 && (
                              <div className={styles.accounts}>
                                {pill(ALL, t('update.inbox.all'), unreadOf())}
                                {accounts.map((account) =>
                                  pill(
                                    account.id,
                                    <>
                                      <span className={styles.pillProvider}>{PROVIDER_LABEL[account.provider]}</span>
                                      <span className={styles.pillEmail}>{account.email}</span>
                                    </>,
                                    unreadOf(account.id),
                                    account.provider
                                  )
                                )}
                              </div>
                            )}
                            {failing.map((account) => (
                              <Alert
                                key={account.id}
                                type='warning'
                                className='mb-12px'
                                content={
                                  isInboxServiceUnavailable(account.error)
                                    ? t('update.inbox.serviceUnavailable', { email: account.email })
                                    : t('update.inbox.accountFailed', { email: account.email, reason: account.error })
                                }
                                action={
                                  !isInboxServiceUnavailable(account.error) ? (
                                    <Button
                                      size='mini'
                                      type='primary'
                                      loading={signingIn === account.id}
                                      onClick={() => void signIn(account)}
                                      data-testid='inbox-sign-in'
                                    >
                                      {t(
                                        account.provider === 'whatsapp'
                                          ? 'update.inbox.signInWhatsApp'
                                          : 'update.inbox.signInAgain'
                                      )}
                                    </Button>
                                  ) : undefined
                                }
                              />
                            ))}
                            {folder === 'ads' && (
                              <div className={styles.adsNote} data-testid='inbox-ads-note'>
                                {t('update.inbox.adsHint')}
                              </div>
                            )}
                            {folder === 'routine' && (
                              <div className={styles.adsNote} data-testid='inbox-routine-note'>
                                {t('update.inbox.routineHint')}
                              </div>
                            )}
                            {folder === 'awaiting' && (
                              <div className={styles.adsNote}>{t('update.inbox.awaitingHint')}</div>
                            )}
                            {folder === 'topics' && (
                              <div className={styles.adsNote}>{t('update.inbox.topicsHint')}</div>
                            )}
                            {isLoading && <Spin className='w-full py-32px' />}
                            {data && accounts.length === 0 && !data.checking && (
                              <Empty description={t('update.inbox.noAccounts')} data-testid='inbox-no-accounts' />
                            )}
                            {data && accounts.length > 0 && listing && rows.length === 0 && (
                              <Empty description={t('update.inbox.empty')} />
                            )}
                            {!listing && insights.isLoading && <Spin className='w-full py-32px' />}
                            {!listing && Boolean(insights.error) && !insights.data && (
                              <Alert
                                type='error'
                                content={t('update.inbox.insightsFailed', {
                                  reason:
                                    insights.error instanceof Error ? insights.error.message : String(insights.error),
                                })}
                              />
                            )}
                            {folder === 'awaiting' && insights.data && (
                              <ReminderList
                                reminders={reminders}
                                renderMark={(provider) => <ProviderMark provider={provider} large />}
                                senderName={senderName}
                                onOpen={openReminder}
                                onDismiss={insights.dismiss}
                              />
                            )}
                            {folder === 'topics' && insights.data && (
                              <>
                                <BackfillBar state={insights.data.backfill} onOp={insights.backfill} />
                                <TopicList
                                  topics={topics}
                                  onOpen={(topic) => setTopicView({ id: topic.id, from: null })}
                                />
                              </>
                            )}
                            {groups.map((group) => (
                              <section key={group.key}>
                                <div className={styles.dayTitle}>{group.title}</div>
                                <div className={styles.list}>
                                  {group.rows.map((row) => (
                                    <MessageCard
                                      key={row.key}
                                      row={row}
                                      account={accountOf.get(row.accountId)}
                                      isNew={since !== null && !row.isAd && Date.parse(row.receivedAt) > since}
                                      onOpen={openRow}
                                      onAction={(target, action) => void act(target, action)}
                                      onSetAd={(target, ad) => void setAd(target, ad)}
                                    />
                                  ))}
                                </div>
                              </section>
                            ))}
                            {accounts.length > 0 && <div className={styles.footer}>{t('update.inbox.footer')}</div>}
                          </>
                        )}
                      </div>
                    </div>
                    <div className={styles.sideColumn} data-testid='inbox-side-column'>
                      {pane.handle}
                      <div className={styles.aiPane}>
                        <div className={styles.paneTitle}>{t('update.inbox.assistantTitle')}</div>
                        <InboxAssistant
                          accounts={accounts}
                          messages={all}
                          show={
                            asked?.inboxConversation ? { root: asked.inboxConversation, at: location.key } : undefined
                          }
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
          {browserEngine === 'legacy' && (
            <AgentBrowserPanel
              open={browserOpen}
              onClose={() => setBrowserOpen(false)}
              className={styles.browserPane}
            />
          )}
          {browserEngine === 'native' && browserOpen && (
            <div className={styles.browserColumn} style={browserPane.columnStyle} data-testid='inbox-browser-column'>
              {browserPane.handle}
              <BrowserPanel
                groupId={browserGroup}
                onClose={() => setBrowserOpen(false)}
                className={styles.browserPane}
              />
            </div>
          )}
        </div>
      </div>
    </LocalFileLinkModeContext.Provider>
  );
}
