import fs from 'node:fs';
import path from 'node:path';
import { isInboxServiceUnavailable } from '@/common/platformTypes';
import type {
  InboxAccount,
  InboxAction,
  InboxCategory,
  InboxDraft,
  InboxMessage,
  InboxMessageDetail,
  InboxProvider,
  InboxSendResult,
  InboxState,
} from '@/common/platformTypes';
import { imageDataUri, inlineTeamsImages, parseTeamsChats, teamsAccountId, teamsTranscript } from './chats/teamsChats';
import { isWhatsAppConnection, parseWhatsAppChats, whatsappTranscript } from './chats/whatsappChats';
import { teamsChatFacts, whatsappChatFacts, type ChatFact } from './inbox/chatFacts';
import {
  hasOwnOutlookAuth,
  isEmail,
  loginCommand,
  loginFailure,
  MAIL_ACCOUNT_KINDS,
  normalizeEmail,
  type MailAccountKind,
  type NewConnection,
} from './inbox/mailAccounts';
import { connectStdio, createMcpPool } from './inbox/mcpPool';

/** How often the inboxes are checked while Workbarn runs; overlapping checks share one run (see `check`). */
export const CHECK_MS = 30_000;
/** Newest inbox messages read per mailbox and check. */
const PAGE = 20;
/**
 * Newest messages read on an Outlook mailbox's first check after a start: brings back mail that is still in the inbox
 * but no longer in the list, and notices what was moved or deleted meanwhile over a longer stretch.
 */
const FIRST_PAGE = 50;
/**
 * Mail and advertising kept for the page, for each mailbox by itself: a busy mailbox never pushes a quiet one's mail
 * out, and advertising never displaces mail. Chats are not counted: they are one row each and all are kept.
 */
const KEEP_MAIL = 150;
const KEEP_ADS = 75;
/** Teams chats read per page (Graph's maximum) and pages read in a full pass. */
export const CHAT_PAGE = 50;
export const CHAT_PAGES = 3;
/** WhatsApp chats read per check (the bridge's maximum). */
export const WHATSAPP_CHATS = 100;
/**
 * How often all of an account's chats are read; checks in between read only the newest page (chats with new
 * messages always come first) and keep the rest. A full pass also drops chats that no longer exist.
 */
export const CHAT_FULL_MS = 10 * 60_000;
/** Ids remembered per mailbox to tell new mail from mail already seen. */
const KNOWN = 500;
const CALL_TIMEOUT_MS = 120_000;

/** A stdio MCP connection as Workbarn's backend stores it. */
export type MailConnection = { name: string; command: string; args: string[]; env: Record<string, string> };
export type Mailbox = { id: string; provider: InboxProvider; email: string; connection: MailConnection };

type Stored = {
  seenAt: string | null;
  accounts: InboxAccount[];
  messages: InboxMessage[];
  known: Record<string, string[]>;
  /** The user's corrections by sender address: true = always an ad, false = never an ad. */
  adRules: Record<string, boolean>;
  /** Marks kept here where the source has no equivalent (see `applyAction`), by message key. */
  marks: Record<string, Mark>;
};

/** One listing of a mailbox. */
type Listing = { rows: InboxMessage[]; complete: boolean };

/** `read` / `unread`: the Teams message version the user marked. */
type Mark = { starred?: boolean; flagged?: boolean; read?: string; unread?: string };

type Deps = {
  /** Workbarn's own MCP connections (backend `GET /api/mcp/servers`). */
  connections: () => Promise<MailConnection[]>;
  /** Calls one read-only tool on a connection and returns its text output. */
  callTool: (connection: MailConnection, tool: string, args: Record<string, unknown>) => Promise<string>;
  /** Tells the user about new mail (system notification). */
  notify: (count: number, first: InboxMessage) => void;
  /** Runs a connector's own sign-in (Gmail opens Google in the browser); resolves when it has saved the sign-in. */
  login?: (connection: MailConnection) => Promise<void>;
  /** Adds and changes mailbox connections in Workbarn's backend (the Messages page's Accounts dialog). */
  admin?: ConnectionAdmin;
  now: () => Date;
  /** Delay before the single retry of a transient inbox listing failure. */
  wait?: (milliseconds: number) => Promise<void>;
  /** Adds what other modules know about a row (its topic, an open reply reminder) before the list is shown. */
  annotate?: (rows: InboxMessage[]) => InboxMessage[];
  /** Mail and chat messages that arrived since the last check (ads left out). */
  onFresh?: (rows: InboxMessage[]) => void;
  /** Keys of mail that left the inbox: archived, deleted or moved, here or in the mail service itself. */
  onLeft?: (keys: string[]) => void;
  /**
   * After each check, read the newest mail and the chats with new messages ahead of time (see `prefetch`), so opening
   * them shows them at once.
   */
  prefetch?: boolean;
};

/** What adding a mailbox or moving an Outlook sign-in into its own folder needs from Workbarn's backend. */
export type ConnectionAdmin = {
  /** The connection for a new mailbox (see `buildMailConnection`), next to the connections that exist. */
  build: (kind: MailAccountKind, email: string, existing: MailConnection[]) => NewConnection;
  /** Saves a new connection and returns it as the backend lists it. */
  create: (item: NewConnection) => Promise<MailConnection>;
  /** Removes a connection (a new mailbox whose first sign-in failed) and the sign-in files made for it. */
  remove: (connection: MailConnection) => Promise<void>;
  /** Replaces a connection's environment and returns the updated connection. */
  setEnv: (connection: MailConnection, env: Record<string, string>) => Promise<MailConnection>;
  /** Environment that gives an Outlook mailbox its own sign-in folder. */
  outlookEnv: (email: string) => Record<string, string>;
};

/** Whether the mailbox owner answered a mail: yes, not yet, or the mail itself is gone. */
export type ReplyState = 'replied' | 'open' | 'gone';
/** Mail listed per page of the first scan. */
export const HISTORY_PAGE = 25;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 300);
const iso = (value: string): string => {
  const time = Date.parse(value);
  return Number.isNaN(time) ? new Date(0).toISOString() : new Date(time).toISOString();
};
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** Gmail snippets arrive HTML-escaped (e.g. `Editors&#39; Picks`). */
export const decodeEntities = (value: string): string =>
  value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const point = code[1].toLowerCase() === 'x' ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
const after = (args: string[], flag: string): string => {
  const index = args.indexOf(flag);
  return index >= 0 ? (args[index + 1] ?? '') : '';
};

/**
 * Which of Workbarn's MCP connections are mailboxes: the Gmail connector (`gmail-mcp/server.mjs --account`) and
 * the Microsoft 365 connector (`ms-365-mcp-server --expected-username`, also when wrapped by mail-guard). A Microsoft
 * connection started with the `teams` preset also lists its Teams chats, as a separate account `<name>#teams`. The
 * WhatsApp connector (`whatsapp-mcp/server.mjs`) lists the linked phone's chats.
 */
export function findMailboxes(connections: MailConnection[]): Mailbox[] {
  const boxes: Mailbox[] = [];
  for (const connection of connections) {
    const joined = connection.args.join(' ').replaceAll('\\', '/');
    if (isWhatsAppConnection(connection.args)) {
      const label = after(connection.args, '--account') || 'WhatsApp';
      boxes.push({ id: connection.name, provider: 'whatsapp', email: label, connection });
    } else if (/gmail-mcp\/server\.mjs/.test(joined) && after(connection.args, '--account')) {
      boxes.push({ id: connection.name, provider: 'gmail', email: after(connection.args, '--account'), connection });
    } else if (/ms-365-mcp-server/.test(joined) && after(connection.args, '--expected-username')) {
      const email = after(connection.args, '--expected-username');
      boxes.push({ id: connection.name, provider: 'outlook', email, connection });
      if (after(connection.args, '--preset').split(',').includes('teams'))
        boxes.push({ id: teamsAccountId(connection.name), provider: 'teams', email, connection });
    }
  }
  return boxes;
}

/** Services whose mail is notifications about the user's own work or accounts, not marketing. */
const NOTICE_DOMAINS =
  /(^|\.)(github\.com|gitlab\.com|bitbucket\.org|atlassian\.net|slack\.com|teams\.microsoft\.com|accountprotection\.microsoft\.com|accounts\.google\.com)$/i;
