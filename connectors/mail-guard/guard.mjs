// Workbarn mail guard: a stdio MCP proxy in front of a third-party mail MCP server (ms-365-mcp-server).
// - Only allow-listed tools are visible or callable; everything else is hidden and refused.
// - Sending mail or Teams messages and changing the calendar require an explicit "Yes" in a native Windows dialog, shown with the
//   real recipients / subject / time looked up from the mailbox, regardless of the agent's permission mode.
//
//   node guard.mjs --label "Work Outlook (me@company.com)" -- <command> [args...]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { CHAT_SEND_FILE_TOOL, sendChatFile } from './chatSend.mjs';
import { confirmWithUser } from './confirm.mjs';
import {
  ATTACH_FILE_TOOL,
  attachFileToDraft,
  attachmentLine,
  listAttachments,
  UPLOAD_TOOL,
  uploadDirs,
} from './mailAttach.mjs';

export const MS365_POLICY = {
  allow: new Set([
    'verify-login',
    'list-mail-messages',
    'list-mail-folder-messages',
    'get-mail-message',
    'read-mail-text',
    'list-mail-folders',
    'list-mail-child-folders',
    'list-mail-attachments',
    'get-mail-attachment-content',
    'get-mail-tips',
    'get-mailbox-settings',
    'list-calendars',
    'list-calendar-events',
    'list-specific-calendar-events',
    'list-calendar-event-instances',
    'get-calendar-event',
    'get-specific-calendar-event',
    'get-calendar-view',
    'get-specific-calendar-view',
    'find-meeting-times',
    'get-schedule',
    'list-supported-time-zones',
    // Teams chats (read only; sending is confirmed below). Channels are not included.
    'list-chats',
    'get-chat',
    'list-chat-messages',
    // Drafts are never sent by these tools.
    'create-draft-email',
    'create-reply-draft',
    'create-reply-all-draft',
    'create-forward-draft',
  ]),
  confirm: new Map([
    ['send-draft-message', 'Send email'],
    ['send-chat-message', 'Send Teams message'],
    ['create-calendar-event', 'Create calendar event'],
    ['create-specific-calendar-event', 'Create calendar event'],
    ['update-calendar-event', 'Change calendar event'],
    ['update-specific-calendar-event', 'Change calendar event'],
    ['accept-calendar-event', 'Accept meeting'],
    ['decline-calendar-event', 'Decline meeting'],
    ['tentatively-accept-calendar-event', 'Tentatively accept meeting'],
    ['cancel-calendar-event', 'Cancel meeting (notifies attendees)'],
  ]),
};

const DRAFT_ONLY_TOOLS = new Set(['update-mail-message', 'add-mail-attachment', 'delete-mail-attachment']);

