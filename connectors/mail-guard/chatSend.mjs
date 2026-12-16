// send-chat-file: send a local file in a Teams chat the way the Teams app does it. The guard (never the agent)
// uploads the file to the user's OneDrive folder "Microsoft Teams Chat Files" under a fresh name, shares it
// read-only with the chat's members, then posts a chat message that carries it. The OneDrive tools it uses stay
// hidden from the agent. Every send needs the user's "Yes"; a file outside the usual folders first needs a
// separate "allow this location?" dialog (sendFile.mjs).
import fs from 'node:fs';
import { allowLocation, checkSendFile, fileLines, formatSize } from './sendFile.mjs';

export const CHAT_SEND_FILE_TOOL = {
  name: 'send-chat-file',
  description:
    'Send a file from this computer (document, PDF, spreadsheet, image...) in an existing Teams chat, with an optional ' +
    'message. chatId comes from list-chats; path is the full path of the file, up to 100 MB. The file is uploaded to ' +
    'your OneDrive folder "Microsoft Teams Chat Files" and shared read-only with the chat members, like the Teams app ' +
    'does. [Workbarn: the user confirms every send in a dialog (chat, members, file, size, message); files outside ' +
    'the usual folders first need a separate approval; sign-in, key and secret files are never sent.]',
  inputSchema: {
    type: 'object',
    properties: {
      chatId: { type: 'string', description: 'Teams chat id (the "id" of the chat).' },
      path: { type: 'string', description: 'Full path of the file on this computer.' },
      message: { type: 'string', description: 'Optional text sent with the file (plain text, up to 2000 characters).' },
    },
    required: ['chatId', 'path'],
    additionalProperties: false,
  },
  annotations: { destructiveHint: true },
};

export const CHAT_FILES_FOLDER = 'Microsoft Teams Chat Files';
// Upload sessions take chunks in multiples of 320 KiB.
export const CHUNK_BYTES = 16 * 320 * 1024;