/** Subjects of receipts, orders, deliveries, bills, security notices and work items. */
const NOTICE_SUBJECT =
  /\b(receipts?|invoices?|orders?|shipped|shipping|shipment|delivered|delivery|out for delivery|tracking|statements?|payments?|paid|transactions?|refunds?|returns?|bills?|billing|security|password|verif(y|ication)|sign[- ]?in|login|2fa|one[- ]time|alerts?|reservations?|bookings?|itinerary|appointments?|wait ?list|mychart|policy|disclosures?|executed|pull request|merged|PR #\d+|issue #\d+)\b|(^|\]\s*)(re|fw|fwd)\s*:|\[[\w.-]+\/[\w.-]+\]|订单|发票|付款|支付|账单|退款|退货|物流|快递|发货|验证码|安全|登录|预约|预订/i;
/** Sending hosts that marketing platforms use (`emails.shop.com`, `news.paypal.com`, `em1.turbotax.intuit.com`). */
const MARKETING_HOST =
  /^(e|em\d*|eml|email|emails|mail|mailer|m|mc\d*|news|newsletters?|marketing|promo|promos|offers?|deals|info\d*|messages|rs\.email|go|hello)\.[^.]+\.[a-z.]+$/i;
/** Subjects of offers, sales, rewards, webinars and job feeds. */
const MARKETING_SUBJECT =
  /\b(\d+\s?% (off|cash ?back)|cash ?back|deals?|sale|flash sale|(special|exclusive|bonus|limited) offers?|save up to|price drop|discount|coupon|promo(tion)?|webinar|newsletter|rewards?|free trial|limited time|don'?t miss|new arrivals|is hiring|new roles|job alert|jobs? you may|job notifications?)\b|优惠|促销|折扣|返现|限时|特价|大促/i;

/**
 * Someone asks for a decision through a system's mail ("X has requested access to ...", "approval needed"). Only the
 * user can answer it, so it belongs in the inbox proper although a machine sent it.
 */
const REQUEST_SUBJECT =
  /\b(has )?request(ed|s|ing) (access|approval|permission|more|to join|your (approval|review|signature))\b|\baccess request\b|\b(approval|signature) (needed|required|requested)\b|\b(awaiting|waiting for|needs) your (approval|review|signature)\b|\bwants to (share|join|access)\b|请求(访问|批准|审批|权限)|申请(访问|权限|加入)|待(您|你)?(审批|批准)/i;

const domainOf = (address: string): string => (replyAddress(address).split('@')[1] ?? '').toLowerCase();

/**
 * Mail about the user's own orders, accounts or work, which must stay in the inbox even when sent in bulk. Mail from
 * the user's own organisation (the receiving mailbox's domain) is never an ad.
 */
export function looksLikeNotice(from: string, subject: string, mailbox = ''): boolean {
  const domain = domainOf(from);
  const own = domainOf(mailbox);
  if (own && domain === own && !/^(gmail|outlook|hotmail|live|yahoo|icloud|qq|163)\./.test(own)) return true;
  if (NOTICE_DOMAINS.test(domain)) return true;
  // Plain sales wording ("price drop alert", "cash back offer") is not an account notice.
  return !MARKETING_SUBJECT.test(subject) && NOTICE_SUBJECT.test(subject);
}

/** Marketing by the sending host or the subject, for mail the provider did not flag. */
export const looksLikeMarketing = (from: string, subject: string): boolean =>
  MARKETING_HOST.test(domainOf(from)) || MARKETING_SUBJECT.test(subject);

/** A request for the user's decision; the wording in marketing mail does not count. */
export const asksForDecision = (from: string, subject: string): boolean =>
  REQUEST_SUBJECT.test(subject) && !looksLikeMarketing(from, subject);

/**
 * Ad check: the provider's own promotions/other classification, an unsubscribe header or marketing signs; a notice
 * about the user's own orders, accounts or work, or a request for a decision, never is.
 */
export const classifyAd = (flagged: boolean, from: string, subject: string, mailbox = ''): boolean =>
  !looksLikeNotice(from, subject, mailbox) &&
  !asksForDecision(from, subject) &&
  (flagged || looksLikeMarketing(from, subject));

/** Sender address used for the user's ad corrections. */
export const senderKey = (from: string): string => replyAddress(from).toLowerCase();

/** Mailboxes nobody reads replies to, and the ones that send orders, bills and alerts. */
const AUTOMATED_SENDER =
  /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|noreply[\w.+-]*|[\w.+-]*no[-_.]?reply|notifications?|notify|alerts?|mailer[-_.]?daemon|postmaster|bounces?|billing|receipts?|invoices?|orders?|shipping|shipment|tracking|statements?|account[-_.]?security|security|calendar[-_.]?notification|auto[-_.]?confirm|confirmations?|updates?)([+-][\w.+-]*)?$/i;
/**
 * Subjects that are unmistakably machine-made: codes, order and delivery status, bills, sign-in and security notices,
 * calendar responses, automatic replies and bounces. Deliberately narrower than NOTICE_SUBJECT: a person writing
 * about an invoice or a delivery is not routine.
 */
const ROUTINE_SUBJECT =
  /\b(verification code|security code|one[- ]time (pass)?code|otp|2fa|your (order|receipt|invoice|statement|bill|payment|package|parcel|shipment|delivery|booking|reservation|itinerary|appointment|subscription|refund)|order (confirmation|confirmed|#\s?\w+|number)|has (shipped|been (shipped|delivered))|out for delivery|delivery (update|notification|status)|payment (received|confirmation|successful|reminder|due|failed|declined)|password (reset|changed)|reset your password|new sign[- ]?in|sign[- ]?in (attempt|alert)|new login|security alert|unusual activity|automatic reply|auto[- ]?reply|out of office|undeliverable|delivery status notification|pull request|PR #\d+|issue #\d+)\b|^\s*(accepted|declined|tentative(ly accepted)?|cancell?ed( event)?|invitation|updated invitation|meeting forward notification)\s*:|\[[\w.-]+\/[\w.-]+\]|验证码|校验码|动态码|您的订单|订单已|已发货|已签收|派送|物流通知|账单|对账单|还款|扣款|支付成功|付款成功|退款成功|登录提醒|安全提醒|自动回复/i;
const REPLY_PREFIX = /^\s*(re|fw|fwd|aw|sv|答复|回复|转发)\s*[:：]/i;
/** Free mail services: a shared domain there does not make two people colleagues. */
const PUBLIC_MAIL = /^(gmail|outlook|hotmail|live|yahoo|icloud|qq|163)\./;
const sameOrganisation = (from: string, mailbox: string): boolean => {
  const own = domainOf(mailbox);
  return Boolean(own) && domainOf(from) === own && !PUBLIC_MAIL.test(own);
};

/**
 * Day-to-day machine mail: by the service it comes from, the kind of sender address or an unmistakable subject (a
 * person's reply under such a subject is not routine).
 */
export function looksRoutine(from: string, subject: string): boolean {
  const local = replyAddress(from).split('@')[0] ?? '';
  if (NOTICE_DOMAINS.test(domainOf(from)) || AUTOMATED_SENDER.test(local)) return true;
  return ROUTINE_SUBJECT.test(subject) && !REPLY_PREFIX.test(subject);
}

/**
 * The class of a mail by rules alone (no model): `ad` as `classifyAd` says; `routine` for orders, bills, deliveries,
 * system and security notices, calendar responses and codes; `main` for requests for a decision and everything else.
 * `flagged` is the mail service's own bulk mark: bulk mail that is kept out of the ads because it is a notice is
 * routine, unless it is a reply or comes from the user's own organisation.
 */
export function classifyCategory(flagged: boolean, from: string, subject: string, mailbox = ''): InboxCategory {
  if (classifyAd(flagged, from, subject, mailbox)) return 'ad';
  if (asksForDecision(from, subject)) return 'main';
  if (looksRoutine(from, subject)) return 'routine';
  if (flagged && !REPLY_PREFIX.test(subject) && !sameOrganisation(from, mailbox)) return 'routine';
  return 'main';
}

/** A subject without its reply / forward prefixes, to tell whether two mails belong to the same exchange. */
export const subjectKey = (subject: string): string =>
  subject
    .replace(/^\s*((re|fw|fwd|aw|sv|答复|回复|转发)\s*[:：]\s*)+/gi, '')
    .trim()
    .toLowerCase();

const SUBJECT_FILLER = new Set(['and', 'are', 'for', 'from', 'our', 'the', 'this', 'with', 'you', 'your']);
/** The words that say what a subject is about; Chinese, written without spaces, counts by pairs of characters. */
const subjectWords = (subject: string): Set<string> => {
  const words = new Set<string>();
  for (const part of subjectKey(subject).match(/\p{Script=Han}+|[^\P{L}\p{Script=Han}]+|\p{N}+/gu) ?? []) {
    if (/\p{Script=Han}/u.test(part)) for (let i = 0; i + 1 < part.length; i++) words.add(part.slice(i, i + 2));
    else if (part.length >= 3 && !SUBJECT_FILLER.has(part)) words.add(part);
  }
  return words;
};

/**
 * Whether two subjects are about the same thing: equal without their prefixes, or sharing at least three words that
 * make up 60 % of the shorter one (an answer sent as a new mail, with a slightly different subject).
 */
export function sameMatter(one: string, other: string): boolean {
  if (subjectKey(one) === subjectKey(other)) return true;
  const a = subjectWords(one);
  const b = subjectWords(other);
  const shared = [...a].filter((word) => b.has(word)).length;
  return shared >= 3 && shared >= 0.6 * Math.min(a.size, b.size);
}

/** Rows of `gmail_search` (blocks of `id:` / `date:` / `from:` / `subject:` / `snippet:` lines). */
export function parseGmailSearch(
  output: string,
  box: Mailbox,
  unreadIds: Set<string>,
  adIds: Set<string> = new Set(),
  starredIds: Set<string> = new Set()
): InboxMessage[] {
  const rows: InboxMessage[] = [];
  for (const block of output.split(/\n\s*\n/)) {
    const field = (name: string): string => block.match(new RegExp(`^${name}: ?(.*)$`, 'm'))?.[1]?.trim() ?? '';
    const id = field('id');
    if (!id) continue;
    const from = decodeEntities(field('from'));
    const subject = decodeEntities(field('subject'));
    const flagged = adIds.has(id) || field('bulk') === 'yes';
    rows.push({
      key: `${box.id}:${id}`,
      accountId: box.id,
      provider: 'gmail',
      from,
      subject,
      preview: decodeEntities(field('snippet')),
      receivedAt: iso(field('date')),
      unread: unreadIds.has(id),
      // Gmail's Promotions / Social tabs, or bulk mail with an unsubscribe link (`bulk: yes` from the connector),
      // unless it is a receipt, delivery, security or work notice.
      isAd: classifyAd(flagged, from, subject, box.email),
      link: `https://mail.google.com/mail/u/${encodeURIComponent(box.email)}/#all/${encodeURIComponent(id)}`,
      starred: starredIds.has(id),
      category: classifyCategory(flagged, from, subject, box.email),
    });
  }
  return rows;
}

/** Ids in a `gmail_search` result, for the separate unread and ad queries. */
export const gmailIds = (output: string): Set<string> =>
  new Set([...output.matchAll(/^id: ?(\S+)/gm)].map((match) => match[1]));

/** Rows of Microsoft Graph `list-mail-folder-messages` (`{ value: [...] }`). */
export function parseOutlookMessages(output: string, box: Mailbox): InboxMessage[] {
  const value = record(JSON.parse(output)).value;
  if (!Array.isArray(value)) throw new Error('Outlook returned no message list.');
  return value.map((item) => {
    const row = record(item);
    const sender = record(record(row.from).emailAddress);
    const name = text(sender.name);
    const address = text(sender.address);
    const headers = Array.isArray(row.internetMessageHeaders) ? row.internetMessageHeaders : [];
    // Outlook's own "Other" inbox, or bulk mail that offers an unsubscribe link (newsletters and marketing).
    const bulk = headers.some((header) => /^list-unsubscribe$/i.test(text(record(header).name)));
    const from = name && address && name !== address ? `${name} <${address}>` : name || address;
    const subject = decodeEntities(text(row.subject));
    const flagged = row.inferenceClassification === 'other' || bulk;
    return {
      key: `${box.id}:${text(row.id)}`,
      accountId: box.id,
      provider: 'outlook' as const,
      from,
      subject,
      preview: decodeEntities(text(row.bodyPreview)),
      receivedAt: iso(text(row.receivedDateTime)),
      unread: row.isRead === false,
      isAd: classifyAd(flagged, from, subject, box.email),
      link: text(row.webLink) || null,
      flagged: record(row.flag).flagStatus === 'flagged',
      category: classifyCategory(flagged, from, subject, box.email),
    };
  });
}

/** The `@odata.nextLink` of a Graph list result, for the next page (undefined when this was the last page). */
export function nextPageLink(output: string): string | undefined {
  try {
    const link = (JSON.parse(output) as Record<string, unknown>)['@odata.nextLink'];
    return typeof link === 'string' && link ? link : undefined;
  } catch {
    return undefined;
  }
}

/** Recent messages of a Teams or WhatsApp chat shown in the reader and given to the AI. */
const TEAMS_MESSAGES = 30;
/** Chat transcripts kept in memory while Workbarn runs (most recently opened first to stay). */
const MAX_CACHED_CHATS = 100;
/** Size of those transcripts with their inline images (characters, ~200 MB). */
const MAX_CACHED_CHAT_CHARS = 200 * 1024 * 1024;
/** Size of the Teams chat images kept in memory while Workbarn runs (characters of their data URIs, ~100 MB). */
const MAX_CACHED_IMAGE_CHARS = 100 * 1024 * 1024;

/** Mail kept in memory while Workbarn runs (a mail never changes; most recently read stay). */
const MAX_CACHED_MAILS = 300;
/** Size of that mail with its formatted bodies (characters, ~60 MB). */
const MAX_CACHED_MAIL_CHARS = 60 * 1024 * 1024;
/** Newest mail read ahead after each check (ads left out). */
export const PREFETCH_MAILS = 30;
/** Newest chats read ahead after each check, when they have a message newer than the one read. */
export const PREFETCH_CHATS = 10;
/** Reads running at once while reading ahead (opening a message is never queued behind them). */
const PREFETCH_PARALLEL = 2;

/** Chat sources: one row per chat, no ads, no archive or delete, read state kept per newest message. */
export const isChatProvider = (provider: InboxProvider): boolean => provider === 'teams' || provider === 'whatsapp';

/** The mail service says the message is not there any more (deleted or moved in Outlook / Gmail, so its id changed). */
export const isGoneError = (error: unknown): boolean =>
  /ErrorItemNotFound|not found in the store|Requested entity was not found|\b404\b.*not ?found/i.test(message(error));

/**
 * Keys of a mailbox's stored rows that have left its inbox: within the time span of the newest page just fetched
 * (or the whole inbox, when that page was not full), a stored row the service did not return was deleted or moved.
 */
export function leftInbox(stored: InboxMessage[], fetched: InboxMessage[], accountId: string, page: number): string[] {
  const returned = new Set(fetched.map((row) => row.key));
  const complete = fetched.length < page;
  const oldest = Math.min(...fetched.map((row) => Date.parse(row.receivedAt)));
  return stored
    .filter(
      (row) =>
        row.accountId === accountId && !returned.has(row.key) && (complete || Date.parse(row.receivedAt) >= oldest)
    )
    .map((row) => row.key);
}

/** Local marks on a row; Teams read state applies only to the message it was set for, so new messages show again. */
function withMarks(row: InboxMessage, mark: Mark | undefined): InboxMessage {
  if (!mark) return row;
  const next = { ...row };
  if (mark.starred !== undefined) next.starred = mark.starred;
  if (mark.flagged !== undefined) next.flagged = mark.flagged;
  if (mark.read !== undefined && mark.read === row.version) next.unread = false;
  if (mark.unread !== undefined && mark.unread === row.version) next.unread = true;
  return next;
}

/**
 * The connection for a send the user made themselves on the Messages page: their click is the approval, so no
 * Windows dialog. Gmail and WhatsApp skip it with `--sent-by-user`; Microsoft's connector is called directly instead
 * of through mail-guard. Agents' connections never get this.
 */
export function userSendConnection(box: Mailbox): MailConnection {
  if (box.provider === 'gmail' || box.provider === 'whatsapp')
    return { ...box.connection, args: [...box.connection.args, '--sent-by-user'] };
  return actionConnection(box);
}

/**
 * The connection for an action the user clicked on a list row. Agents' connections stay as they are: Gmail exposes
 * these tools only with this flag, and Microsoft's are blocked by mail-guard, so this calls the connector behind it.
 */
export function actionConnection(box: Mailbox): MailConnection {
  const { connection } = box;
  if (box.provider === 'gmail') return { ...connection, args: [...connection.args, '--mailbox-actions'] };
  const split = connection.args.indexOf('--');
  if (split < 0 || !connection.args[split + 1]) return connection;
  return { ...connection, command: connection.args[split + 1], args: connection.args.slice(split + 2) };
}

/** Longest body Workbarn asks the connectors for when a message is opened. */
const BODY_CHARS = 20_000;

/** `gmail_read` output: a warning line, `name: value` header lines, then a blank line and the plain-text body. */
export function parseGmailRead(output: string, key: string): InboxMessageDetail {
  const start = output.search(/^from: /m);
  if (start < 0) throw new Error('Gmail returned no message.');
  const rest = output.slice(start);
  const split = rest.search(/\n\s*\n/);
  const head = split < 0 ? rest : rest.slice(0, split);
  const body = split < 0 ? '' : rest.slice(split).replace(/^\s*\n/, '');
  const field = (name: string): string => head.match(new RegExp(`^${name}: ?(.*)$`, 'm'))?.[1]?.trim() ?? '';
  const list = (value: string): string[] =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  return {
    key,
    from: decodeEntities(field('from')),
    to: list(field('to')),
    cc: list(field('cc')),
    subject: decodeEntities(field('subject')),
    receivedAt: iso(field('date')),
    body: body.trimEnd(),
    truncated: false,
  };
}

/** `read-mail-text` output: `[{ from, to[], cc[], subject, received, text, truncated }]`. */
export function parseOutlookRead(output: string, key: string): InboxMessageDetail {
  const parsed: unknown = JSON.parse(output);
  const row = record(Array.isArray(parsed) ? parsed[0] : parsed);
  if (!text(row.id) && !text(row.text) && !text(row.subject)) throw new Error('Outlook returned no message.');
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.map((item) => text(item)).filter(Boolean) : [];
  return {
    key,
    from: text(row.from),
    to: strings(row.to),
    cc: strings(row.cc),
    subject: text(row.subject),
    receivedAt: iso(text(row.received)),
    body: typeof row.text === 'string' ? row.text.trimEnd() : '',
    truncated: row.truncated === true,
  };
}

/** Inline images referenced from HTML as `cid:<id>`, replaced by data URIs so the body is self-contained. */
export type InlineImage = { cid: string; mimeType: string; data: string };
export function embedInline(html: string, images: InlineImage[]): string {
  let result = html;
  for (const image of images) {
    if (!image.cid || !/^image\/[\w.+-]+$/i.test(image.mimeType) || !/^[A-Za-z0-9+/=]+$/.test(image.data)) continue;
    const escaped = image.cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(
      new RegExp(`cid:${escaped}`, 'gi'),
      `data:${image.mimeType.toLowerCase()};base64,${image.data}`
    );
  }
  return result;
}

/** `gmail_read_html` output: `{ html, inline: [{ cid, mimeType, data }] }`. */
export function parseGmailHtml(output: string): string {
  const json = record(JSON.parse(output));
  const inline = Array.isArray(json.inline) ? json.inline.map(record) : [];
  return embedInline(
    text(json.html),
    inline.map((row) => ({ cid: text(row.cid), mimeType: text(row.mimeType), data: text(row.data) }))
  );
}

/** `get-mail-message` (HTML body requested) plus the inline attachments listed with their bytes. */
export function parseOutlookHtml(message: string, attachments: string | null): string {
  const body = record(record(JSON.parse(message)).body);
  if (text(body.contentType).toLowerCase() !== 'html') return '';
  const rows = attachments ? record(JSON.parse(attachments)).value : [];
  const inline = (Array.isArray(rows) ? rows.map(record) : []).map((row) => ({
    cid: text(row.contentId),
    mimeType: text(row.contentType),
    data: text(row.contentBytes),
  }));
  return embedInline(typeof body.content === 'string' ? body.content : '', inline);
}

/** The address to reply to: the angle-bracket part of "Name <address>", or the whole value. */
export const replyAddress = (from: string): string => from.match(/<([^>]+)>/)?.[1]?.trim() ?? from.trim();

/**
 * Plain reply text as HTML. Graph treats Outlook's reply `comment` (and Teams HTML messages) as HTML, where line
 * breaks collapse into spaces and the whole reply lands on one line; this keeps every line and blank line.
 */
export function plainTextToHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r\n?/g, '\n')
    .replace(/(^|\n) +/g, (match: string) => match.replace(/ /g, '&nbsp;'))
    .replace(/\n/g, '<br>');
}

/** Draft id from `gmail_create_draft` ("Draft created (draft_id: …)") or Graph's `createReply` result. */
export function parseDraftId(output: string, provider: InboxProvider): string {
  if (provider === 'gmail') {
    const id = output.match(/draft_id: ?([^)\s]+)/)?.[1];
    if (!id) throw new Error('Gmail did not return a draft id.');
    return id;
  }
  const id = text(record(JSON.parse(output)).id);
  if (!id) throw new Error('Outlook did not return a draft id.');
  return id;
}

