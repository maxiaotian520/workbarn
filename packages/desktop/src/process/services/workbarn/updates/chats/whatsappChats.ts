import type { InboxMessage, InboxMessageDetail } from '@/common/platformTypes';
import { chatHtml, escapeHtml, textToHtml } from './chatHtml';

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(record) : []);
const iso = (value: unknown): string => {
  const time = Date.parse(text(value));
  return Number.isNaN(time) ? new Date(0).toISOString() : new Date(time).toISOString();
};

/** Whether a connection is the WhatsApp connector (`whatsapp-mcp/server.mjs --account <label>`). */
export const isWhatsAppConnection = (args: string[]): boolean =>
  /whatsapp-mcp\/server\.mjs/.test(args.join(' ').replaceAll('\\', '/'));

/**
 * Rows of `whatsapp_list_chats` (`{ phone, chats: [{ id, name, isGroup, unread, last }] }`): one row per chat showing
 * its newest message. `version` is that message's id, so a new message in the same chat counts as new. `phone` is the
 * linked number, shown as the account.
 */
export function parseWhatsAppChats(output: string, accountId: string): { phone: string; rows: InboxMessage[] } {
  const json = record(JSON.parse(output));
  const rows: InboxMessage[] = [];
  for (const chat of list(json.chats)) {
    const id = text(chat.id);
    const last = record(chat.last);
    if (!id || !text(last.id)) continue;
    const fromMe = last.fromMe === true;
    const name = text(chat.name) || id.split('@')[0];
    rows.push({
      key: `${accountId}:${id}`,
      accountId,
      provider: 'whatsapp',
      from: fromMe ? 'Me' : text(last.sender) || name,
      subject: name,
      preview: text(last.text).replace(/\s+/g, ' ').slice(0, 200),
      receivedAt: iso(last.at),
      // The phone's own unread count; a chat whose newest message is the user's own is read.
      unread: !fromMe && Number(chat.unread) > 0,
      ...(fromMe ? { fromMe: true } : {}),
      isAd: false,
      link: null,
      version: text(last.id),
    });
  }
  return { phone: text(json.phone), rows };
}

/** The link scheme of a WhatsApp file in the reader; the frame's click handler opens it (see MailBody). */
export const WHATSAPP_FILE_LINK = 'workbarn-whatsapp-file:';

type ChatFile = { kind: string; name: string; size: number; saved: string; downloadable: boolean };

/** The "file" entry of a `whatsapp_read_chat` message (document, photo, video, voice, sticker), if any. */
function fileOf(item: Json): ChatFile | null {
  const file = item.file;
  if (!file || typeof file !== 'object') return null;
  const row = file as Json;
  return {
    kind: text(row.kind),
    name: text(row.name),
    size: Number(row.size) || 0,
    saved: text(row.saved),
    downloadable: row.downloadable === true,
  };
}

const FILE_ICONS: Record<string, string> = {
  image: '🖼',
  video: '🎬',
  voice: '🎤',
  audio: '🎵',
  sticker: '🏷',
  document: '📄',
};

const sizeLabel = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

/**
 * A chat as one readable message (`whatsapp_read_chat` output): its recent messages oldest first as plain text (for
 * the AI and memory) and as HTML bubbles (for the reader).
 */
export function whatsappTranscript(key: string, output: string): InboxMessageDetail {
  const chat = record(JSON.parse(output));
  const messages = list(chat.messages);
  const name = text(chat.name);
  const people = [...new Set(messages.filter((item) => item.fromMe !== true).map((item) => text(item.sender)))].filter(
    Boolean
  );
  const lines = messages.map((item) => {
    const time = iso(item.at).replace('T', ' ').slice(0, 16);
    const file = fileOf(item);
    const note = file
      ? file.saved
        ? ` [file saved at ${file.saved}]`
        : file.downloadable
          ? ` [file not saved yet: whatsapp_download chat_id ${text(chat.id)} message_id ${text(item.id)}]`
          : ''
      : '';
    return `${item.fromMe === true ? 'Me' : text(item.sender) || '?'} (${time} UTC): ${text(item.text)}${note}`;
  });
  const html = chatHtml(
    messages.map((item) => {
      const file = fileOf(item);
      // A file the reader can open: the click asks Workbarn to save it first when it is not on this computer yet.
      const link =
        file && (file.saved || file.downloadable)
          ? `<br><a class="file" href="${WHATSAPP_FILE_LINK}${encodeURIComponent(text(item.id))}">${FILE_ICONS[file.kind] ?? '📎'} ${escapeHtml(file.name || file.kind)}${file.size ? ` · ${sizeLabel(file.size)}` : ''}</a>`
          : '';
      return {
        mine: item.fromMe === true,
        sender: text(item.sender) || name || '?',
        at: iso(item.at),
        html: textToHtml(text(item.text)) + link,
      };
    }),
    { mineColor: '#d9fdd3', showNames: chat.isGroup === true }
  );
  const last = messages.at(-1);
  return {
    key,
    from: last ? (last.fromMe === true ? 'Me' : text(last.sender)) : '',
    to: chat.isGroup === true ? people : [name],
    cc: [],
    subject: name,
    receivedAt: last ? iso(last.at) : new Date(0).toISOString(),
    body: lines.join('\n\n'),
    truncated: false,
    html,
  };
}
