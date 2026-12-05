/**
 * The in-app browser as a conversation's own MCP server.
 *
 * WorkbarnCore only gives a conversation its builtin MCP rows when they are selected for it, and Workbarn's start
 * pages have no such selector — so an ordinary conversation had no browser tools at all (only Messages attached
 * them itself) and its agent fell back to outside browser windows. Workbarn therefore attaches the browser to
 * every Claude Code / Codex conversation itself: to new ones when they are created (`KnowledgeService.prepare`) and
 * to existing ones at start-up (`conversationUpgrade`), the same two places as its memory server.
 *
 * Every entry also says whose it is, because some CLIs (Codex) start MCP servers with a cleaned env and the
 * launcher then cannot see which conversation it serves: an existing conversation's entry carries its id, a new
 * one — it has no id before WorkbarnCore creates it — a key that is linked to the id when the creation is answered.
 *
 * This file has no Electron import: the paths come from the caller.
 */

import fs from 'node:fs';
import path from 'node:path';
import { BUILTIN_BROWSER_MCP_NAME } from '@/common/config/constants';

export const BROWSER_SERVER_NAME = BUILTIN_BROWSER_MCP_NAME;
export const BROWSER_SERVER_ID = 'workbarn-browser-row';

/** A session MCP server as WorkbarnCore stores it on a conversation. */
export type BrowserSessionServer = { id: string; name: string; transport: Record<string, unknown> };

/** Whose launcher an entry is: the conversation's id, or the key of a conversation that is being created. */
export type BrowserCaller = { group?: string; caller?: string };

/** The env var a new conversation's key travels in; `callerKeyOf` reads it back from the created conversation. */
export const BROWSER_CALLER_ENV = 'WORKBARN_BROWSER_CALLER';
export const BROWSER_GROUP_ENV = 'WORKBARN_BROWSER_GROUP';

/**
 * What conversations are given:
 *  - `server`: the launcher of the current release (every install moves its script) for one conversation,
 *    refreshed on conversations that already have the browser;
 *  - `attach`: also added to conversations that do not have it yet (the native engine is on and agents may control
 *    the browser). With the legacy engine nothing is added; those conversations keep what they have.
 */
export type BrowserAttachment = { server: (caller?: BrowserCaller) => BrowserSessionServer; attach: boolean };

export function browserSessionServer(input: {
  /** Full path of the launcher script (`builtin-mcp-browser.js`) of this release. */
  script: string;
  platformRoot: string;
  /** The endpoint file of the native engine; the launcher needs it under CLIs that clean the env of MCP servers. */
  discovery?: string;
  caller?: BrowserCaller;
}): BrowserSessionServer {
  // Workbarn's own node, like its memory server: a CLI's PATH is not ours to rely on.
  const node = path.join(input.platformRoot, 'runtime', 'node.exe');
  return {
    id: BROWSER_SERVER_ID,
    name: BROWSER_SERVER_NAME,
    transport: {
      type: 'stdio',
      command: fs.existsSync(node) ? node : 'node',
      args: [input.script],
      env: {
        ...(input.discovery ? { WORKBARN_BROWSER_DISCOVERY: input.discovery } : {}),
        ...(input.caller?.group ? { [BROWSER_GROUP_ENV]: input.caller.group } : {}),
        ...(input.caller?.caller ? { [BROWSER_CALLER_ENV]: input.caller.caller } : {}),
      },
    },
  };
}

const rows = (value: unknown): Array<Record<string, unknown>> =>
  Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    : [];

/**
 * A conversation's session servers with the browser brought up to date: the one current entry instead of whatever
 * browser entry it had (Messages used to attach the backend's row), added when `attach` says so, or taken out when
 * the user switched the browser connection off. Returns `null` when nothing changes.
 */
export function withBrowserServer(
  servers: unknown,
  attachment: BrowserAttachment | undefined,
  enabled = true,
  caller?: BrowserCaller
): Array<Record<string, unknown>> | null {
  const current = rows(servers);
  const own = current.filter((row) => row.name === BROWSER_SERVER_NAME);
  const others = current.filter((row) => row.name !== BROWSER_SERVER_NAME);
  if (!enabled) return own.length ? others : null;
  if (!attachment || (!own.length && !attachment.attach)) return null;
  const server = attachment.server(caller);
  const upToDate =
    own.length === 1 &&
    own[0].id === server.id &&
    JSON.stringify(own[0].transport) === JSON.stringify(server.transport);
  return upToDate ? null : [...others, server];
}

/** The key a conversation was created with, read from its session servers (see `BROWSER_CALLER_ENV`). */
export function callerKeyOf(servers: unknown): string | undefined {
  const transport = rows(servers).find((row) => row.name === BROWSER_SERVER_NAME)?.transport as
    | { env?: Record<string, unknown> }
    | undefined;
  const key = transport?.env?.[BROWSER_CALLER_ENV];
  return typeof key === 'string' && key ? key : undefined;
}
