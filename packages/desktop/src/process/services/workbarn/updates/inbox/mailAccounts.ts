/**
 * Mailbox accounts the user adds by hand on the Messages page, and the sign-in storage of Outlook mailboxes.
 *
 * Each Outlook mailbox keeps its Microsoft sign-in in its own folder (`data/mcp-auth/ms365/<address>/`). The
 * Microsoft 365 connector otherwise keeps every account in one shared cache, and a sign-in that picks the wrong account
 * is thrown away together with that account's saved sign-in, which then logs another mailbox out (2026-12-15).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { InboxAccountKind } from '@/common/platformTypes';
import type { ConnectionAdmin, MailConnection } from '../MailInboxService';

/** What the user can add: a work or school Microsoft account, a personal Microsoft account, or Gmail. */
export type MailAccountKind = InboxAccountKind;
export const MAIL_ACCOUNT_KINDS: readonly MailAccountKind[] = ['outlook-work', 'outlook-personal', 'gmail'];

/** A connection to create in Workbarn's backend. */
export type NewConnection = { name: string; description: string; connection: MailConnection };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Microsoft Graph permissions a work mailbox asks for (the ones an organisation's users can grant themselves). */
const WORK_SCOPES = 'Mail.ReadWrite Mail.Send MailboxSettings.Read User.Read';

export const normalizeEmail = (value: string): string => value.trim().toLowerCase();
export const isEmail = (value: string): boolean => EMAIL.test(normalizeEmail(value));

const isMicrosoft = (connection: Pick<MailConnection, 'args'>): boolean =>
  connection.args.some((arg) => /ms-365-mcp-server/.test(arg.replaceAll('\\', '/')));

/** The folder that holds one Outlook mailbox's own Microsoft sign-in. */
export const outlookAuthDir = (root: string, email: string): string =>
  path.join(root, 'data', 'mcp-auth', 'ms365', normalizeEmail(email).replace(/[^a-z0-9@._-]/g, '_'));

/** Environment that points the Microsoft 365 connector at the mailbox's own sign-in files (no shared credential store). */
export function outlookAuthEnv(root: string, email: string): Record<string, string> {
  const dir = outlookAuthDir(root, email);
  return {
    MS365_MCP_TOKEN_CACHE_PATH: path.join(dir, '.token-cache.json'),
    MS365_MCP_SELECTED_ACCOUNT_PATH: path.join(dir, '.selected-account.json'),
    MS365_MCP_USE_KEYTAR: '0',
  };
}

/** Whether an Outlook connection already keeps its sign-in apart from the other mailboxes. */
export const hasOwnOutlookAuth = (connection: MailConnection): boolean =>
  !isMicrosoft(connection) || Boolean(connection.env.MS365_MCP_TOKEN_CACHE_PATH);

/**
 * The program that signs a connection in. A connection wrapped by mail-guard (`guard.mjs … -- <connector> …`) signs in
 * with the connector itself, so its result line is not taken for MCP traffic; Microsoft opens the browser instead of
 * printing a device code nobody would see. Microsoft goes through mail-guard's `msLogin.mjs`, which makes the sign-in
 * page ask for the mailbox's password: otherwise the browser answers with the Windows account and signs in as another
 * mailbox, which the connector then rejects.
 */
export function loginCommand(connection: Pick<MailConnection, 'command' | 'args'>): {
  command: string;
  args: string[];
} {
  const split = connection.args.indexOf('--');
  const guard = (connection.args[0] ?? '').replaceAll('\\', '/');
  const wrapped = split >= 0 && /mail-guard/.test(guard);
  const [command, ...args] = wrapped ? connection.args.slice(split + 1) : [connection.command, ...connection.args];
  if (!isMicrosoft(connection)) return { command, args: [...args, '--login'] };
  const entry = args.findIndex((arg) => /ms-365-mcp-server/.test(arg.replaceAll('\\', '/')));
  // <runtime>/ms365-mcp/node_modules/@softeria/ms-365-mcp-server/dist/index.js → <runtime>
  const runtime = wrapped
    ? path.dirname(path.dirname(connection.args[0]))
    : path.resolve(args[entry], '..', '..', '..', '..', '..', '..');
  const msLogin = path.join(runtime, 'mail-guard', 'msLogin.mjs');
  const login = ['--login', '--auth-browser'];
  if (entry < 0 || !fs.existsSync(msLogin)) return { command, args: [...args, ...login] };
  return { command, args: [...args.slice(0, entry), msLogin, ...args.slice(entry), ...login] };
}

/**
 * The result line the Microsoft connector prints after signing in (`{"success":false,"message":…}` when the sign-in
 * did not work, while it still exits with 0); null when there is none.
 */
export function loginFailure(output: string): string | null {
  for (const line of output.split('\n').toReversed()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed) as { success?: unknown; message?: unknown };
      if (parsed.success === false) return typeof parsed.message === 'string' ? parsed.message : 'Sign-in failed.';
      if (parsed.success === true) return null;
    } catch {
      // Not the result line.
    }
  }
  return null;
}

/** Connection name for a new mailbox: `outlook-it-example-com`, numbered when taken. */
export function connectionName(kind: MailAccountKind, email: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const slug = normalizeEmail(email)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const base = `${kind === 'gmail' ? 'gmail' : 'outlook'}-${slug}`;
  if (!used.has(base)) return base;
  for (let index = 2; ; index++) if (!used.has(`${base}-${index}`)) return `${base}-${index}`;
}