/**
 * Collects the newest inbox messages of Workbarn's Gmail and Outlook connections into one list and tells the user
 * about new mail. Checking the inboxes only calls read-only tools; nothing is marked read, moved or deleted. A message
 * body is fetched only when the user opens it, and drafts are saved or sent only on the user's request (sending is
 * confirmed by the connector's Windows dialog). Headers and previews are kept in Workbarn's data folder.
 */
/** A row of the inbox proper: neither advertising nor a routine notice (chat rows have no category). */
const isMain = (row: InboxMessage): boolean => !row.isAd && row.category !== 'routine';

/**
 * Whether a row is something another person sent the user: not the user's own chat message, not mail from one of the
 * user's own mailboxes (`own`, lower case), and not a Teams system event (which has no author).
 */
const isIncoming = (row: InboxMessage, own: ReadonlySet<string>): boolean => {
  if (row.fromMe) return false;
  if (row.provider === 'teams') return row.from !== '';
  return isChatProvider(row.provider) || !own.has(senderKey(row.from));
};
const ownAddresses = (accounts: InboxAccount[]): Set<string> =>
  new Set(accounts.map((account) => account.email.toLowerCase()));

export class MailInboxService {
  /** Called after the list was saved (new mail, a message read or moved here): the desk assistant follows. */
  onSaved: (() => void) | null = null;
  private readonly file: string;
  private readonly deps: Deps;
  private checking: Promise<InboxState> | null = null;
  /** Teams and WhatsApp replies saved for sending (chats have no drafts). */
  private readonly teamsDrafts = new Map<string, { key: string; chatId: string; body: string }>();
  private teamsDraftCount = 0;
  /** Linked WhatsApp phone numbers by account, as last reported by the connector. */
  private readonly phones = new Map<string, string>();
  /** When each chat account was last read in full (see CHAT_FULL_MS). */
  private readonly chatsReadInFull = new Map<string, number>();
  /**
   * Teams and WhatsApp transcripts already read while Workbarn runs, with the chat's newest message at that time:
   * opening a chat again shows them at once and reads it again only when the list shows a newer message. Memory only,
   * so a restart reads everything fresh.
   */
  private readonly chatTranscripts = new Map<
    string,
    { fingerprint: string; detail: InboxMessageDetail; chars: number }
  >();
  private chatTranscriptChars = 0;
  /**
   * Mail already read while Workbarn runs (opened, or read ahead after a check). Memory only: message bodies are
   * never written to disk here, so a restart reads them again (the first check after it reads the newest ahead).
   */
  private readonly mailDetails = new Map<string, { detail: InboxMessageDetail; chars: number }>();
  private mailDetailChars = 0;
  /** Formatted reads in progress, so opening a message being read ahead waits for that read instead of a second one. */
  private readonly reading = new Map<string, Promise<InboxMessageDetail>>();
  private prefetching: Promise<void> | null = null;
  /** Mailboxes listed since the start (see `FIRST_PAGE`). */
  private readonly listedOnce = new Set<string>();
  /** Teams chat images already downloaded while Workbarn runs (they never change). */
  private readonly teamsImages = new Map<string, string>();
  private teamsImageChars = 0;
  /** What the last chat listings said about each chat (two people? who wrote last?), by row key. Memory only. */
  private readonly chatFacts = new Map<string, ChatFact>();
  /** Outlook conversation ids of mails whose reply state was asked, by row key. Memory only. */
  private readonly conversations = new Map<string, string>();

