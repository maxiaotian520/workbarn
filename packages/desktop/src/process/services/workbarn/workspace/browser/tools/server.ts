/**
 * The MCP endpoint of the browser tools: a local HTTP server inside the main process (127.0.0.1, random port, a
 * random path and a token). Every agent connection is its own MCP session; the `workbarn-browser` launcher of a
 * conversation forwards its stdio to it and names the conversation in a header, which becomes the tool group.
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, isInitializeRequest, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ANON_GROUP_PREFIX, type BrowserMcpEndpoint, type ToolContext, type ToolDef, type ToolResult } from '../types';
import { BROWSER_INSTRUCTIONS } from './registry';

export type BrowserMcpServerOptions = {
  tools: () => ToolDef[];
  call: (name: string, args: Record<string, unknown>, context: ToolContext) => Promise<ToolResult>;
  log?: (message: string) => void;
};

/** Request header in which the launcher names its conversation. */
export const GROUP_HEADER = 'x-workbarn-group';
export const SERVER_NAME = 'workbarn-browser';
const SERVER_VERSION = '2.0.0';
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const GROUP_PATTERN = /^[\w.:@-]{1,200}$/;

type Session = { transport: StreamableHTTPServerTransport; server: Server; groupId: string };

async function readBody(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error('Request too large.');
    chunks.push(chunk as Buffer);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  return body ? JSON.parse(body) : undefined;
}

const sendJson = (response: http.ServerResponse, status: number, value: unknown): void => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
};

const rpcError = (code: number, message: string, id: unknown = null): unknown => ({
  jsonrpc: '2.0',
  error: { code, message },
  id,
});

const sameSecret = (given: string, expected: string): boolean => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** The conversation a connection speaks for; an unknown one gets its own anonymous group. */
export function groupOf(header: string | string[] | undefined, fallbackId: string): string {
  const value = (Array.isArray(header) ? header[0] : header)?.trim();
  return value && GROUP_PATTERN.test(value) ? value : `${ANON_GROUP_PREFIX}${fallbackId}`;
}

function sessionServer(options: BrowserMcpServerOptions, context: ToolContext): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: BROWSER_INSTRUCTIONS }
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: options.tools().map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: { type: 'object' as const, ...tool.inputSchema },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    let result: ToolResult;
    try {
      result = await options.call(request.params.name, request.params.arguments ?? {}, context);
    } catch (error) {
      result = { text: (error as Error)?.message ?? String(error), isError: true };
    }
    return {
      content: [
        { type: 'text' as const, text: result.text },
        ...(result.images ?? []).map((image) => ({
          type: 'image' as const,
          data: image.data,
          mimeType: image.mimeType,
        })),
      ],
      ...(result.isError ? { isError: true } : {}),
    };
  });
  return server;
}

/**
 * Starts the endpoint. `tools` and `call` are only used when an agent actually asks, so this is safe before the
 * Electron app is ready.
 */
export async function startBrowserMcpServer(options: BrowserMcpServerOptions): Promise<BrowserMcpEndpoint> {
  const secret = randomBytes(18).toString('hex');
  const token = randomBytes(24).toString('hex');
  const sessions = new Map<string, Session>();
  const log = (message: string): void =>
    (options.log ?? ((line: string) => console.log(line)))(`[BrowserMcp] ${message}`);

  const handle = async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    const parts = new URL(request.url ?? '/', 'http://127.0.0.1').pathname.split('/').filter(Boolean);
    if (parts.length !== 2 || parts[1] !== 'mcp' || !sameSecret(parts[0], secret))
      return sendJson(response, 404, { error: 'Not found' });
    // Pages in a browser send an Origin; nothing legitimate that reaches this endpoint does.
    if (request.headers.origin) return sendJson(response, 403, { error: 'Forbidden' });
    const given = (request.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!sameSecret(given, token)) return sendJson(response, 401, { error: 'Unauthorized' });

    const sessionId = request.headers['mcp-session-id'];
    if (typeof sessionId === 'string') {
      const session = sessions.get(sessionId);
      if (!session) return sendJson(response, 404, rpcError(-32001, 'Session not found'));
      const body = request.method === 'POST' ? await readBody(request) : undefined;
      return session.transport.handleRequest(request, response, body);
    }
    if (request.method !== 'POST')
      return sendJson(response, 400, rpcError(-32600, 'An MCP session starts with initialize.'));
    const body = await readBody(request);
    if (!isInitializeRequest(body))
      return sendJson(response, 400, rpcError(-32600, 'An MCP session starts with initialize.'));
    const id = randomUUID();
    const context: ToolContext = { groupId: groupOf(request.headers[GROUP_HEADER], id) };
    const server = sessionServer(options, context);
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      onsessioninitialized: (newId) => {
        sessions.set(newId, { transport, server, groupId: context.groupId });
      },
    });
    transport.onclose = () => {
      sessions.delete(id);
    };
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  };

  const listener = http.createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      log(`request failed: ${(error as Error)?.message ?? String(error)}`);
      if (!response.headersSent) sendJson(response, 500, { error: 'Browser MCP error' });
      else response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (listener.address() as { port: number }).port;
  log(`listening on 127.0.0.1:${port}`);

  return {
    url: `http://127.0.0.1:${port}/${secret}/mcp`,
    token,
    close: async () => {
      for (const session of Array.from(sessions.values()))
        await session.transport.close().catch((): undefined => undefined);
      sessions.clear();
      listener.closeAllConnections?.();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    },
  };
}