// download-bytes reads any Graph bytes; here it may read only images pasted into Teams chats (which the reader
// shows inline), never files, mail attachments or other users' data.
export const CHAT_IMAGE_TARGET = /^\/chats\/[^/?#]+\/messages\/[^/?#]+\/hostedContents\/[^/?#]+\/\$value$/;
export function chatImageError(args) {
  if (!args || typeof args !== 'object' || Object.keys(args).some((key) => key !== 'target'))
    return 'Only a target path is allowed.';
  const target = args.target;
  if (typeof target !== 'string' || target.includes('..') || !CHAT_IMAGE_TARGET.test(target))
    return 'This connection may only download images from Teams chats (/chats/{id}/messages/{id}/hostedContents/{id}/$value).';
  return null;
}

// download-chat-file: a file someone attached in a Teams chat lives in the sender's OneDrive. The guard reads the
// message itself and saves only an attachment that is really on it, through download-bytes-to-file, so the bytes go
// straight to disk (no base64 through the agent) and no other OneDrive or SharePoint file can be reached this way.
// Enabled with `--chat-files <folder>`; the connection also needs the Files.Read.All scope.
export const CHAT_FILE_TOOL = {
  name: 'download-chat-file',
  description:
    'Save a file someone sent in a Teams chat to this computer and return its local path, so it can be opened and read. ' +
    'chatId and messageId come from list-chat-messages; attachmentId is the id of an attachment with contentType "reference" on that message. ' +
    '[Workbarn: only files attached to messages in your own Teams chats; a file saved before is returned again without downloading.]',
  inputSchema: {
    type: 'object',
    properties: {
      chatId: { type: 'string', description: 'Teams chat id (the "id" of the chat).' },
      messageId: { type: 'string', description: 'Id of the chat message that carries the file.' },
      attachmentId: { type: 'string', description: 'Id of the file attachment on that message.' },
    },
    required: ['chatId', 'messageId', 'attachmentId'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};
const CHAT_FILE_TIMEOUT_MS = 10 * 60_000;

export function chatFileArgsError(args) {
  if (!args || typeof args !== 'object') return 'chatId, messageId and attachmentId are required.';
  if (Object.keys(args).some((key) => !['chatId', 'messageId', 'attachmentId'].includes(key)))
    return 'Only chatId, messageId and attachmentId are allowed.';
  for (const key of ['chatId', 'messageId', 'attachmentId'])
    if (typeof args[key] !== 'string' || !args[key].trim() || /[/\\?#]|\.\./.test(args[key]))
      return `A valid ${key} is required.`;
  return null;
}

/** Microsoft Graph share id for a sharing link: "u!" followed by the unpadded base64url of the link. */
export const shareId = (url) => 'u!' + Buffer.from(url, 'utf8').toString('base64url');

/** The shared file on a chat message, or why it cannot be downloaded. `urls` are the link as sent, then encoded. */
export function findChatFile(message, attachmentId) {
  const list = Array.isArray(message?.attachments) ? message.attachments : [];
  const attachment = list.find((item) => item?.id === attachmentId);
  if (!attachment) return { error: 'This message has no attachment with that id.' };
  if (attachment.contentType !== 'reference') return { error: 'This attachment is not a shared file.' };
  let url;
  try {
    url = new URL(String(attachment.contentUrl ?? ''));
  } catch {
    return { error: 'The attachment has no file link.' };
  }
  if (url.protocol !== 'https:' || !/(^|\.)sharepoint\.com$/i.test(url.hostname))
    return { error: 'Only files stored in OneDrive or SharePoint can be downloaded.' };
  const fallbackName = decodeURIComponent(url.pathname.split('/').pop() || 'file');
  return {
    name: String(attachment.name || fallbackName),
    urls: [...new Set([String(attachment.contentUrl), url.href])],
  };
}

const safeName = (text, max) =>
  String(text)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/, '')
    .slice(0, max) || '_';

/** Where a chat file is saved: `<folder>/<chat>/<message>-<file name>`. */
export const chatFilePath = (folder, chatId, messageId, name) =>
  path.join(
    folder,
    safeName(chatId.replace(/^19:/, '').replace(/@.*$/, ''), 90),
    `${safeName(messageId, 40)}-${safeName(name, 150)}`
  );

function draftEditError(name, args) {
  if (!args || typeof args.messageId !== 'string' || !args.messageId.trim()) return 'A messageId is required.';
  const allowedArgs = name === 'delete-mail-attachment' ? ['messageId', 'attachmentId'] : ['messageId', 'body'];
  if (Object.keys(args).some((key) => !allowedArgs.includes(key)))
    return 'Only draft body or file attachment changes are allowed.';
  if (name === 'delete-mail-attachment')
    return typeof args.attachmentId === 'string' && args.attachmentId.trim() ? null : 'An attachmentId is required.';
  const body = args.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'A body object is required.';
  if (name === 'update-mail-message') {
    if (Object.keys(body).length !== 1 || !body.body || Object.keys(body)[0] !== 'body')
      return 'Only the draft body may be edited; recipients and other message properties are unchanged.';
    const content = body.body;
    if (
      !content ||
      typeof content !== 'object' ||
      Array.isArray(content) ||
      Object.keys(content).some((key) => !['content', 'contentType'].includes(key))
    )
      return 'A text or HTML draft body is required.';
    return typeof content.content === 'string' && ['text', 'html'].includes(content.contentType)
      ? null
      : 'A text or HTML draft body is required.';
  }
  if (
    Object.keys(body).some((key) => !['@odata.type', 'name', 'contentType', 'contentBytes', 'isInline'].includes(key))
  )
    return 'Only a file attachment is allowed.';
  if (
    body['@odata.type'] !== '#microsoft.graph.fileAttachment' ||
    typeof body.name !== 'string' ||
    !body.name.trim() ||
    typeof body.contentType !== 'string' ||
    !body.contentType.trim() ||
    (body.isInline !== undefined && body.isInline !== false)
  )
    return 'A named, non-inline file attachment is required.';
  if (
    typeof body.contentBytes !== 'string' ||
    body.contentBytes.length > 4 * 1024 * 1024 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(body.contentBytes)
  )
    return 'Complete base64 attachment bytes are required.';
  const bytes = Buffer.from(body.contentBytes, 'base64');
  return bytes.length > 0 && bytes.length < 3 * 1024 * 1024 && bytes.toString('base64') === body.contentBytes
    ? null
    : 'A canonical base64 file smaller than 3 MB is required.';
}

const NOTE = ' [Workbarn: the user must confirm this in a dialog before it runs.]';
const clip = (value, size) =>
  String(value ?? '').length > size ? String(value).slice(0, size) + '…' : String(value ?? '');
const addresses = (list) =>
  (Array.isArray(list) ? list : [])
    .map((item) => item?.emailAddress?.address ?? item?.address ?? '')
    .filter(Boolean)
    .join(', ');
const when = (value) => (value?.dateTime ? `${value.dateTime} ${value.timeZone ?? ''}`.trim() : '');
const parseResult = (result) => {
  const text = (result?.content ?? []).map((item) => item.text ?? '').join('\n');
  try {
    return { text, json: JSON.parse(text) };
  } catch {
    return { text, json: null };
  }
};

/** Build the dialog lines for a call that needs confirmation, looking up details through `lookup`. */
export async function describeCall(label, name, args, lookup) {
  const lines = [`Account: ${label}`, `Action: ${MS365_POLICY.confirm.get(name)}`, ''];
  const body = args?.body ?? {};
  if (name === 'send-draft-message') {
    const found = parseResult(
      await lookup('get-mail-message', {
        messageId: args?.messageId,
        select: 'subject,toRecipients,ccRecipients,bccRecipients,bodyPreview,isDraft',
      })
    );
    const m = found.json ?? {};
    if (found.json && m.isDraft === false) return { lines, refuse: 'This message is not a draft; nothing was sent.' };
    lines.push(
      `To: ${addresses(m.toRecipients) || '(unknown)'}`,
      ...(addresses(m.ccRecipients) ? [`Cc: ${addresses(m.ccRecipients)}`] : []),
      ...(addresses(m.bccRecipients) ? [`Bcc: ${addresses(m.bccRecipients)}`] : []),
      `Subject: ${clip(m.subject, 200) || '(no subject)'}`,
      attachmentLine(await listAttachments(lookup, args?.messageId)),
      '',
      clip(m.bodyPreview ?? (found.json ? '' : found.text), 600)
    );
    return { lines };
  }
  if (name === 'send-chat-message') {
    // Files and inline content would not show in this dialog: they only go out through send-chat-file.
    if ((Array.isArray(body.attachments) && body.attachments.length) || (Array.isArray(body.hostedContents) && body.hostedContents.length))
      return { lines, refuse: 'send-chat-message sends text only; use send-chat-file to send a file. Nothing was sent.' };
    const chat = parseResult(await lookup('get-chat', { chatId: args?.chatId, expand: ['members'] })).json ?? {};
    const members = (Array.isArray(chat.members) ? chat.members : [])
      .map((member) => member?.displayName)
      .filter(Boolean);
    const content = String(body.content ?? '').replace(/<[^>]+>/g, '');
    lines.push(
      `Chat: ${clip(chat.topic || members.join(', '), 200) || '(unknown chat)'}`,
      ...(members.length ? [`Members: ${clip(members.join(', '), 300)}`] : []),
      '',
      clip(content, 600) || '(empty message)'
    );
    return { lines };
  }
  if (name.startsWith('create-')) {
    lines.push(
      `Title: ${clip(body.subject, 200) || '(no title)'}`,
      `Start: ${when(body.start)}`,
      `End: ${when(body.end)}`,
      ...(addresses(body.attendees) ? [`Attendees: ${addresses(body.attendees)}`] : []),
      ...(body.location?.displayName ? [`Location: ${body.location.displayName}`] : [])
    );
    return { lines };
  }
  const event = args?.eventId
    ? parseResult(
        await lookup('get-calendar-event', { eventId: args.eventId, select: 'subject,start,end,organizer,attendees' })
      ).json
    : null;
  if (event)
    lines.push(
      `Event: ${clip(event.subject, 200)}`,
      `When: ${when(event.start)} → ${when(event.end)}`,
      `Organizer: ${event.organizer?.emailAddress?.address ?? ''}`
    );
  if (name.startsWith('update-')) lines.push('', `Changes: ${clip(JSON.stringify(body), 600)}`);
  if (body.Comment) lines.push(`Message to attendees: ${clip(body.Comment, 300)}`);
  return { lines };
}

/**
 * Wire a client stream (agent side) to a child server stream with the policy applied.
 * `confirm(title, lines)` must resolve true only on the user's explicit approval.
 */
export function createGuard({
  label,
  toClient,
  toChild,
  confirm = confirmWithUser,
  policy = MS365_POLICY,
  draftEditingEnabled = false,
  chatFilesDir = '',
  chatSendEnabled = false,
}) {
  const listIds = new Set();
  const internal = new Map();
  let internalId = 0;
  const lookup = (name, args, timeoutMs = 30000) =>
    new Promise((resolve) => {
      const id = `guard-${++internalId}`;
      const timer = setTimeout(() => internal.has(id) && (internal.delete(id), resolve(null)), timeoutMs);
      internal.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      toChild({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    });
  const refuse = (id, text) =>
    toClient({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } });

  async function downloadChatFile(message) {
    const args = message.params?.arguments;
    const error = chatFileArgsError(args);
    if (error) return refuse(message.id, error);
    const found = await lookup('get-chat-message', { chatId: args.chatId, chatMessageId: args.messageId });
    const parsed = found && !found.isError ? parseResult(found).json : null;
    if (!parsed)
      return refuse(
        message.id,
        'This Teams message could not be read: ' + clip(found ? parseResult(found).text : 'no answer', 300)
      );
    const file = findChatFile(parsed, args.attachmentId);
    if (file.error) return refuse(message.id, file.error);
    const target = chatFilePath(chatFilesDir, args.chatId, args.messageId, file.name);
    const saved = (alreadySaved) =>
      toClient({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                path: target,
                name: file.name,
                bytes: fs.statSync(target).size,
                ...(alreadySaved ? { alreadySaved: true } : {}),
              }),
            },
          ],
        },
      });
    if (fs.existsSync(target)) return saved(true);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let last = '';
    for (const url of file.urls) {
      const result = await lookup(
        'download-bytes-to-file',
        { target: `/shares/${shareId(url)}/driveItem/content`, outputPath: target },
        CHAT_FILE_TIMEOUT_MS
      );
      if (result && !result.isError && fs.existsSync(target)) return saved(false);
      last = result ? parseResult(result).text : 'The download did not finish within 10 minutes.';
      try {
        // A half-written file must not be taken for a saved one next time.
        fs.rmSync(target, { force: true });
      } catch {
        /* still being written */
      }
    }
    const denied = /\b(401|403)\b|accessDenied|Forbidden|scope/i.test(last)
      ? ' This connection may need to be signed in again with file access (Files.Read.All).'
      : '';
    return refuse(message.id, 'The file could not be downloaded: ' + clip(last, 400) + denied);
  }

  async function fromClient(message) {
    if (message.method === 'tools/list') listIds.add(message.id);
    if (message.method !== 'tools/call') return toChild(message);
    const name = message.params?.name;
    if (name === CHAT_FILE_TOOL.name && chatFilesDir) return downloadChatFile(message);
    if (name === CHAT_SEND_FILE_TOOL.name && chatSendEnabled) {
      const outcome = await sendChatFile({ args: message.params?.arguments, label, lookup, confirm });
      if (outcome.error) return refuse(message.id, outcome.error);
      return toClient({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: outcome.text }] } });
    }
    if (name === ATTACH_FILE_TOOL.name) {
      const outcome = await attachFileToDraft({ args: message.params?.arguments, lookup, confirm });
      if (outcome.error) return refuse(message.id, outcome.error);
      return toClient({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: outcome.text }] } });
    }
    if (DRAFT_ONLY_TOOLS.has(name) && draftEditingEnabled) {
      const error = draftEditError(name, message.params?.arguments);
      if (error) return refuse(message.id, error);
      const found = await lookup('get-mail-message', {
        messageId: message.params.arguments.messageId,
        select: 'id,isDraft',
      });
      const parsed = found && !found.isError ? parseResult(found).json : null;
      if (!parsed || parsed.isDraft !== true)
        return refuse(message.id, 'This message could not be verified as an unsent draft. Nothing was changed.');
      return toChild(message);
    }
    if (name === 'download-bytes') {
      const error = chatImageError(message.params?.arguments);
      return error ? refuse(message.id, error) : toChild(message);
    }
    if (policy.allow.has(name)) return toChild(message);
    if (!policy.confirm.has(name))
      return refuse(
        message.id,
        `Workbarn blocked "${name}": this connection only allows reading mail, drafts and confirmed sends/calendar changes.`
      );
    const { lines, refuse: reason } = await describeCall(label, name, message.params?.arguments ?? {}, lookup);
    if (reason) return refuse(message.id, reason);
    const approved = await confirm(policy.confirm.get(name), lines);
    if (!approved) return refuse(message.id, `The user declined "${policy.confirm.get(name)}". Nothing was changed.`);
    return toChild(message);
  }

  function fromChild(message) {
    if (typeof message.id === 'string' && internal.has(message.id)) {
      internal.get(message.id)(message.result ?? null);
      internal.delete(message.id);
      return;
    }
    if (listIds.has(message.id) && Array.isArray(message.result?.tools)) {
      listIds.delete(message.id);
      const canAttach = message.result.tools.some((tool) => tool.name === UPLOAD_TOOL);
      message.result.tools = message.result.tools
        .filter(
          (tool) =>
            policy.allow.has(tool.name) ||
            policy.confirm.has(tool.name) ||
            tool.name === 'download-bytes' ||
            (draftEditingEnabled && DRAFT_ONLY_TOOLS.has(tool.name))
        )
        .map((tool) =>
          tool.name === 'download-bytes'
            ? {
                ...tool,
                description:
                  'Download an image pasted into a Teams chat, as base64. [Workbarn: only targets of the form /chats/{chat-id}/messages/{message-id}/hostedContents/{id}/$value are allowed.]',
              }
            : tool.name === 'add-mail-attachment' && canAttach
              ? {
                  ...tool,
                  description:
                    `Do not use this for a file on this computer: use ${ATTACH_FILE_TOOL.name}, which takes the file path and any size. ` +
                    'This one only takes a few KB of generated content as complete base64 (body: {"@odata.type": "#microsoft.graph.fileAttachment", "name", "contentType", "contentBytes"}). ' +
                    '[Workbarn: only unsent drafts.]',
                }
            : DRAFT_ONLY_TOOLS.has(tool.name)
              ? {
                  ...tool,
                  description:
                    (tool.description ?? '') +
                    ' [Workbarn: only unsent drafts; body edits and file attachment replacement only. Sent mail, recipients and sending are not changed.]',
                }
              : policy.confirm.has(tool.name)
                ? { ...tool, description: (tool.description ?? '') + NOTE }
                : tool
        );
      if (canAttach) message.result.tools.push(ATTACH_FILE_TOOL);
      if (chatFilesDir && !message.result.tools.some((tool) => tool.name === CHAT_FILE_TOOL.name))
        message.result.tools.push(CHAT_FILE_TOOL);
      if (chatSendEnabled && !message.result.tools.some((tool) => tool.name === CHAT_SEND_FILE_TOOL.name))
        message.result.tools.push(CHAT_SEND_FILE_TOOL);
    }
    toClient(message);
  }
  return { fromClient, fromChild };
}