  constructor(stateRoot: string, deps: Deps) {
    this.file = path.join(stateRoot, 'inbox.json');
    this.deps = deps;
  }

  private load(): Stored {
    try {
      const data = record(JSON.parse(fs.readFileSync(this.file, 'utf8')));
      return {
        seenAt: typeof data.seenAt === 'string' ? data.seenAt : null,
        accounts: Array.isArray(data.accounts) ? (data.accounts as InboxAccount[]) : [],
        messages: Array.isArray(data.messages) ? (data.messages as InboxMessage[]) : [],
        known: record(data.known) as Record<string, string[]>,
        adRules: record(data.adRules) as Record<string, boolean>,
        marks: record(data.marks) as Record<string, Mark>,
      };
    } catch {
      return { seenAt: null, accounts: [], messages: [], known: {}, adRules: {}, marks: {} };
    }
  }

  private save(stored: Stored): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = this.file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(stored));
    fs.renameSync(temp, this.file);
    try {
      this.onSaved?.();
    } catch (error) {
      console.warn('[MailInbox] onSaved listener failed:', error);
    }
  }

  /**
   * The ad flag as shown: the user's choice for the sender, else the current rules applied again (so mail stored before
   * a rule changed is filed the same way as new mail).
   */
  private applyRules(rows: InboxMessage[], stored: Stored): InboxMessage[] {
    const mailbox = new Map(stored.accounts.map((account) => [account.id, account.email]));
    return rows.map((source) => {
      const row = withMarks(source, stored.marks[source.key]);
      if (isChatProvider(row.provider)) return row;
      const email = mailbox.get(row.accountId) ?? '';
      const isAd = stored.adRules[senderKey(row.from)] ?? classifyAd(row.isAd, row.from, row.subject, email);
      // Routine as filed when the mail was listed (the mail service's bulk mark is only known then), else by the
      // rules as they are now; the user's "ad / not an ad" choice for the sender always wins.
      const category: InboxCategory = isAd
        ? 'ad'
        : !asksForDecision(row.from, row.subject) && (row.category === 'routine' || looksRoutine(row.from, row.subject))
          ? 'routine'
          : 'main';
      return isAd === row.isAd && category === row.category ? row : { ...row, isAd, category };
    });
  }

  private view(stored: Stored): InboxState {
    const seen = stored.seenAt ? Date.parse(stored.seenAt) : Number.NEGATIVE_INFINITY;
    const ruled = this.applyRules(stored.messages, stored);
    const messages = this.deps.annotate ? this.deps.annotate(ruled) : ruled;
    const own = ownAddresses(stored.accounts);
    return {
      accounts: stored.accounts,
      messages,
      // Routine notices are set aside like ads: they count neither as new nor in the badge.
      newCount: messages.filter((row) => isMain(row) && isIncoming(row, own) && Date.parse(row.receivedAt) > seen)
        .length,
      unreadCount: messages.filter((row) => isMain(row) && row.unread).length,
      seenAt: stored.seenAt,
      checking: this.checking !== null,
    };
  }

  read(): InboxState {
    return this.view(this.load());
  }

  /**
   * Applies what the user chose on a row. Read state, Gmail's star, Outlook's flag, archive and delete change the real
   * mailbox; delete moves to Trash / Deleted Items, so it can be undone there. A star on Outlook or Teams, a flag on
   * Gmail or Teams and read state on Teams have no equivalent Workbarn can set, so they are kept here.
   */
  async applyAction(key: string, action: InboxAction): Promise<InboxState> {
    const { box, id } = this.mailbox(key, findMailboxes(await this.deps.connections()));
    try {
      await this.changeMailbox(box, id, action);
    } catch (error) {
      if (isChatProvider(box.provider) || !isGoneError(error)) throw error;
      // Already deleted or moved in Outlook / Gmail: it simply leaves the list.
      const gone = this.load();
      gone.messages = gone.messages.filter((item) => item.key !== key);
      delete gone.marks[key];
      this.save(gone);
      this.deps.onLeft?.([key]);
      return this.view(gone);
    }
    const stored = this.load();
    const row = stored.messages.find((item) => item.key === key);
    if (action === 'archive' || action === 'delete') {
      stored.messages = stored.messages.filter((item) => item.key !== key);
      delete stored.marks[key];
      this.deps.onLeft?.([key]);
    } else if (row) {
      const mark = { ...stored.marks[key] };
      if (action === 'read' || action === 'unread') {
        row.unread = action === 'unread';
        if (isChatProvider(box.provider)) {
          delete mark.read;
          delete mark.unread;
          mark[action] = row.version ?? '';
        }
      }
      if (action === 'star' || action === 'unstar') {
        row.starred = action === 'star';
        if (box.provider !== 'gmail') mark.starred = action === 'star';
      }
      if (action === 'flag' || action === 'unflag') {
        row.flagged = action === 'flag';
        if (box.provider !== 'outlook') mark.flagged = action === 'flag';
      }
      stored.marks[key] = mark;
    }
    this.save(stored);
    return this.view(stored);
  }

  private async changeMailbox(box: Mailbox, id: string, action: InboxAction): Promise<void> {
    const connection = actionConnection(box);
    if (isChatProvider(box.provider)) {
      if (action === 'archive' || action === 'delete')
        throw new Error(`${box.provider === 'teams' ? 'Teams' : 'WhatsApp'} chats cannot be archived or deleted here.`);
      return;
    }
    if (box.provider === 'gmail') {
      if (action === 'flag' || action === 'unflag') return;
      if (action === 'delete') {
        await this.deps.callTool(connection, 'gmail_trash', { message_id: id });
        return;
      }
      const labels: Record<string, { add_labels?: string[]; remove_labels?: string[] }> = {
        read: { remove_labels: ['UNREAD'] },
        unread: { add_labels: ['UNREAD'] },
        star: { add_labels: ['STARRED'] },
        unstar: { remove_labels: ['STARRED'] },
        archive: { remove_labels: ['INBOX'] },
      };
      await this.deps.callTool(connection, 'gmail_modify', { message_id: id, ...labels[action] });
      return;
    }
    if (action === 'star' || action === 'unstar') return;
    if (action === 'delete') await this.deps.callTool(connection, 'delete-mail-message', { messageId: id });
    else if (action === 'archive')
      await this.deps.callTool(connection, 'move-mail-message', { messageId: id, body: { DestinationId: 'archive' } });
    else if (action === 'read' || action === 'unread')
      await this.deps.callTool(connection, 'update-mail-message', {
        messageId: id,
        body: { isRead: action === 'read' },
      });
    else
      await this.deps.callTool(connection, 'update-mail-message', {
        messageId: id,
        body: { flag: { flagStatus: action === 'flag' ? 'flagged' : 'notFlagged' } },
      });
  }

  /**
   * Signs a mailbox in again (its sign-in expired or was revoked): Gmail and Outlook open their sign-in page in the
   * browser, WhatsApp shows its QR code; a Teams account signs in with its Outlook connection. An Outlook mailbox that
   * still shares the old common sign-in cache is first given its own folder, so this sign-in cannot log another
   * mailbox out. Then checks the mailboxes.
   */
  async reconnect(accountId: string): Promise<InboxState> {
    const box = findMailboxes(await this.deps.connections()).find((item) => item.id === accountId);
    if (!box) throw new Error('This account is no longer connected.');
    if (!this.deps.login) throw new Error('Signing in is not available.');
    let connection = box.connection;
    const admin = this.deps.admin;
    if (admin && (box.provider === 'outlook' || box.provider === 'teams') && !hasOwnOutlookAuth(connection))
      connection = await admin.setEnv(connection, { ...connection.env, ...admin.outlookEnv(box.email) });
    await this.deps.login(connection);
    return this.check();
  }

  /**
   * Adds a mailbox the user typed in: creates its connection, opens its sign-in page and checks the mailboxes. A
   * sign-in that does not finish removes the connection again, so a failed try leaves nothing behind.
   */
  async addAccount(kind: MailAccountKind, rawEmail: string): Promise<InboxState> {
    const admin = this.deps.admin;
    if (!admin || !this.deps.login) throw new Error('Adding accounts is not available.');
    if (!MAIL_ACCOUNT_KINDS.includes(kind)) throw new Error('Unknown account type.');
    const email = normalizeEmail(rawEmail);
    if (!isEmail(email)) throw new Error(`"${rawEmail.trim()}" is not an email address.`);
    const connections = await this.deps.connections();
    const provider: InboxProvider = kind === 'gmail' ? 'gmail' : 'outlook';
    if (findMailboxes(connections).some((box) => box.provider === provider && normalizeEmail(box.email) === email))
      throw new Error(`${email} is already added.`);
    const created = await admin.create(admin.build(kind, email, connections));
    try {
      await this.deps.login(created);
    } catch (error) {
      await admin.remove(created).catch((): undefined => undefined);
      throw error;
    }
    return this.check();
  }

  /** Remembers that mail from the sender of `key` is (or is not) advertising, for this and all later messages. */
  setAdRule(key: string, ad: boolean): InboxState {
    const stored = this.load();
    const row = stored.messages.find((item) => item.key === key);
    if (!row) throw new Error('This message is no longer in the list.');
    const sender = senderKey(row.from);
    if (!sender) throw new Error('This message has no sender address.');
    stored.adRules[sender] = ad;
    this.save(stored);
    return this.view(stored);
  }

  /** The user opened the Messages page: what is listed now is no longer new. */
  markSeen(): InboxState {
    const stored = this.load();
    stored.seenAt = this.deps.now().toISOString();
    this.save(stored);
    return this.view(stored);
  }

  /**
   * The rows of one mailbox. For chats, `complete` says whether every chat was read (so chats missing from the
   * result are gone) or only the newest page (the others are kept as they were).
   */
  private async fetchRows(box: Mailbox): Promise<Listing> {
    if (box.provider === 'whatsapp') {
      const output = await this.deps.callTool(box.connection, 'whatsapp_list_chats', { limit: WHATSAPP_CHATS });
      const { phone, rows } = parseWhatsAppChats(output, box.id);
      for (const [key, fact] of whatsappChatFacts(output, box.id)) this.chatFacts.set(key, fact);
      if (phone) this.phones.set(box.id, phone);
      return { rows, complete: rows.length < WHATSAPP_CHATS };
    }
    if (box.provider === 'teams') {
      const now = this.deps.now().getTime();
      const full = now - (this.chatsReadInFull.get(box.id) ?? Number.NEGATIVE_INFINITY) >= CHAT_FULL_MS;
      const rows: InboxMessage[] = [];
      let skiptoken: string | undefined;
      let complete = false;
      for (let page = 0; page < (full ? CHAT_PAGES : 1); page++) {
        // The newest chats with their last message and members, a page at a time.
        const output = await this.deps.callTool(box.connection, 'list-chats', {
          top: CHAT_PAGE,
          expand: ['lastMessagePreview', 'members'],
          orderby: ['lastMessagePreview/createdDateTime desc'],
          ...(skiptoken ? { skiptoken } : {}),
        });
        rows.push(...parseTeamsChats(output, box.id, box.email));
        for (const [key, fact] of teamsChatFacts(output, box.id, box.email)) this.chatFacts.set(key, fact);
        skiptoken = nextPageLink(output);
        if (!skiptoken) {
          complete = true;
          break;
        }
      }
      if (full) this.chatsReadInFull.set(box.id, now);
      return { rows, complete };
    }
    const page = box.provider === 'outlook' && !this.listedOnce.has(box.id) ? FIRST_PAGE : PAGE;
    const rows = await this.fetchMail(box, page);
    this.listedOnce.add(box.id);
    return { rows, complete: true };
  }

  private async fetchMail(box: Mailbox, page: number): Promise<InboxMessage[]> {
    if (box.provider === 'gmail') {
      const all = await this.deps.callTool(box.connection, 'gmail_search', { query: 'in:inbox', max_results: page });
      const unread = await this.deps.callTool(box.connection, 'gmail_search', {
        query: 'in:inbox is:unread',
        max_results: 25,
      });
      // Gmail's own Promotions and Social tabs mark advertising.
      const ads = await this.deps.callTool(box.connection, 'gmail_search', {
        query: 'in:inbox {category:promotions category:social}',
        max_results: 25,
      });
      const starred = await this.deps.callTool(box.connection, 'gmail_search', {
        query: 'in:inbox is:starred',
        max_results: 25,
      });
      return parseGmailSearch(all, box, gmailIds(unread), gmailIds(ads), gmailIds(starred));
    }
    const output = await this.deps.callTool(box.connection, 'list-mail-folder-messages', {
      mailFolderId: 'inbox',
      top: page,
      orderby: 'receivedDateTime desc',
      // Headers only feed the ad check (List-Unsubscribe); they are not stored.
      select:
        'id,subject,from,receivedDateTime,isRead,bodyPreview,webLink,flag,inferenceClassification,internetMessageHeaders',
    });
    return parseOutlookMessages(output, box);
  }

  /** Checks every mailbox once; concurrent calls share one check. */
  check(): Promise<InboxState> {
    this.checking ??= this.run().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  private async run(): Promise<InboxState> {
    const boxes = findMailboxes(await this.deps.connections());
    const stored = this.load();
    const checkedAt = this.deps.now().toISOString();
    const fresh: InboxMessage[] = [];
    type Result = Omit<Listing, 'rows'> & { box: Mailbox; rows: InboxMessage[] | null; error: string | null };
    const results = await Promise.all(
      boxes.map(async (box): Promise<Result> => {
        try {
          let result: Listing;
          try {
            result = await this.fetchRows(box);
          } catch (error) {
            if (!isInboxServiceUnavailable(message(error))) throw error;
            await (this.deps.wait ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(1000);
            result = await this.fetchRows(box);
          }
          return { box, ...result, error: null };
        } catch (error) {
          return { box, rows: null, complete: false, error: message(error) };
        }
      })
    );
    const byKey = new Map(stored.messages.map((row) => [row.key, row]));
    const accounts: InboxAccount[] = [];
    const left: string[] = [];
    for (const { box, rows, complete, error } of results) {
      // A linked WhatsApp shows its phone number (also while it is briefly unreachable).
      const previous = stored.accounts.find((account) => account.id === box.id)?.email;
      const email =
        box.provider === 'whatsapp'
          ? (this.phones.get(box.id) ?? (error ? previous : undefined) ?? box.email)
          : box.email;
      accounts.push({ id: box.id, provider: box.provider, email, checkedAt, error });
      if (!rows) continue;
      const times = [...byKey.values()]
        .filter((row) => row.accountId === box.id)
        .map((row) => Date.parse(row.receivedAt));
      const newest = times.length ? Math.max(...times) : Number.POSITIVE_INFINITY;
      // Mail deleted or moved in Outlook / Gmail leaves the list too, instead of staying behind (often as unread).
      if (!isChatProvider(box.provider))
        for (const key of leftInbox([...byKey.values()], rows, box.id, PAGE)) {
          byKey.delete(key);
          delete stored.marks[key];
          left.push(key);
        }
      else if (complete) {
        // Every chat was read: a chat that is not there any more was deleted or left.
        const present = new Set(rows.map((row) => row.key));
        for (const [key, row] of byKey)
          if (row.accountId === box.id && !present.has(key)) {
            byKey.delete(key);
            delete stored.marks[key];
          }
      }
      const known = stored.known[box.id];
      const knownIds = new Set(known ?? []);
      // A Teams chat is new again when its newest message changes.
      const seenKey = (row: InboxMessage): string => (row.version ? `${row.key}@${row.version}` : row.key);
      for (const [index, row] of this.applyRules(rows, stored).entries()) {
        // The first check of a mailbox only learns what is there; it does not announce the whole inbox as new. Nor
        // does the longer first page announce old mail it brings back.
        const arrived = isChatProvider(box.provider) || index < PAGE || Date.parse(row.receivedAt) > newest;
        if (known && arrived && !knownIds.has(seenKey(row)) && !row.isAd) fresh.push(row);
        byKey.set(row.key, row);
      }
      const latest = new Set(rows.map(seenKey));
      stored.known[box.id] = [...latest, ...(known ?? []).filter((key) => !latest.has(key))].slice(0, KNOWN);
    }
    const live = new Set(boxes.map((box) => box.id));
    stored.accounts = accounts;
    // Mail is capped per mailbox; chats are all kept (one row per chat).
    const kept = [...byKey.values()]
      .filter((row) => live.has(row.accountId))
      .toSorted((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
    const count = new Map<string, number>();
    stored.messages = kept.filter((row) => {
      if (isChatProvider(row.provider)) return true;
      const pile = `${row.accountId}:${row.isAd ? 'ad' : 'mail'}`;
      const place = (count.get(pile) ?? 0) + 1;
      count.set(pile, place);
      return place <= (row.isAd ? KEEP_ADS : KEEP_MAIL);
    });
    for (const id of Object.keys(stored.known)) if (!live.has(id)) delete stored.known[id];
    this.save(stored);
    for (const key of this.chatFacts.keys()) if (!byKey.has(key)) this.chatFacts.delete(key);
    for (const key of left) this.dropMail(key);
    if (left.length) this.deps.onLeft?.(left);
    if (this.deps.prefetch) void this.prefetch();
    if (fresh.length) {
      // Only what someone else sent and the user has not read yet (in any app) is announced; the user's own messages
      // still reach `onFresh`, where they end the reply reminder of their chat.
      const own = ownAddresses(accounts);
      const news = fresh
        .filter((row) => row.unread && isIncoming(row, own))
        .toSorted((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
      if (news.length) this.deps.notify(news.length, news[0]);
      this.deps.onFresh?.(fresh);
    }
    return this.view(stored);
  }

  /** What the newest listing said about a chat row; undefined when it could not be told (then nothing is assumed). */
  chatFact(key: string): ChatFact | undefined {
    return this.chatFacts.get(key);
  }

  /**
   * One page of a mailbox's inbox for the first scan: mail received from `after` up to and including `before`,
   * newest first, filed by the same rules as the list. Read-only, like the regular check. `more` is false on the
   * last page.
   */
  async listHistory(
    accountId: string,
    range: { after: string; before: string }
  ): Promise<{ rows: InboxMessage[]; more: boolean }> {
    const box = findMailboxes(await this.deps.connections()).find((item) => item.id === accountId);
    if (!box || isChatProvider(box.provider)) throw new Error('This mailbox is no longer connected.');
    let rows: InboxMessage[];
    if (box.provider === 'gmail') {
      const seconds = (value: string): number => Math.floor(Date.parse(value) / 1000);
      // Promotions and Social are advertising: they are left out here instead of being listed and dropped.
      const output = await this.deps.callTool(box.connection, 'gmail_search', {
        query: `in:inbox -category:promotions -category:social after:${seconds(range.after)} before:${seconds(range.before) + 1}`,
        max_results: HISTORY_PAGE,
      });
      rows = parseGmailSearch(output, box, new Set());
    } else {
      const output = await this.deps.callTool(box.connection, 'list-mail-folder-messages', {
        mailFolderId: 'inbox',
        top: HISTORY_PAGE,
        orderby: 'receivedDateTime desc',
        filter: `receivedDateTime ge ${iso(range.after)} and receivedDateTime le ${iso(range.before)}`,
        select:
          'id,subject,from,receivedDateTime,isRead,bodyPreview,webLink,flag,inferenceClassification,internetMessageHeaders',
      });
      rows = parseOutlookMessages(output, box);
    }
    return { rows: this.applyRules(rows, this.load()), more: rows.length >= HISTORY_PAGE };
  }

  /**
   * Whether the mailbox owner has answered a mail since it arrived. Outlook: a newer message from the owner in the
   * same conversation, or a newer mail from the owner to that sender about the same matter (see `sameMatter`).
   * Gmail (its search shows no thread id): only the latter. Read-only; `gone` means the mail itself no longer exists under this id (deleted or moved).
   */
  async replyState(mail: { key: string; from: string; subject: string; since: string }): Promise<ReplyState> {
    const { box, id } = this.mailbox(mail.key, findMailboxes(await this.deps.connections()));
    if (isChatProvider(box.provider)) return 'open';
    const since = Date.parse(mail.since);
    if (box.provider === 'gmail') {
      const sender = replyAddress(mail.from);
      if (!sender.includes('@')) return 'open';
      const output = await this.deps.callTool(box.connection, 'gmail_search', {
        query: `from:me to:${sender} after:${Math.floor(since / 1000)}`,
        max_results: 25,
      });
      return parseGmailSearch(output, box, new Set()).some(
        (row) => sameMatter(row.subject, mail.subject) && Date.parse(row.receivedAt) > since
      )
        ? 'replied'
        : 'open';
    }
    let conversation = this.conversations.get(mail.key);
    if (!conversation) {
      try {
        const output = await this.deps.callTool(box.connection, 'get-mail-message', {
          messageId: id,
          select: 'conversationId',
        });
        conversation = text(record(JSON.parse(output)).conversationId);
      } catch (error) {
        if (isGoneError(error)) return 'gone';
        throw error;
      }
      if (!conversation) return 'open';
      this.conversations.set(mail.key, conversation);
    }
    const output = await this.deps.callTool(box.connection, 'list-mail-messages', {
      filter: `conversationId eq '${conversation.replaceAll("'", "''")}'`,
      select: 'id,from,sentDateTime,isDraft',
      top: 50,
    });
    const owner = box.email.toLowerCase();
    const messages = record(JSON.parse(output)).value;
    const answered = (Array.isArray(messages) ? messages.map(record) : []).some(
      (item) =>
        item.isDraft !== true &&
        text(record(record(item.from).emailAddress).address).toLowerCase() === owner &&
        Date.parse(text(item.sentDateTime)) > since
    );
    return answered || (await this.answeredAnew(box, mail)) ? 'replied' : 'open';
  }

  /** Outlook: whether the owner wrote to the sender about the same matter in a new mail instead of a reply. */
  private async answeredAnew(box: Mailbox, mail: { from: string; subject: string; since: string }): Promise<boolean> {
    const sender = senderKey(mail.from);
    if (!sender.includes('@')) return false;
    try {
      const output = await this.deps.callTool(box.connection, 'list-mail-folder-messages', {
        mailFolderId: 'sentitems',
        top: 50,
        orderby: 'sentDateTime desc',
        filter: `sentDateTime gt ${iso(mail.since)}`,
        select: 'id,subject,toRecipients,sentDateTime',
      });
      const sent = record(JSON.parse(output)).value;
      return (Array.isArray(sent) ? sent.map(record) : []).some(
        (item) =>
          Date.parse(text(item.sentDateTime)) > Date.parse(mail.since) &&
          sameMatter(text(item.subject), mail.subject) &&
          (Array.isArray(item.toRecipients) ? item.toRecipients : []).some(
            (to) => text(record(record(to).emailAddress).address).toLowerCase() === sender
          )
      );
    } catch {
      // The conversation itself was read; without the sent mail the reminder simply stays until the next check.
      return false;
    }
  }

  private mailbox(key: string, boxes: Mailbox[]): { box: Mailbox; id: string } {
    const split = key.indexOf(':');
    const box = boxes.find((item) => item.id === key.slice(0, split));
    if (split < 0 || !box) throw new Error('This mailbox is no longer connected.');
    return { box, id: key.slice(split + 1) };
  }

  /**
   * The file of one message of a WhatsApp chat, saved on this computer (the bridge downloads it when it is not there
   * yet); resolves to its path. The chat is read afresh next time, so its bubble shows the file as saved.
   */
  async whatsappFile(key: string, messageId: string): Promise<string> {
    const { box, id } = this.mailbox(key, findMailboxes(await this.deps.connections()));
    if (box.provider !== 'whatsapp') throw new Error('Only WhatsApp chats have files here.');
    const output = await this.deps.callTool(box.connection, 'whatsapp_download', {
      chat_id: id,
      message_id: messageId,
    });
    let file = '';
    try {
      const parsed = JSON.parse(output) as { path?: unknown };
      file = typeof parsed.path === 'string' ? parsed.path : '';
    } catch {
      throw new Error(output.slice(0, 300) || 'The file could not be saved.');
    }
    if (!file || !path.isAbsolute(file)) throw new Error('The file could not be saved.');
    this.dropTranscript(key);
    return file;
  }

  /**
   * Full message for the reader; fetched each time it is opened and never stored here. With `html`, the formatted body
   * is fetched alongside the text (the text stays the source for memory and the AI); a failure there only means the
   * reader shows the text.
   */
  async readMessage(key: string, options: { html?: boolean } = {}): Promise<InboxMessageDetail> {
    const mail = this.mailDetails.get(key);
    if (mail) {
      // Most recently read last, so it is the last to be dropped.
      this.mailDetails.delete(key);
      this.mailDetails.set(key, mail);
      return options.html ? mail.detail : { ...mail.detail, html: undefined };
    }
    const { box, id } = this.mailbox(key, findMailboxes(await this.deps.connections()));
    if (!isChatProvider(box.provider)) {
      if (!options.html) return this.readFresh(key, box, id, options);
      return this.readOnce(key, async () => {
        const detail = await this.readFresh(key, box, id, { html: true });
        // Without its formatted body (it could not be read this time) the next opening tries again.
        if (detail.html) this.keepMail(key, detail);
        return detail;
      });
    }
    // A chat read before in this run, with no newer message since, is shown as it was read.
    const fingerprint = this.chatFingerprint(key);
    const cached = this.chatTranscripts.get(key);
    if (cached && fingerprint && cached.fingerprint === fingerprint) {
      this.keepTranscript(key, fingerprint, cached.detail);
      return options.html ? cached.detail : { ...cached.detail, html: undefined };
    }
    // The AI's text alone needs no images; only what the reader shows is kept.
    if (!options.html) return this.readFresh(key, box, id, options);
    return this.readOnce(key, async () => {
      const detail = await this.readFresh(key, box, id, { html: true });
      if (fingerprint) this.keepTranscript(key, fingerprint, detail);
      return detail;
    });
  }

  /** One formatted read of a message at a time: a second request (opening it while it is read ahead) waits for it. */
  private readOnce(key: string, read: () => Promise<InboxMessageDetail>): Promise<InboxMessageDetail> {
    const running = this.reading.get(key);
    if (running) return running;
    const started = read().finally(() => {
      if (this.reading.get(key) === started) this.reading.delete(key);
    });
    this.reading.set(key, started);
    return started;
  }

  /** Saves a mail as the most recently read one, dropping the oldest beyond the memory budget. */
  private keepMail(key: string, detail: InboxMessageDetail): void {
    this.dropMail(key);
    const chars = detail.body.length + (detail.html?.length ?? 0);
    this.mailDetails.set(key, { detail, chars });
    this.mailDetailChars += chars;
    for (const oldest of this.mailDetails.keys()) {
      if (this.mailDetails.size <= MAX_CACHED_MAILS && this.mailDetailChars <= MAX_CACHED_MAIL_CHARS) break;
      this.dropMail(oldest);
    }
  }

  private dropMail(key: string): void {
    const saved = this.mailDetails.get(key);
    if (!saved) return;
    this.mailDetails.delete(key);
    this.mailDetailChars -= saved.chars;
  }

  /**
   * Reads ahead what is likely to be opened next: the newest mail not read yet (ads left out) and the newest chats
   * that have a message newer than the transcript kept. At most `PREFETCH_PARALLEL` reads at once; a read that fails
   * is simply tried again after the next check. Resolves when done (one round at a time).
   */
  prefetch(): Promise<void> {
    this.prefetching ??= (async () => {
      const stored = this.load();
      const rows = this.applyRules(stored.messages, stored).toSorted(
        (a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt)
      );
      const mails = rows
        .filter((row) => !isChatProvider(row.provider) && !row.isAd && !this.mailDetails.has(row.key))
        .slice(0, PREFETCH_MAILS);
      const chats = rows
        .filter((row) => isChatProvider(row.provider))
        .slice(0, PREFETCH_CHATS)
        .filter((row) => this.chatTranscripts.get(row.key)?.fingerprint !== this.chatFingerprint(row.key));
      const queue = [...chats, ...mails].map((row) => row.key);
      const worker = async (): Promise<void> => {
        for (let key = queue.shift(); key !== undefined; key = queue.shift())
          // One read after another per worker, so the connectors are not flooded.
          // oxlint-disable-next-line no-await-in-loop
          await this.readMessage(key, { html: true }).catch((): undefined => undefined);
      };
      await Promise.all(Array.from({ length: PREFETCH_PARALLEL }, worker));
    })().finally(() => {
      this.prefetching = null;
    });
    return this.prefetching;
  }

  /** Saves a chat transcript as the most recently opened one, dropping the oldest beyond the memory budget. */
  private keepTranscript(key: string, fingerprint: string, detail: InboxMessageDetail): void {
    this.dropTranscript(key);
    const chars = detail.body.length + (detail.html?.length ?? 0);
    this.chatTranscripts.set(key, { fingerprint, detail, chars });
    this.chatTranscriptChars += chars;
    for (const oldest of this.chatTranscripts.keys()) {
      if (this.chatTranscripts.size <= MAX_CACHED_CHATS && this.chatTranscriptChars <= MAX_CACHED_CHAT_CHARS) break;
      this.dropTranscript(oldest);
    }
  }

  private dropTranscript(key: string): void {
    const saved = this.chatTranscripts.get(key);
    if (!saved) return;
    this.chatTranscripts.delete(key);
    this.chatTranscriptChars -= saved.chars;
  }

  /** The chat's newest message as the list knows it; empty when the chat is not in the list. */
  private chatFingerprint(key: string): string {
    const row = this.load().messages.find((message) => message.key === key);
    return row ? `${row.version ?? ''}|${row.receivedAt}` : '';
  }

  /** Teams chat images, each downloaded once per run (a failed download is tried again next time). */
  private async teamsImage(connection: MailConnection, target: string): Promise<string | null> {
    const saved = this.teamsImages.get(target);
    if (saved) return saved;
    const source = imageDataUri(await this.deps.callTool(connection, 'download-bytes', { target }));
    if (!source) return null;
    this.teamsImages.set(target, source);
    this.teamsImageChars += source.length;
    // Drop the oldest images once the budget is used up.
    for (const [oldest, image] of this.teamsImages) {
      if (this.teamsImageChars <= MAX_CACHED_IMAGE_CHARS) break;
      this.teamsImages.delete(oldest);
      this.teamsImageChars -= image.length;
    }
    return source;
  }

  private async readFresh(
    key: string,
    box: Mailbox,
    id: string,
    options: { html?: boolean } = {}
  ): Promise<InboxMessageDetail> {
    if (box.provider === 'whatsapp') {
      const output = await this.deps.callTool(box.connection, 'whatsapp_read_chat', {
        chat_id: id,
        limit: TEAMS_MESSAGES,
      });
      const detail = whatsappTranscript(key, output);
      return options.html ? detail : { ...detail, html: undefined };
    }
    if (box.provider === 'teams') {
      const [chat, messages] = await Promise.all([
        this.deps.callTool(box.connection, 'get-chat', { chatId: id, expand: ['members'] }),
        this.deps.callTool(box.connection, 'list-chat-messages', { chatId: id, top: TEAMS_MESSAGES }),
      ]);
      const detail = teamsTranscript(key, chat, messages, box.email);
      if (!options.html) return { ...detail, html: undefined };
      // Chat images need the account's sign-in: fetch them here and show them inline in the reader.
      const html = detail.html
        ? await inlineTeamsImages(detail.html, (target) => this.teamsImage(box.connection, target))
        : detail.html;
      return { ...detail, html };
    }
    const [detail, html] = await Promise.all([
      box.provider === 'gmail'
        ? this.deps.callTool(box.connection, 'gmail_read', { message_id: id }).then((out) => parseGmailRead(out, key))
        : this.deps
            .callTool(box.connection, 'read-mail-text', { messageIds: [id], maxChars: BODY_CHARS })
            .then((out) => parseOutlookRead(out, key)),
      options.html ? this.readHtml(box, id).catch((): string => '') : Promise.resolve(''),
    ]);
    return html ? { ...detail, html } : detail;
  }

  private async readHtml(box: Mailbox, id: string): Promise<string> {
    if (box.provider === 'gmail') {
      return parseGmailHtml(await this.deps.callTool(box.connection, 'gmail_read_html', { message_id: id }));
    }
    // The connector returns text bodies unless told otherwise; ask for HTML for this call only.
    const connection = { ...box.connection, env: { ...box.connection.env, MS365_MCP_BODY_FORMAT: 'html' } };
    const message = await this.deps.callTool(connection, 'get-mail-message', { messageId: id, select: 'body' });
    const attachments = /cid:/i.test(message)
      ? await this.deps
          .callTool(connection, 'list-mail-attachments', { messageId: id, filter: 'isInline eq true' })
          .catch((): null => null)
      : null;
    return parseOutlookHtml(message, attachments);
  }

  /** The message with its mailbox, for shared memory; null for ads (they are never stored). */
  async memorySource(key: string): Promise<(InboxMessageDetail & { provider: InboxProvider; account: string }) | null> {
    if (this.read().messages.some((row) => row.key === key && row.isAd)) return null;
    const { box } = this.mailbox(key, findMailboxes(await this.deps.connections()));
    return { ...(await this.readMessage(key)), provider: box.provider, account: box.email };
  }

  /** Connection names of the connected mailboxes (to recognise agents' mail tool calls). */
  async mailboxIds(): Promise<string[]> {
    return findMailboxes(await this.deps.connections())
      .filter((box) => !isChatProvider(box.provider))
      .map((box) => box.id);
  }

  /** Saves `body` as a reply draft in the message's own mailbox and thread. Nothing is sent. */
  async saveReplyDraft(key: string, body: string): Promise<InboxDraft> {
    const { box, id } = this.mailbox(key, findMailboxes(await this.deps.connections()));
    if (isChatProvider(box.provider)) {
      // Chats have no drafts: the text waits here until it is sent.
      const draftId = `teams-${++this.teamsDraftCount}`;
      this.teamsDrafts.set(draftId, { key, chatId: id, body });
      return { draftId };
    }
    if (box.provider === 'gmail') {
      const original = parseGmailRead(await this.deps.callTool(box.connection, 'gmail_read', { message_id: id }), key);
      const subject = /^re:/i.test(original.subject) ? original.subject : `Re: ${original.subject}`;
      const output = await this.deps.callTool(box.connection, 'gmail_create_draft', {
        to: replyAddress(original.from),
        subject,
        body,
        reply_to_message_id: id,
      });
      return { draftId: parseDraftId(output, 'gmail') };
    }
    // `comment` keeps Outlook's quoted original below the reply, like replying in Outlook itself.
    const output = await this.deps.callTool(box.connection, 'create-reply-draft', {
      messageId: id,
      body: { comment: plainTextToHtml(body) },
    });
    return { draftId: parseDraftId(output, 'outlook') };
  }

  /**
   * Sends a draft saved by `saveReplyDraft`. `byUser`: the user sent it with their own click on the Messages page
   * (their typed text, or the draft they were shown), so it goes out without the Windows dialog. Otherwise (a reply
   * the agent handed over) the connector shows the dialog with the real recipients; nothing is sent unless the user
   * clicks Yes there.
   */
  async sendDraft(key: string, draftId: string, options: { byUser?: boolean } = {}): Promise<InboxSendResult> {
    const { box } = this.mailbox(key, findMailboxes(await this.deps.connections()));
    const connection = options.byUser ? userSendConnection(box) : box.connection;
    try {
      if (isChatProvider(box.provider)) {
        const draft = this.teamsDrafts.get(draftId);
        if (!draft || draft.key !== key) throw new Error('This reply is no longer available; write it again.');
        const output =
          box.provider === 'whatsapp'
            ? await this.deps.callTool(connection, 'whatsapp_send', { chat_id: draft.chatId, text: draft.body })
            : await this.deps.callTool(connection, 'send-chat-message', {
                chatId: draft.chatId,
                body: { contentType: 'html', content: plainTextToHtml(draft.body) },
              });
        this.teamsDrafts.delete(draftId);
        // The reply is part of the chat now: the next read fetches it instead of showing the saved transcript.
        this.dropTranscript(key);
        return { sent: true, message: output.slice(0, 300) };
      }
      const output =
        box.provider === 'gmail'
          ? await this.deps.callTool(connection, 'gmail_send_draft', { draft_id: draftId })
          : await this.deps.callTool(connection, 'send-draft-message', { messageId: draftId });
      return { sent: true, message: output.slice(0, 300) };
    } catch (error) {
      return { sent: false, message: message(error) };
    }
  }

  /** Checks shortly after startup and then every `CHECK_MS`; returns a stop function. */
  start(): () => void {
    const tick = (): void => void this.check().catch((): undefined => undefined);
    const first = setTimeout(tick, CHECK_MS);
    const timer = setInterval(tick, CHECK_MS);
    first.unref();
    timer.unref();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }
}

const INBOX_POOL = createMcpPool({
  connect: (connection) => connectStdio(connection, CALL_TIMEOUT_MS),
  callTimeoutMs: CALL_TIMEOUT_MS,
});

/**
 * Starts a connector's sign-in (`--login`; Microsoft with `--auth-browser`) and waits up to 11 minutes for it to
 * finish. Microsoft's connector exits normally also when the sign-in did not work and prints the result as JSON, which
 * is checked here.
 */
export async function connectionLogin(connection: MailConnection): Promise<void> {
  const { spawn } = await import('node:child_process');
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (typeof value === 'string') env[key] = value;
  delete env.ELECTRON_RUN_AS_NODE;
  Object.assign(env, connection.env);
  // A running connection still holds the old sign-in.
  await INBOX_POOL.drop(connection);
  const { command, args } = loginCommand(connection);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { env, windowsHide: true });
    let output = '';
    let result = '';
    const keep = (chunk: Buffer): void => {
      output = (output + chunk.toString()).slice(-1000);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      result = (result + chunk.toString()).slice(-4000);
      keep(chunk);
    });
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Sign-in was not finished within 10 minutes.'));
    }, 660_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const failure = code === 0 ? loginFailure(result) : null;
      if (code === 0 && !failure) resolve();
      else if (failure) reject(new Error(failure));
      else
        reject(
          new Error(
            output
              .trim()
              .split('\n')
              .at(-1)
              ?.replace(/^\[(gmail|whatsapp)-mcp\]\s*/, '') || `Sign-in failed (${code}).`
          )
        );
    });
  });
}

