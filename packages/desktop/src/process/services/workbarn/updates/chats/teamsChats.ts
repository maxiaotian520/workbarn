import type { InboxMessage, InboxMessageDetail } from '@/common/platformTypes';
import { chatHtml, escapeHtml } from './chatHtml';

/** Account id of a connection's Teams chats, shown next to its mailbox. */
export const teamsAccountId = (connectionName: string): string => `${connectionName}#teams`;
export const isTeamsAccount = (accountId: string): boolean => accountId.endsWith('#teams');
export const connectionOf = (accountId: string): string => accountId.replace(/#teams$/, '');

/** Read and send permissions for chats only (no channels, which need an administrator). */
export const TEAMS_CHAT_TOOLS = ['list-chats', 'get-chat', 'list-chat-messages', 'send-chat-message'];

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(record) : []);

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** Plain text of a Teams message body (HTML): line breaks kept, tags and attachments markers removed. */
export function teamsText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<attachment[^>]*>[\s\S]*?<\/attachment>|<attachment[^>]*\/?>/gi, '')
    .replace(/<img\b[^>]*>/gi, '[Image]')
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, code: string) => {
      if (code[0] === '#') {
        const point = code[1].toLowerCase() === 'x' ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
        return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
      }
      return ENTITIES[code.toLowerCase()] ?? whole;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const sender = (message: Json): { id: string; name: string } => {
  const from = record(message.from);
  const user = record(from.user);
  const app = record(from.application);
  return { id: text(user.id), name: text(user.displayName) || text(app.displayName) || '' };
};

/** Chat title: its topic, else the other members' names. */
export function chatTitle(chat: Json, me: string): string {
  const topic = text(chat.topic);
  if (topic) return topic;
  const others = list(chat.members)
    .filter((member) => text(member.userId) !== me && text(member.email).toLowerCase() !== me.toLowerCase())
    .map((member) => text(member.displayName))
    .filter(Boolean);
  return others.slice(0, 4).join(', ') + (others.length > 4 ? ` +${others.length - 4}` : '');
}

/** The account's own user id in a chat (matched by email), so its own messages are never unread. */
const myUserId = (chat: Json, email: string): string =>
  text(list(chat.members).find((member) => text(member.email).toLowerCase() === email.toLowerCase())?.userId);

/**
 * Rows of `list-chats` (with `lastMessagePreview` and `members` expanded): one row per chat, showing its newest
 * message. `version` is that message's id, so a new message in the same chat counts as new mail.
 */
export function parseTeamsChats(output: string, accountId: string, email: string): InboxMessage[] {
  const rows: InboxMessage[] = [];
  for (const chat of list(record(JSON.parse(output)).value)) {
    const preview = record(chat.lastMessagePreview);
    const id = text(chat.id);
    if (!id || !text(preview.id) || preview.isDeleted === true) continue;
    const me = myUserId(chat, email);
    const from = sender(preview);
    const at = text(preview.createdDateTime);
    const readAt = text(record(chat.viewpoint).lastMessageReadDateTime);
    rows.push({
      key: `${accountId}:${id}`,
      accountId,
      provider: 'teams',
      from: from.name,
      subject: chatTitle(chat, me || email),
      preview: teamsText(text(record(preview.body).content))
        .replace(/\s+/g, ' ')
        .slice(0, 200),
      receivedAt: at ? new Date(at).toISOString() : new Date(0).toISOString(),
      unread: Boolean(at) && from.id !== me && (!readAt || Date.parse(at) > Date.parse(readAt)),
      ...(me && from.id === me ? { fromMe: true } : {}),
      isAd: false,
      link: text(chat.webUrl) || null,
      version: text(preview.id),
    });
  }
  return rows;
}

/**
 * A chat as one readable message: the members as recipients, the recent messages oldest first as plain text (for the
 * AI and memory) and as HTML (for the reader). System events are left out.
 */
export function teamsTranscript(
  key: string,
  chatOutput: string,
  messagesOutput: string,
  email: string
): InboxMessageDetail {
  const chat = record(JSON.parse(chatOutput));
  const me = myUserId(chat, email);
  const messages = list(record(JSON.parse(messagesOutput)).value)
    .filter((message) => text(message.messageType) === 'message' && !text(message.deletedDateTime))
    .toSorted((a, b) => Date.parse(text(a.createdDateTime)) - Date.parse(text(b.createdDateTime)));
  const members = list(chat.members)
    .map((member) => `${text(member.displayName)}${text(member.email) ? ` <${text(member.email)}>` : ''}`)
    .filter((member) => member.trim());
  const last = messages.at(-1);
  const lines = messages.map((message) => {
    const who = sender(message);
    const time = new Date(text(message.createdDateTime)).toISOString().replace('T', ' ').slice(0, 16);
    const files = sharedFiles(message).map((file) => `[File: ${file.name}]`);
    const said = [teamsText(text(record(message.body).content)), ...files].filter(Boolean).join(' ');
    return `${who.id === me ? 'Me' : who.name || '?'} (${time} UTC): ${said}`;
  });
  const others = new Set(messages.map((message) => sender(message).id).filter((id) => id !== me));
  const html = chatHtml(
    messages.map((message) => {
      const who = sender(message);
      const body = record(message.body);
      return {
        mine: who.id === me,
        sender: who.name || '?',
        at: new Date(text(message.createdDateTime)).toISOString(),
        html:
          (text(body.contentType).toLowerCase() === 'html'
            ? text(body.content).replace(/<attachment[^>]*>[\s\S]*?<\/attachment>|<attachment[^>]*\/?>/gi, '')
            : escapeHtml(text(body.content)).replace(/\n/g, '<br>')) + filesHtml(sharedFiles(message)),
      };
    }),
    { mineColor: '#e8ebfa', showNames: others.size > 1 || list(chat.members).length > 2 }
  );
  return {
    key,
    from: last ? sender(last).name : '',
    to: members,
    cc: [],
    subject: chatTitle(chat, me || email),
    receivedAt: last ? new Date(text(last.createdDateTime)).toISOString() : new Date(0).toISOString(),
    body: lines.join('\n\n'),
    truncated: false,
    html,
  };
}

/** Files shared in a Teams message (OneDrive / SharePoint links): name and the address that opens them. */
export function sharedFiles(message: Json): { name: string; url: string }[] {
  return list(message.attachments)
    .filter(
      (attachment) => text(attachment.contentType) === 'reference' && /^https:\/\//i.test(text(attachment.contentUrl))
    )
    .map((attachment) => ({ name: text(attachment.name) || 'file', url: text(attachment.contentUrl) }));
}

/** Shared files as links under the message; they open in the browser with the user's own Microsoft sign-in. */
const filesHtml = (files: { name: string; url: string }[]): string =>
  files
    .map((file) => `<div class="file"><a href="${escapeHtml(file.url)}">📎 ${escapeHtml(file.name)}</a></div>`)
    .join('');

/** Images pasted into a Teams chat are served by Microsoft Graph only with the account's sign-in. */
const HOSTED_IMAGE =
  /https:\/\/graph\.microsoft\.com\/(?:v1\.0|beta)(\/chats\/[^/"'\s?#]+\/messages\/[^/"'\s?#]+\/hostedContents\/[^/"'\s?#]+\/\$value)/g;
/** Images fetched for one opened chat, and the largest image shown. */
export const MAX_CHAT_IMAGES = 30;
export const MAX_CHAT_IMAGE_BYTES = 5 * 1024 * 1024;

/** The Graph paths (`/chats/…/hostedContents/…/$value`) of the images in a chat's HTML, each once. */
export function teamsImageTargets(html: string): string[] {
  return [...new Set([...html.matchAll(HOSTED_IMAGE)].map((match) => match[1]))];
}

/**
 * The chat HTML with its Teams images inlined: each is downloaded with the account's sign-in (`download` returns a
 * data: URI, or null when it cannot be shown) and put in place of the Graph address, which the reader could not
 * load. An image that cannot be fetched becomes a small placeholder instead of a broken image.
 */
export async function inlineTeamsImages(
  html: string,
  download: (target: string) => Promise<string | null>,
  concurrency = 4
): Promise<string> {
  const targets = teamsImageTargets(html).slice(0, MAX_CHAT_IMAGES);
  const images = new Map<string, string | null>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < targets.length) {
      const target = targets[next++];
      images.set(target, await download(target).catch((): null => null));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
  return html.replace(/<img\b[^>]*>/gi, (tag) => {
    const target = [...tag.matchAll(HOSTED_IMAGE)][0]?.[1];
    if (!target) return tag;
    const source = images.get(target);
    if (!source) return '<span class="img-missing">🖼</span>';
    return tag.replace(/\ssrc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, ` src="${source}"`);
  });
}

/** A `download-bytes` result as a data: URI when it is an image small enough to show; otherwise null. */
export function imageDataUri(output: string): string | null {
  try {
    const result = record(JSON.parse(output));
    const type = text(result.contentType).split(';')[0].trim().toLowerCase();
    const bytes = text(result.contentBytes);
    const size = typeof result.contentLength === 'number' ? result.contentLength : (bytes.length * 3) / 4;
    if (!/^image\/(png|jpe?g|gif|webp|bmp)$/.test(type) || !bytes || size > MAX_CHAT_IMAGE_BYTES) return null;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(bytes)) return null;
    return `data:${type};base64,${bytes}`;
  } catch {
    return null;
  }
}
