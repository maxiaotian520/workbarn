import fs from 'node:fs';
import path from 'node:path';
import type { IntelStore, MailRow } from '../store/IntelStore';
import { SENDER } from './gate';

/** What the sender needs of the Gmail connection. */
export type MailTools = {
  /** Version the connection reports; one that does not know unattended senders is never used. */
  version: string;
  call: (tool: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
  close: () => Promise<void>;
};
export type OpenMail = () => Promise<MailTools>;

const MINIMUM = [1, 1];
export const supportsUnattended = (version: string): boolean => {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > MINIMUM[0] || (major === MINIMUM[0] && minor >= MINIMUM[1]);
};

/**
 * Starts the user's own Gmail connector as the unattended sender `intelligence`. In that mode the connector sends only
 * what the user's rule for this sender allows and refuses everything else; it never opens a confirmation dialog.
 */
export function gmailConnection(root: string, account: string): OpenMail {
  return async () => {
    const server = path.join(root, 'runtime', 'gmail-mcp', 'server.mjs');
    const client = path.join(root, 'data', 'mcp-auth', 'gmail-oauth-client.json');
    if (!fs.existsSync(server) || !fs.existsSync(client)) throw new Error('The Gmail connection is not installed.');
    const [{ Client }, { StdioClientTransport }] = await Promise.all([
      import('@modelcontextprotocol/sdk/client/index.js'),
      import('@modelcontextprotocol/sdk/client/stdio.js'),
    ]);
    const mcp = new Client({ name: 'workbarn-intelligence', version: '1.0.0' });
    await mcp.connect(
      new StdioClientTransport({
        command: path.join(root, 'runtime', 'node.exe'),
        args: [server, '--client', client, '--account', account, '--unattended', SENDER],
        stderr: 'ignore',
      }),
      { timeout: 30_000 }
    );
    return {
      version: mcp.getServerVersion()?.version ?? '',
      call: async (tool, args) => {
        const result = await mcp.callTool({ name: tool, arguments: args }, undefined, { timeout: 60_000 });
        const content = Array.isArray(result.content) ? (result.content as { type?: string; text?: string }[]) : [];
        return {
          text: content.map((part) => (part.type === 'text' ? (part.text ?? '') : '')).join('\n'),
          isError: result.isError === true,
        };
      },
      close: () => mcp.close(),
    };
  };
}

const MINUTE = 60_000;
/** A flash report older than this is no flash any more; its events are in the evening report. */
export const FLASH_LIMIT = 6 * 60 * MINUTE;
const DAILY_LIMIT = 16 * 60 * MINUTE;
export const limitOf = (kind: MailRow['kind']): number => (kind === 'flash' ? FLASH_LIMIT : DAILY_LIMIT);

/**
 * Sends one queued mail. The state is written before each step, so a crash never leads to a blind second send: a mail
 * whose outcome is unknown is first looked up in "Sent" by its reference, and only the very same draft is sent again
 * (Gmail sends a draft once; afterwards it no longer exists).
 */
export async function deliver(
  store: IntelStore,
  mail: MailRow,
  account: string,
  tools: MailTools,
  now: () => Date
): Promise<void> {
  const stamp = (): string => now().toISOString();
  const sent = (): void =>
    store.updateMail(mail.key, { state: 'sent', sent_at: stamp(), next_try_at: null, error: '' });
  const later = (error: string, state: 'failed' | 'sending'): void => {
    const age = now().getTime() - Date.parse(mail.created_at);
    const tries = mail.tries + 1;
    if (state === 'failed' && age > limitOf(mail.kind)) {
      store.updateMail(mail.key, { state: 'held', tries, next_try_at: null, error: clean(error) });
      return;
    }
    const wait = Math.min(60, 2 ** Math.min(tries, 6)) * MINUTE;
    store.updateMail(mail.key, {
      state,
      tries,
      error: clean(error),
      next_try_at: new Date(now().getTime() + wait).toISOString(),
    });
  };
  if (!supportsUnattended(tools.version))
    return later('The installed Gmail connector is too old to send unattended; it needs an update.', 'failed');
  let unknown = mail.state === 'sending';
  let draft = mail.draft_id;
  try {
    if (unknown && (await inSent(tools, mail.ref))) return sent();
    if (!draft) {
      const created = await tools.call('gmail_create_draft', {
        to: account,
        subject: mail.subject,
        html: mail.html,
        body: mail.text,
      });
      draft = /draft_id: ([\w-]+)/.exec(created.text)?.[1] ?? '';
      if (created.isError || !draft) return later(created.text || 'Gmail did not create the draft.', 'failed');
    }
    store.updateMail(mail.key, { state: 'sending', draft_id: draft });
    unknown = true;
    const answer = await tools.call('gmail_send_draft', { draft_id: draft });
    if (!answer.isError) return sent();
    if (answer.text.startsWith('Not sent: ')) {
      // The gate refused: nothing went out, and asking again today would be refused again.
      store.updateMail(mail.key, { state: 'held', next_try_at: null, error: clean(answer.text) });
      return;
    }
    if (/Gmail API 404/.test(answer.text) && (await inSent(tools, mail.ref))) return sent();
    later(answer.text, /Gmail API 4\d\d|invalid_grant|expired|not signed in/i.test(answer.text) ? 'failed' : 'sending');
  } catch (error) {
    later(error instanceof Error ? error.message : String(error), unknown ? 'sending' : 'failed');
  }
}

const inSent = async (tools: MailTools, ref: string): Promise<boolean> => {
  const found = await tools.call('gmail_search', { query: `in:sent newer_than:3d "${ref}"`, max_results: 5 });
  if (found.isError) throw new Error(found.text);
  return found.text.includes(ref);
};
const clean = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 300);