/**
 * Calls one tool on a stdio MCP connection. Connections stay running between calls (see `mcpPool.ts`): starting a
 * connector takes seconds, a call on a running one about a tenth of a second.
 */
export function callMcpTool(connection: MailConnection, tool: string, args: Record<string, unknown>): Promise<string> {
  return INBOX_POOL.call(connection, tool, args);
}

/** Closes the Messages page's running connections (Workbarn quits). */
export const closeMcpPool = (): Promise<void> => INBOX_POOL.closeAll();

/** Reads Workbarn's stdio MCP connections from its backend. */
export async function backendMailConnections(port: number | undefined): Promise<MailConnection[]> {
  if (!port) throw new Error('The conversation backend is not ready.');
  const response = await fetch(`http://127.0.0.1:${port}/api/mcp/servers`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error('Backend request failed: HTTP ' + response.status);
  const body = record(await response.json());
  const list = Array.isArray(body.data) ? body.data : Array.isArray(body) ? body : [];
  const connections: MailConnection[] = [];
  for (const item of list) {
    const server = record(item);
    const transport = record(server.transport);
    if (transport.type !== 'stdio' || typeof transport.command !== 'string') continue;
    const env: Record<string, string> = {};
    const rawEnv = transport.env;
    if (Array.isArray(rawEnv)) {
      for (const pair of rawEnv) {
        const entry = record(pair);
        if (typeof entry.name === 'string' && typeof entry.value === 'string') env[entry.name] = entry.value;
      }
    } else {
      for (const [key, value] of Object.entries(record(rawEnv))) if (typeof value === 'string') env[key] = value;
    }
    connections.push({
      name: text(server.name),
      command: transport.command,
      args: Array.isArray(transport.args) ? transport.args.map(String) : [],
      env,
    });
  }
  return connections;
}