export function sendChatFileArgsError(args) {
  if (!args || typeof args !== 'object') return 'chatId and path are required.';
  if (Object.keys(args).some((key) => !['chatId', 'path', 'message'].includes(key)))
    return 'Only chatId, path and message are allowed.';
  if (typeof args.chatId !== 'string' || !args.chatId.trim() || /[/\\?#]|\.\./.test(args.chatId))
    return 'A valid chatId is required.';
  if (args.message !== undefined && (typeof args.message !== 'string' || args.message.length > 2000))
    return 'message must be text of at most 2000 characters.';
  return null;
}

/** The attachment id Teams expects: the GUID inside a driveItem eTag like "{GUID},3". */
export function attachmentGuid(eTag) {
  const match = /\{?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}?/i.exec(String(eTag ?? ''));
  return match ? match[1].toLowerCase() : null;
}

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** The chatMessage body that carries one uploaded file. */
export function fileMessageBody(item, message) {
  const id = attachmentGuid(item.eTag);
  const text = message?.trim() ? `<p>${escapeHtml(message.trim()).replace(/\n/g, '<br>')}</p>` : '';
  return {
    body: { contentType: 'html', content: `${text}<attachment id="${id}"></attachment>` },
    attachments: [{ id, contentType: 'reference', contentUrl: item.webUrl, name: item.name }],
  };
}

/** Chat members' e-mail addresses to share with, without the sender. */
export function shareRecipients(members, me) {
  const mine = String(me ?? '').toLowerCase();
  const seen = new Set();
  return (Array.isArray(members) ? members : [])
    .map((member) => String(member?.email ?? '').trim())
    .filter((email) => email && email.toLowerCase() !== mine && !seen.has(email.toLowerCase()) && seen.add(email.toLowerCase()))
    .map((email) => ({ email }));
}

const parse = (result) => {
  const text = (result?.content ?? []).map((item) => item.text ?? '').join('\n');
  try {
    return { text, json: JSON.parse(text), error: Boolean(result?.isError) || !result };
  } catch {
    return { text, json: null, error: true };
  }
};

/** Run one child tool and return its JSON, or throw with the tool's own message. */
async function graph(lookup, name, args, what, timeoutMs) {
  const result = parse(await lookup(name, args, timeoutMs));
  if (result.error || !result.json) throw new Error(`${what} failed: ${result.text.slice(0, 300) || 'no answer'}`);
  return result.json;
}

/** Upload `file` to an existing (empty) drive item through an upload session; returns the final driveItem. */
export async function uploadInChunks(uploadUrl, filePath, size, put = fetch) {
  const handle = fs.openSync(filePath, 'r');
  try {
    let offset = 0;
    let last = null;
    while (offset < size) {
      const length = Math.min(CHUNK_BYTES, size - offset);
      const chunk = Buffer.alloc(length);
      fs.readSync(handle, chunk, 0, length, offset);
      const response = await put(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Length': String(length),
          'Content-Range': `bytes ${offset}-${offset + length - 1}/${size}`,
        },
        body: chunk,
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok) throw new Error(`Upload failed at ${formatSize(offset)}: HTTP ${response.status}`);
      last = await response.json().catch(() => null);
      offset += length;
    }
    if (!last?.id) throw new Error('The upload finished without a file id.');
    return last;
  } finally {
    fs.closeSync(handle);
  }
}

/**
 * The whole send. `lookup(name, args, timeoutMs)` calls the ms-365 child; `confirm(title, lines)` asks the user.
 * Returns { text } on success or { error } (nothing sent, or what is left behind).
 */
export async function sendChatFile({ args, label, lookup, confirm, put = fetch, checkFile = checkSendFile }) {
  const argsError = sendChatFileArgsError(args);
  if (argsError) return { error: argsError };
  const file = checkFile(args.path);
  if (file.error) return { error: `Nothing was sent. ${file.error}` };

  const chatResult = parse(await lookup('get-chat', { chatId: args.chatId, expand: ['members'] }));
  if (chatResult.error || !chatResult.json) return { error: 'This Teams chat could not be read. Nothing was sent.' };
  const chat = chatResult.json;
  const members = Array.isArray(chat.members) ? chat.members : [];
  const names = members.map((member) => member?.displayName).filter(Boolean);

  if (!(await allowLocation(file, { service: 'Teams', confirm })))
    return { error: 'The user did not allow sending a file from that folder. Nothing was sent.' };
  const approved = await confirm('Send file in Teams', [
    `Account: ${label}`,
    'Action: Send a file in a Teams chat',
    '',
    `Chat: ${String(chat.topic || names.join(', ')).slice(0, 200) || '(unknown chat)'}`,
    ...(names.length ? [`Members: ${names.join(', ').slice(0, 300)}`] : []),
    ...fileLines(file),
    ...(args.message?.trim() ? ['', `Message: ${args.message.trim().slice(0, 600)}`] : []),
    '',
    `It is uploaded to your OneDrive (${CHAT_FILES_FOLDER}) and shared read-only with these members.`,
  ]);
  if (!approved) return { error: 'The user declined sending this file. Nothing was sent.' };

  let item = null;
  try {
    const drives = await graph(lookup, 'list-drives', { select: ['id', 'driveType', 'owner'] }, 'Finding your OneDrive');
    const list = Array.isArray(drives.value) ? drives.value : [];
    const drive = list.find((d) => d.driveType === 'business') ?? list[0];
    if (!drive?.id) throw new Error('Finding your OneDrive failed: no drive.');
    const me = drive.owner?.user?.email ?? '';
    const root = await graph(lookup, 'get-drive-root-item', { driveId: drive.id, select: ['id'] }, 'Opening OneDrive');
    const children = await graph(
      lookup,
      'list-folder-files',
      { driveId: drive.id, driveItemId: root.id, select: ['id', 'name', 'folder'], top: 999 },
      'Listing OneDrive'
    );
    let folder = (children.value ?? []).find((c) => c.folder && c.name?.toLowerCase() === CHAT_FILES_FOLDER.toLowerCase());
    if (!folder)
      folder = await graph(
        lookup,
        'create-onedrive-folder',
        {
          driveId: drive.id,
          driveItemId: root.id,
          body: { name: CHAT_FILES_FOLDER, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' },
        },
        'Creating the Teams chat files folder'
      );
    // A new, empty file under a free name ("report 1.docx" when "report.docx" exists); its content follows.
    const created = await graph(
      lookup,
      'create-onedrive-folder',
      {
        driveId: drive.id,
        driveItemId: folder.id,
        body: { name: file.name, file: {}, '@microsoft.graph.conflictBehavior': 'rename' },
      },
      'Creating the file in OneDrive'
    );
    item = created;
    const session = await graph(
      lookup,
      'create-upload-session',
      {
        driveId: drive.id,
        driveItemId: created.id,
        body: { item: { '@microsoft.graph.conflictBehavior': 'replace' } },
      },
      'Starting the upload'
    );
    if (!session.uploadUrl) throw new Error('Starting the upload failed: no upload address.');
    item = await uploadInChunks(session.uploadUrl, file.path, file.size, put);

    const recipients = shareRecipients(members, me);
    if (recipients.length)
      await graph(
        lookup,
        'share-drive-item',
        {
          driveId: drive.id,
          driveItemId: item.id,
          body: { recipients, roles: ['read'], requireSignIn: true, sendInvitation: false },
        },
        'Sharing the file with the chat members'
      );
    if (!attachmentGuid(item.eTag) || !item.webUrl) {
      const full = await graph(
        lookup,
        'get-drive-item',
        { driveId: drive.id, driveItemId: item.id, select: ['id', 'name', 'eTag', 'webUrl'] },
        'Reading the uploaded file'
      );
      item = { ...item, ...full };
    }
    const sent = await graph(
      lookup,
      'send-chat-message',
      { chatId: args.chatId, body: fileMessageBody(item, args.message) },
      'Posting the message'
    );
    return {
      text: JSON.stringify({ sent: true, file: item.name, bytes: file.size, messageId: sent.id ?? null, link: item.webUrl }),
    };
  } catch (error) {
    const left = item?.id ? ` The file "${item.name ?? file.name}" may already be in your OneDrive (${CHAT_FILES_FOLDER}).` : '';
    const scope = /\b(401|403)\b|accessDenied|Forbidden|scope|token/i.test(error.message)
      ? ' This connection may need to be signed in again with file write access (Files.ReadWrite).'
      : '';
    return { error: `${error.message}${left}${scope} No Teams message was posted.` };
  }
}