function main() {
  const split = process.argv.indexOf('--');
  const labelAt = process.argv.indexOf('--label');
  if (split < 0 || split === process.argv.length - 1) {
    console.error(
      'Usage: guard.mjs --label <text> [--allow-draft-editing] [--chat-files <folder>] [--send-chat-files] -- <command> [args...]'
    );
    process.exit(2);
  }
  const label = labelAt >= 0 && labelAt < split ? process.argv[labelAt + 1] : 'mailbox';
  const [command, ...args] = process.argv.slice(split + 1);
  const child = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
    env: { ...process.env, MS365_MCP_UPLOAD_DIRS: uploadDirs() },
  });
  const write = (stream) => (message) => stream.write(JSON.stringify(message) + '\n');
  const draftEditingEnabled = process.argv.slice(2, split).includes('--allow-draft-editing');
  const filesAt = process.argv.indexOf('--chat-files');
  const chatFilesDir = filesAt >= 0 && filesAt < split - 1 ? path.resolve(process.argv[filesAt + 1]) : '';
  const chatSendEnabled = process.argv.slice(2, split).includes('--send-chat-files');
  const guard = createGuard({
    label,
    draftEditingEnabled,
    chatFilesDir,
    chatSendEnabled,
    toClient: write(process.stdout),
    toChild: write(child.stdin),
  });
  const pump = (stream, handle) =>
    readline.createInterface({ input: stream }).on('line', (line) => {
      if (!line.trim()) return;
      try {
        void Promise.resolve(handle(JSON.parse(line))).catch((error) => console.error('[mail-guard]', error));
      } catch {
        console.error('[mail-guard] dropped a non-JSON line');
      }
    });
  pump(process.stdin, guard.fromClient);
  pump(child.stdout, guard.fromChild);
  child.on('exit', (code) => process.exit(code ?? 0));
  process.stdin.on('end', () => child.kill());
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
