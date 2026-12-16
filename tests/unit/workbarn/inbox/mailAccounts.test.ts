import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildMailConnection,
  connectionName,
  connectorNode,
  hasOwnOutlookAuth,
  loginCommand,
  loginFailure,
  outlookAuthDir,
} from '@/process/services/workbarn/updates/inbox/mailAccounts';

const root = path.join('D:', 'wb');

describe('mailbox accounts added on the Messages page', () => {
  it('builds a work Outlook mailbox behind mail-guard with a sign-in folder of its own', () => {
    const item = buildMailConnection('outlook-work', 'IT@Example.com', { root, node: 'node.exe', taken: [] });
    expect(item.name).toBe('outlook-it-example-com');
    const { args, env } = item.connection;
    expect(args[0]).toBe(path.join(root, 'runtime', 'mail-guard', 'guard.mjs'));
    expect(args).toContain('--allow-draft-editing');
    const split = args.indexOf('--');
    expect(args.slice(split + 1, split + 3)).toEqual([
      'node.exe',
      path.join(root, 'runtime', 'ms365-mcp', 'node_modules', '@softeria', 'ms-365-mcp-server', 'dist', 'index.js'),
    ]);
    expect(args).toContain('--org-mode');
    expect(args.slice(-2)).toEqual(['--expected-username', 'it@example.com']);
    expect(env.MS365_MCP_TOKEN_CACHE_PATH).toBe(
      path.join(outlookAuthDir(root, 'it@example.com'), '.token-cache.json')
    );
    expect(env.MS365_MCP_USE_KEYTAR).toBe('0');
    expect(hasOwnOutlookAuth(item.connection)).toBe(true);
  });

  it('builds personal Outlook without the organisation mode, and Gmail with its Google client', () => {
    const personal = buildMailConnection('outlook-personal', 'me@outlook.com', { root, node: 'n', taken: [] });
    expect(personal.connection.args).not.toContain('--org-mode');
    expect(personal.connection.args).toContain('mail,calendar');
    const gmail = buildMailConnection('gmail', 'Me@Gmail.com', { root, node: 'n', taken: [] });
    expect(gmail.name).toBe('gmail-me-gmail-com');
    expect(gmail.connection.args).toEqual([
      path.join(root, 'runtime', 'gmail-mcp', 'server.mjs'),
      '--client',
      path.join(root, 'data', 'mcp-auth', 'gmail-oauth-client.json'),
      '--account',
      'me@gmail.com',
    ]);
    expect(() => buildMailConnection('gmail', 'nope', { root, node: 'n', taken: [] })).toThrow('not an email');
  });

  it('numbers a connection name that is taken', () => {
    expect(connectionName('gmail', 'a@b.com', ['gmail-a-b-com', 'gmail-a-b-com-2'])).toBe('gmail-a-b-com-3');
  });

  it('uses the Node.js of an existing mailbox connection, else its own', () => {
    const existing = { command: 'C:\\nodejs\\node.exe', args: ['x\\gmail-mcp\\server.mjs'] };
    expect(connectorNode(root, [{ command: 'other', args: [] }, existing])).toBe('C:\\nodejs\\node.exe');
    expect(connectorNode(root, [])).toBe(path.join(root, 'runtime', 'node.exe'));
  });

  it('signs Microsoft in with the connector itself in the browser, Gmail with its own command', () => {
    const outlook = buildMailConnection('outlook-work', 'a@b.com', { root, node: 'node.exe', taken: [] }).connection;
    const login = loginCommand(outlook);
    expect(login.command).toBe('node.exe');
    expect(login.args[0]).toContain('ms-365-mcp-server');
    expect(login.args.slice(-2)).toEqual(['--login', '--auth-browser']);
    const gmail = { command: 'node.exe', args: ['server.mjs', '--account', 'a@b.com'] };
    expect(loginCommand(gmail)).toEqual({
      command: 'node.exe',
      args: ['server.mjs', '--account', 'a@b.com', '--login'],
    });
  });

  it('signs Microsoft in through msLogin.mjs, which makes the page ask for that mailbox, when it is installed', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-mslogin-'));
    try {
      fs.mkdirSync(path.join(base, 'runtime', 'mail-guard'), { recursive: true });
      const msLogin = path.join(base, 'runtime', 'mail-guard', 'msLogin.mjs');
      fs.writeFileSync(msLogin, '');
      const opts = { root: base, node: 'node.exe', taken: [] };
      const wrapped = buildMailConnection('outlook-work', 'it@example.com', opts).connection;
      const login = loginCommand(wrapped);
      expect(login.command).toBe('node.exe');
      expect(login.args[0]).toBe(msLogin);
      expect(login.args[1]).toContain('ms-365-mcp-server');
      expect(login.args).toContain('--expected-username');
      expect(login.args.slice(-2)).toEqual(['--login', '--auth-browser']);
      const split = wrapped.args.indexOf('--');
      const plain = { command: 'node.exe', args: wrapped.args.slice(split + 2) };
      expect(loginCommand(plain).args[0]).toBe(msLogin);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('reads the sign-in result Microsoft prints while exiting normally', () => {
    expect(loginFailure('Opening browser\n{"success":false,"message":"Expected account not found"}\n')).toBe(
      'Expected account not found'
    );
    expect(loginFailure('{"success":true,"message":"Login successful"}')).toBeNull();
    expect(loginFailure('no result')).toBeNull();
  });

  it('treats a connection that already has its own cache, or is not Microsoft, as separate', () => {
    expect(hasOwnOutlookAuth({ name: 'g', command: 'n', args: ['gmail-mcp/server.mjs'], env: {} })).toBe(true);
    expect(hasOwnOutlookAuth({ name: 'o', command: 'n', args: ['ms-365-mcp-server/dist/index.js'], env: {} })).toBe(
      false
    );
  });
});
