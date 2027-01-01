// Which local files an agent may send through Teams or WhatsApp (user rule 2026-12-15): files under the usual
// folders go straight to the normal send dialog; a file anywhere else first needs a separate "allow this location?"
// dialog. Credential-like files are never sent. The checks use the real path, so a link inside a usual folder that
// points elsewhere counts as "elsewhere".
//
// The usual folders are the folder that holds the Workbarn folder, plus any folders listed (a JSON array of full
// paths) in data\platform\send-roots.json, a local file that is never published.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { confirmWithUser } from './confirm.mjs';

/** This file lives in <Workbarn>\connectors\mail-guard or <Workbarn>\runtime\mail-guard. */
const PLATFORM_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function loadUsualRoots(platformRoot = PLATFORM_ROOT) {
  const roots = [path.dirname(platformRoot)];
  try {
    const extra = JSON.parse(fs.readFileSync(path.join(platformRoot, 'data', 'platform', 'send-roots.json'), 'utf8'));
    if (Array.isArray(extra)) for (const r of extra) if (typeof r === 'string' && path.isAbsolute(r)) roots.push(r);
  } catch {
    // No local list: only the default folder.
  }
  return roots;
}

export const USUAL_ROOTS = loadUsualRoots();
export const MAX_SEND_BYTES = 100 * 1024 * 1024;

// Sign-ins, keys and secrets: refused wherever they are.
const SECRET_DIRS = [/\\data\\mcp-auth(\\|$)/i, /\\\.ssh(\\|$)/i, /\\ms-365-mcp-server(\\|$)/i, /\\\.codex\\auth/i];
const SECRET_NAMES = [
  /^\.env(\..*)?$/i,
  /\.(pem|key|pfx|p12|kdbx|ppk)$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)$/i,
  /^\.?(credentials|token-cache|cache-key)(\.json)?$/i,
  /^\.token-cache\.json$/i,
];

const lower = (p) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
export const isUnder = (file, root) => {
  const f = lower(file);
  const r = lower(root);
  return f.startsWith(r + '\\');
};

export function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

const MIME_TYPES = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  doc: 'application/msword',
  xls: 'application/vnd.ms-excel',
  ppt: 'application/vnd.ms-powerpoint',
  zip: 'application/zip',
  csv: 'text/csv',
  txt: 'text/plain',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  mp4: 'video/mp4',
};

/** MIME type of a mail attachment, from its file name. */
export const mimeType = (name) =>
  MIME_TYPES[path.extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream';

/**
 * Check a file the agent wants to send. Returns { error } or
 * { path (real path), name, size, outside (true when not under a usual folder) }.
 */
export function checkSendFile(filePath, { roots = USUAL_ROOTS, maxBytes = MAX_SEND_BYTES } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) return { error: 'A file path is required.' };
  if (!path.isAbsolute(filePath)) return { error: 'Use the full (absolute) path of the file.' };
  let real;
  try {
    real = fs.realpathSync.native(filePath);
  } catch {
    return { error: `File not found: ${filePath}` };
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    return { error: `File not found: ${filePath}` };
  }
  if (!stat.isFile()) return { error: 'Only a single file can be sent, not a folder.' };
  if (stat.size === 0) return { error: 'The file is empty.' };
  if (stat.size > maxBytes) return { error: `The file is larger than ${formatSize(maxBytes)}.` };
  const name = path.basename(real);
  if (SECRET_DIRS.some((re) => re.test(real)) || SECRET_NAMES.some((re) => re.test(name)))
    return { error: 'Workbarn never sends sign-in, key or secret files.' };
  return { path: real, name, size: stat.size, outside: !roots.some((root) => isUnder(real, root)) };
}

/**
 * For a file outside the usual folders: the separate "allow this location?" dialog. Resolves true when the file
 * is inside a usual folder (no dialog) or the user clicked Yes.
 */
export async function allowLocation(file, { service, confirm = confirmWithUser, roots = USUAL_ROOTS } = {}) {
  if (!file.outside) return true;
  return confirm(`Allow a file from another folder`, [
    `An agent wants to send a file through ${service} from outside the usual folders`,
    `(${roots.join(', ')}).`,
    '',
    `File: ${file.name}`,
    `Folder: ${path.dirname(file.path)}`,
    `Size: ${formatSize(file.size)}`,
    '',
    'Yes allows this one file; the send itself is confirmed in the next dialog.',
  ]);
}

/** Dialog lines describing the file, shared by the Teams and WhatsApp send dialogs. */
export const fileLines = (file) => [
  `File: ${file.name}`,
  `Size: ${formatSize(file.size)}`,
  `From: ${path.dirname(file.path)}${file.outside ? '  (outside the usual folders)' : ''}`,
];
