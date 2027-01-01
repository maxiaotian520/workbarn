// Message text for Gmail drafts: plain text, or HTML with a plain-text alternative (multipart/alternative).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_BODY_FILE = 2 * 1024 * 1024;
const BODY_FILE_TYPES = new Set(['.txt', '.md', '.html', '.htm']);
const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export const encodeHeader = (value) =>
  /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value).toString('base64')}?=`;
const base64Lines = (value) =>
  Buffer.from(value)
    .toString('base64')
    .match(/.{1,76}/g)
    ?.join('\r\n') ?? '';

/** Readable plain text for an HTML body: one line per block or table row, cells separated by tabs. */
export function htmlToText(html) {
  return String(html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/<\/(td|th)>/gi, '\t')
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h[1-6]|table|ul|ol)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, code) => {
      if (code[0] !== '#') return ENTITIES[code.toLowerCase()] ?? whole;
      const point = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    })
    .replace(/ *\t */g, '\t')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Read a mail body from a local text or HTML file (UTF-8). */
export function readBodyFile(file) {
  if (!path.isAbsolute(file)) throw new Error(`"${file}" must be an absolute path.`);
  if (!BODY_FILE_TYPES.has(path.extname(file).toLowerCase()))
    throw new Error('Only .txt, .md, .html and .htm files can be used as a mail body.');
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > MAX_BODY_FILE) throw new Error(`"${file}" must be a file of at most 2 MB.`);
  return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
}

const newBoundary = () => `workbarn-${crypto.randomBytes(12).toString('hex')}`;
// Gmail reads the plain parameter (as an encoded word) and ignores the standard `*=` form; other programs read that one.
const fileNameParameters = (key, name) => {
  if (/^[\x20-\x7e]*$/.test(name) && !/["\\]/.test(name)) return `${key}="${name}"`;
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const word = `${key}="=?UTF-8?B?${Buffer.from(name).toString('base64')}?="`;
  // A mail line holds at most 998 characters.
  return encoded.length > 900 ? word : `${word};\r\n ${key}*=UTF-8''${encoded}`;
};
const attachmentPart = ({ name, type, content }) => [
  `Content-Type: ${type}; ${fileNameParameters('name', name)}`,
  `Content-Disposition: attachment; ${fileNameParameters('filename', name)}`,
  'Content-Transfer-Encoding: base64',
  '',
  base64Lines(content),
];

/**
 * RFC 822 text of a draft. With `html`, the message carries both the HTML and a plain-text version (`text`, or
 * one derived from the HTML) so every mail program can show it. `attachments` are { name, type, content (Buffer) }.
 */
export function buildMessage({ to, cc, subject = '', text = '', html = '', replyHeaders = [], attachments = [] }) {
  for (const [name, value] of [
    ['to', to],
    ['cc', cc ?? ''],
  ])
    if (/[\r\n]/.test(value)) throw new Error(`"${name}" must be a single line of addresses.`);
  const lines = [
    `To: ${to}`,
    ...(cc ? [`Cc: ${cc}`] : []),
    `Subject: ${encodeHeader(subject)}`,
    ...replyHeaders,
    'MIME-Version: 1.0',
  ];
  const part = (type, content) => [
    `Content-Type: ${type}; charset=UTF-8`,
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(content),
  ];
  const multipart = (kind, parts) => {
    const boundary = newBoundary();
    return [
      `Content-Type: multipart/${kind}; boundary="${boundary}"`,
      '',
      ...parts.flatMap((content) => [`--${boundary}`, ...content]),
      `--${boundary}--`,
      '',
    ];
  };
  const body = html
    ? multipart('alternative', [part('text/plain', text || htmlToText(html)), part('text/html', html)])
    : part('text/plain', text);
  return [
    ...lines,
    ...(attachments.length ? multipart('mixed', [body, ...attachments.map(attachmentPart)]) : body),
  ].join('\r\n');
}