/**
 * The Node.js that runs a new mailbox's connector: the one an existing Outlook or Gmail connection uses (the
 * connectors' native modules are built for it), else Workbarn's own.
 */
export function connectorNode(root: string, connections: Pick<MailConnection, 'command' | 'args'>[]): string {
  const existing = connections.find((item) =>
    item.args.some((arg) => /ms-365-mcp-server|gmail-mcp/.test(arg.replaceAll('\\', '/')))
  );
  return existing?.command ?? path.join(root, 'runtime', 'node.exe');
}

/**
 * The connection for a new mailbox, built like the ones Workbarn already has: Outlook goes through mail-guard (sending
 * needs the user's confirmation), Gmail uses Workbarn's own Gmail connector and Google client.
 */
export function buildMailConnection(
  kind: MailAccountKind,
  rawEmail: string,
  options: { root: string; node: string; taken: Iterable<string> }
): NewConnection {
  const email = normalizeEmail(rawEmail);
  if (!isEmail(email)) throw new Error(`"${rawEmail}" is not an email address.`);
  const runtime = path.join(options.root, 'runtime');
  const name = connectionName(kind, email, options.taken);
  if (kind === 'gmail') {
    return {
      name,
      description: `Gmail (${email}) via Gmail API, added on the Messages page`,
      connection: {
        name,
        command: options.node,
        args: [
          path.join(runtime, 'gmail-mcp', 'server.mjs'),
          '--client',
          path.join(options.root, 'data', 'mcp-auth', 'gmail-oauth-client.json'),
          '--account',
          email,
        ],
        env: {},
      },
    };
  }
  const work = kind === 'outlook-work';
  const label = `${work ? 'Work' : 'Personal'} Outlook (${email})`;
  const microsoft = [
    options.node,
    path.join(runtime, 'ms365-mcp', 'node_modules', '@softeria', 'ms-365-mcp-server', 'dist', 'index.js'),
    ...(work ? ['--org-mode', '--preset', 'mail', '--allowed-scopes', WORK_SCOPES] : ['--preset', 'mail,calendar']),
    '--expected-username',
    email,
  ];
  return {
    name,
    description: `${label}: mail through the Workbarn mail guard (sending needs a dialog confirmation), added on the Messages page`,
    connection: {
      name,
      command: options.node,
      args: [
        path.join(runtime, 'mail-guard', 'guard.mjs'),
        '--label',
        label,
        '--allow-draft-editing',
        '--',
        ...microsoft,
      ],
      env: outlookAuthEnv(options.root, email),
    },
  };
}

type BackendServer = { id: string; name: string; transport: Record<string, unknown> };

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** One JSON request to the backend; a failure carries the status and the start of the answer. */
async function send(method: string, url: string, body?: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Backend request failed: HTTP ${response.status} ${text.slice(0, 200)}`.trim());
  return text ? (JSON.parse(text) as unknown) : null;
}

/**
 * Adds, changes and removes mailbox connections through Workbarn's backend (`/api/mcp/servers`), the same store the
 * Settings → Tools page uses, so a mailbox added here is also a connection conversations can pick.
 */
export function backendConnectionAdmin(
  port: () => number | undefined,
  root: string,
  connections: () => Promise<MailConnection[]>
): ConnectionAdmin {
  const base = (): string => {
    const value = port();
    if (!value) throw new Error('The conversation backend is not ready.');
    return `http://127.0.0.1:${value}/api/mcp/servers`;
  };
  const servers = async (): Promise<BackendServer[]> => {
    const body = await send('GET', base());
    const list = Array.isArray(body) ? body : Array.isArray(record(body).data) ? (record(body).data as unknown[]) : [];
    return list.map((item) => {
      const server = record(item);
      return { id: String(server.id ?? ''), name: String(server.name ?? ''), transport: record(server.transport) };
    });
  };
  const byName = async (name: string): Promise<MailConnection> => {
    const found = (await connections()).find((item) => item.name === name);
    if (!found) throw new Error(`The connection "${name}" was not saved.`);
    return found;
  };
  return {
    build: (kind, email, existing) =>
      buildMailConnection(kind, email, {
        root,
        node: connectorNode(root, existing),
        taken: existing.map((item) => item.name),
      }),
    async create(item) {
      const { connection } = item;
      await send('POST', base(), {
        name: item.name,
        description: item.description,
        transport: { type: 'stdio', command: connection.command, args: connection.args, env: connection.env },
      });
      return byName(item.name);
    },
    async remove(connection) {
      const server = (await servers()).find((item) => item.name === connection.name);
      if (server) await send('DELETE', `${base()}/${encodeURIComponent(server.id)}`);
      const cache = connection.env.MS365_MCP_TOKEN_CACHE_PATH;
      // Only the sign-in folder Workbarn made for this mailbox, never anything else.
      if (cache && path.dirname(path.dirname(cache)) === path.join(root, 'data', 'mcp-auth', 'ms365'))
        fs.rmSync(path.dirname(cache), { recursive: true, force: true });
    },
    async setEnv(connection, env) {
      const server = (await servers()).find((item) => item.name === connection.name);
      if (!server) throw new Error(`The connection "${connection.name}" no longer exists.`);
      await send('PUT', `${base()}/${encodeURIComponent(server.id)}`, { transport: { ...server.transport, env } });
      return byName(connection.name);
    },
    outlookEnv: (email) => outlookAuthEnv(root, email),
  };
}
