/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

/**
 * The native mode of the in-app browser MCP launcher: a thin stdio ↔ HTTP forwarder to the MCP endpoint inside the
 * Workbarn main process. It starts instantly (Node built-ins only, nothing to download) and one runs per
 * conversation, which is how the endpoint knows which conversation is calling: the launcher names it in a header.
 *
 * It also survives an app restart: when the endpoint is gone or no longer knows the session, the launcher looks the
 * endpoint up again, replays the MCP handshake and repeats the request, so the CLI's connection stays usable.
 */

import http from 'node:http';
import type { Readable, Writable } from 'node:stream';
import type { NativeEndpoint } from './browserServerPort';

export const GROUP_HEADER = 'x-workbarn-group';
const SESSION_HEADER = 'mcp-session-id';
const PROTOCOL_HEADER = 'mcp-protocol-version';

type Json = Record<string, unknown>;
type Reply = { status: number; headers: http.IncomingHttpHeaders; messages: Json[] };

/** Splits a `text/event-stream` into its `data:` payloads. */
export function createSseParser(onData: (data: string) => void): { push(chunk: string): void; end(): void } {
  let buffer = '';
  const flush = (block: string): void => {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''));
    if (data.length) onData(data.join('\n'));
  };
  return {
    push(chunk) {
      buffer += chunk;
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match) return;
        flush(buffer.slice(0, match.index));
        buffer = buffer.slice(match.index + match[0].length);
      }
    },
    end() {
      if (buffer.trim()) flush(buffer);
      buffer = '';
    },
  };
}

export type ProxyOptions = {
  /** Looks the endpoint up (again); `null` when the app is not running. */
  endpoint: () => NativeEndpoint | null;
  /** The conversation this launcher belongs to, or `anon:<id>`. */
  groupId: string;
  input: Readable;
  output: Writable;
  log?: (message: string) => void;
};

export function startStdioHttpProxy(options: ProxyOptions): { done: Promise<void> } {
  const log = options.log ?? ((): void => undefined);
  let endpoint = options.endpoint();
  let sessionId: string | undefined;
  let protocolVersion: string | undefined;
  let initialize: Json | undefined;
  let initialized: Json | undefined;
  let reconnecting: Promise<void> | undefined;
  let replayId = 0;

  const write = (message: Json): void => {
    options.output.write(`${JSON.stringify(message)}\n`);
  };

  /** One HTTP request to the endpoint; replies are handed over as they arrive (a tool call may stream). */
  const send = (
    method: 'POST' | 'DELETE',
    message: Json | undefined,
    onMessage: (reply: Json) => void,
    onHeaders?: (status: number, headers: http.IncomingHttpHeaders) => void
  ): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const target = endpoint;
      if (!target) return reject(new Error('Workbarn is not running.'));
      const body = message ? JSON.stringify(message) : '';
      const request = http.request(
        target.url,
        {
          method,
          headers: {
            authorization: `Bearer ${target.token}`,
            accept: 'application/json, text/event-stream',
            [GROUP_HEADER]: options.groupId,
            ...(message ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
            ...(sessionId ? { [SESSION_HEADER]: sessionId } : {}),
            ...(protocolVersion ? { [PROTOCOL_HEADER]: protocolVersion } : {}),
          },
        },
        (response) => {
          const messages: Json[] = [];
          const take = (raw: string): void => {
            try {
              const parsed = JSON.parse(raw) as Json | Json[];
              for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
                messages.push(item);
                onMessage(item);
              }
            } catch {
              log(`unreadable reply dropped (${raw.slice(0, 80)})`);
            }
          };
          const status = response.statusCode ?? 0;
          const type = String(response.headers['content-type'] ?? '');
          onHeaders?.(status, response.headers);
          response.setEncoding('utf8');
          if (status >= 200 && status < 300 && type.includes('text/event-stream')) {
            const parser = createSseParser(take);
            response.on('data', (chunk: string) => parser.push(chunk));
            response.on('end', () => {
              parser.end();
              resolve({ status, headers: response.headers, messages });
            });
          } else {
            let text = '';
            response.on('data', (chunk: string) => (text += chunk));
            response.on('end', () => {
              if (status >= 200 && status < 300 && text.trim()) take(text);
              resolve({ status, headers: response.headers, messages });
            });
          }
          response.on('error', reject);
        }
      );
      request.on('error', reject);
      request.end(body);
    });

  /** Looks the endpoint up again and repeats the MCP handshake the client did at the start. */
  const reconnect = (): Promise<void> => {
    reconnecting ??= (async () => {
      try {
        endpoint = options.endpoint();
        sessionId = undefined;
        if (!endpoint) throw new Error('Workbarn is not running.');
        if (!initialize) return;
        const reply = await send('POST', { ...initialize, id: `relaunch-${++replayId}` }, () => undefined);
        if (reply.status < 200 || reply.status >= 300)
          throw new Error(`The browser endpoint refused the connection (${reply.status}).`);
        sessionId = String(reply.headers[SESSION_HEADER] ?? '') || undefined;
        if (initialized) await send('POST', initialized, () => undefined);
        log('reconnected to the browser endpoint');
      } finally {
        reconnecting = undefined;
      }
    })();
    return reconnecting;
  };

  const forward = async (message: Json): Promise<void> => {
    const isInitialize = message.method === 'initialize';
    if (isInitialize) initialize = message;
    if (message.method === 'notifications/initialized') initialized = message;
    const hasId = message.id !== undefined && message.id !== null && typeof message.method === 'string';
    let lastError = 'The Workbarn browser is not reachable.';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        if (attempt > 0 && !isInitialize) await reconnect();
        else if (attempt > 0) endpoint = options.endpoint();
        const reply = await send(
          'POST',
          message,
          (item) => {
            // Known before the client can send its next message, which must already carry them.
            const result = isInitialize ? (item.result as { protocolVersion?: unknown } | undefined) : undefined;
            if (typeof result?.protocolVersion === 'string') protocolVersion = result.protocolVersion;
            write(item);
          },
          (status, headers) => {
            if (isInitialize && status >= 200 && status < 300)
              sessionId = String(headers[SESSION_HEADER] ?? '') || undefined;
          }
        );
        if (reply.status >= 200 && reply.status < 300) return;
        lastError = `The Workbarn browser answered with HTTP ${reply.status}.`;
        // 404: the app restarted and no longer knows this session; 401: it has a new token.
        if (reply.status !== 404 && reply.status !== 401) break;
      } catch (error) {
        lastError = `The Workbarn browser is not reachable (${(error as Error)?.message ?? String(error)}). Is Workbarn running?`;
      }
    }
    log(lastError);
    if (hasId) write({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: lastError } });
  };

  const done = new Promise<void>((resolve) => {
    let buffer = '';
    options.input.setEncoding('utf8');
    options.input.on('data', (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const index = buffer.indexOf('\n');
        if (index < 0) return;
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message: Json;
        try {
          message = JSON.parse(line) as Json;
        } catch {
          log('unreadable line from the client dropped');
          continue;
        }
        void forward(message);
      }
    });
    options.input.on('end', () => {
      // The client is gone: end the session on the server (which drops what is still running) and leave.
      const goodbye = sessionId
        ? send('DELETE', undefined, (): undefined => undefined).catch((): undefined => undefined)
        : Promise.resolve(undefined);
      const limit = new Promise<undefined>((settle) => setTimeout(() => settle(undefined), 2000));
      void Promise.race([goodbye, limit]).then(() => resolve());
    });
  });
  return { done };
}
