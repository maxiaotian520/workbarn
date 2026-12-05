/**
 * MCP content for the `fleet_op` tool (memory/worker.ts): the op as JSON text
 * plus, when its result carries a host-saved screenshot (messages.md §9.7),
 * the JPEG itself as image content so the AI can look at the screen.
 */

import fs from 'node:fs';
import path from 'node:path';
import { IMAGE_KINDS, SHOTS_DIR } from './resultFiles';
import type { Kind } from '@/common/fleet/types';

export type McpContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/** Screenshots larger than this are not inlined. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Path of the saved screenshot of an op read from the AI API, if any. Only
 *  `<…>\shots\op_*.jpg` files of image kinds are accepted. */
export function screenshotPath(op: unknown): string | null {
  if (!isObject(op) || !IMAGE_KINDS.has(op.kind as Kind) || !isObject(op.result)) return null;
  const output = op.result.output;
  if (typeof output !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }
  const image = isObject(parsed) ? parsed.image : undefined;
  if (typeof image !== 'string' || !path.isAbsolute(image)) return null;
  const okName = /^op_[a-z0-9_]+\.jpg$/i.test(path.basename(image));
  const okDir = path.basename(path.dirname(image)).toLowerCase() === SHOTS_DIR;
  return okName && okDir ? image : null;
}

/** `[text]`, or `[text, image]` when the op has a readable screenshot. */
export function fleetOpContent(value: unknown): McpContent[] {
  const content: McpContent[] = [{ type: 'text', text: JSON.stringify(value) }];
  const file = screenshotPath(isObject(value) ? value.op : undefined);
  if (!file) return content;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) return content;
    content.push({ type: 'image', data: fs.readFileSync(file).toString('base64'), mimeType: 'image/jpeg' });
  } catch {
    // The shot was swept (older than 24 h) or is unreadable: text only.
  }
  return content;
}
