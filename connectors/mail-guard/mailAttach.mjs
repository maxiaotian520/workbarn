// attach-file-to-draft: put a file from this computer on an unsent Outlook draft by its path. The connector behind the
// guard reads the file from disk and uploads it itself (in one request below 3 MB, in pieces above), so the bytes never
// pass through the agent as base64 text, which only worked for very small files. That connector tool stays hidden from
// the agent: here the message must be an unsent draft and the file must pass the same checks as a file sent in Teams.
// Nothing leaves the mailbox: sending still needs the user's "Yes", and that dialog lists the attachments.
import { allowLocation, checkSendFile, formatSize, mimeType } from './sendFile.mjs';

/** The connector's own tool; it only exists when MS365_MCP_UPLOAD_DIRS is set for the connector. */
export const UPLOAD_TOOL = 'upload-attachment-from-file';
/** Microsoft's limit for one attachment. */
export const MAX_ATTACH_BYTES = 150 * 1024 * 1024;
/** Many mail systems refuse messages above this size. */
const USUAL_MAIL_LIMIT = 25 * 1024 * 1024;
const UPLOAD_TIMEOUT_MS = 15 * 60_000;

export const ATTACH_FILE_TOOL = {
  name: 'attach-file-to-draft',
  description:
    'Attach a file from this computer to an unsent Outlook draft by its path. Use this for every attachment, small or ' +
    'large (up to 150 MB): the file is read straight from disk, never passed as base64. messageId is the id of the ' +
    'draft (from create-draft-email, create-reply-draft, ...); path is the full path of the file; call it once per ' +
    'file. Recipients often cannot receive mail above 25 MB. [Workbarn: only unsent drafts, nothing is sent; files ' +
    'outside the usual folders first need the user’s approval; sign-in, key and secret files are never attached.]',
  inputSchema: {
    type: 'object',
    properties: {
      messageId: { type: 'string', description: 'Id of the unsent draft.' },
      path: { type: 'string', description: 'Full path of the file on this computer.' },
    },
    required: ['messageId', 'path'],
    additionalProperties: false,
  },
};

/** Folders the connector may read from: every local drive, because the guard has already checked the exact file. */
export const uploadDirs = () => [...'CDEFGHIJKLMNOPQRSTUVWXYZAB'].map((letter) => `${letter}:\\`).join(';');

export function attachArgsError(args) {
  if (!args || typeof args !== 'object') return 'messageId and path are required.';
  if (Object.keys(args).some((key) => !['messageId', 'path'].includes(key)))
    return 'Only messageId and path are allowed.';
  if (typeof args.messageId !== 'string' || !args.messageId.trim() || /[/\\?#%]|\.\./.test(args.messageId))
    return 'A valid messageId is required.';
  return null;
}

const parse = (result) => {
  const text = (result?.content ?? []).map((item) => item.text ?? '').join('\n');
  try {
    return { text, json: result?.isError ? null : JSON.parse(text) };
  } catch {
    return { text, json: null };
  }
};

/** Attachments of a message as { name, size }, or null when they could not be read. */
export async function listAttachments(lookup, messageId) {
  const { json } = parse(
    await lookup('list-mail-attachments', { messageId, select: ['id', 'name', 'size', 'isInline'] })
  );
  return Array.isArray(json?.value) ? json.value : null;
}

/** The line about attachments in the "Send email" dialog. */
export function attachmentLine(list) {
  if (!list) return 'Attachments: (could not be checked)';
  const files = list.filter((item) => !item.isInline);
  if (!files.length) return 'Attachments: none';
  const shown = files.slice(0, 10).map((item) => `${String(item.name).slice(0, 120)} (${formatSize(item.size ?? 0)})`);
  return `Attachments (${files.length}): ${shown.join(', ')}${files.length > shown.length ? ', …' : ''}`;
}

/** Returns { text } once the file is on the draft, or { error }. */
export async function attachFileToDraft({ args, lookup, confirm, checkFile = checkSendFile }) {
  const argsError = attachArgsError(args);
  if (argsError) return { error: argsError };
  const file = checkFile(args.path, { maxBytes: MAX_ATTACH_BYTES });
  if (file.error) return { error: `Nothing was attached. ${file.error}` };
  const draft = parse(await lookup('get-mail-message', { messageId: args.messageId, select: 'id,isDraft' })).json;
  if (draft?.isDraft !== true)
    return { error: 'This message could not be verified as an unsent draft. Nothing was attached.' };
  const before = await listAttachments(lookup, args.messageId);
  if (!(await allowLocation(file, { service: 'Outlook', confirm })))
    return { error: 'The user did not allow a file from that folder. Nothing was attached.' };

  const result = await lookup(
    UPLOAD_TOOL,
    {
      target: `/me/messages/${args.messageId}/attachments`,
      filePath: file.path,
      contentType: mimeType(file.name),
    },
    UPLOAD_TIMEOUT_MS
  );
  const upload = parse(result);
  if (!upload.json)
    return {
      error: result
        ? `The file could not be attached: ${upload.text.slice(0, 400)}`
        : 'The upload did not finish within 15 minutes. Check the draft with list-mail-attachments before trying again.',
    };
  // Ask the mailbox itself: an upload in pieces returns no attachment id.
  const known = new Set((before ?? []).map((item) => item.id));
  const after = await listAttachments(lookup, args.messageId);
  const fresh = (after ?? []).filter((item) => !known.has(item.id));
  // The mailbox may store a cleaned-up file name; then the one new attachment is this file.
  const added = fresh.find((item) => item.name === file.name) ?? (before && fresh.length === 1 ? fresh[0] : undefined);
  if (!added)
    return {
      error:
        'The upload finished, but the file could not be seen on the draft. Check it with list-mail-attachments before trying again.',
    };
  return {
    text: JSON.stringify({
      attached: true,
      name: added.name,
      bytes: file.size,
      attachmentId: added.id,
      attachmentsOnDraft: after.filter((item) => !item.isInline).map((item) => item.name),
      ...(file.size > USUAL_MAIL_LIMIT
        ? { note: 'Larger than 25 MB: the sending or receiving mail system may refuse this message.' }
        : {}),
    }),
  };
}
