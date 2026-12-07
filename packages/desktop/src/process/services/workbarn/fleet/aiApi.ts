/**
 * Local AI API for the fleet (rules.md §15.5). AI CLIs reach it through the
 * Workbarn MCP tools `fleet_devices`, `fleet_request` and `fleet_op`
 * (memory/worker.ts), which read the port and bearer token from
 * `<fleet dir>/ai-api.json`.
 *
 * Deliberately small: list devices, request an op, read an op (v0.6 kinds
 * included; file_push reads its host `source` first). There is NO
 * endpoint to approve/reject, change settings or update agents — tier ≥ 1
 * always waits for the operator's click in the Fleet page. Every request is
 * recorded with source 'ai'. The "allow AI" switch (settings.aiAccess) turns
 * the whole API off (403).
 *
 * Listens on 127.0.0.1 only, on a random free port.
 */

import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FleetService } from './service';
import { isKnownKind } from './tiers';
import type { FleetSettings } from '@/common/fleet/ipcTypes';
import type { JsonValue, Kind, PendingOp } from '@/common/fleet/types';

/** Tier-0 AI requests allowed per device per minute. */
export const AI_TIER0_PER_MINUTE = 30;
/** Separate, larger tier-0 budget for the interactive v0.6 kinds (screen,
 *  input, browser control, job polling, chunked pulls). */
export const AI_INTERACTIVE_PER_MINUTE = 120;
export const INTERACTIVE_KINDS: ReadonlySet<Kind> = new Set<Kind>([
  'desk_screen',
  'desk_input',
  'browser_do',
  'job_status',
  'file_pull',
]);
const WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_REASON = 2000;

export type AiApiResponse = { status: number; body: Record<string, unknown> };
type AiApiRequest = { method: string; path: string; authorization?: string; origin?: string; body: string };

export type AiApiDeps = {
  service: FleetService;
  settings: () => FleetSettings;
  now?: () => number;
};

const isObject = (v: unknown): v is Record<string, JsonValue> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Endpoints other Workbarn modules add to this local API (same port, token and origin rule), e.g. the Auto
 * agent's `/auto/*` for the memory MCP's dispatcher tools. They are not fleet tools, so the fleet's "allow AI"
 * switch does not turn them off.
 */
export type AiRouteHandler = (pathname: string, input: Record<string, JsonValue>) => Promise<AiApiResponse>;
const extraRoutes = new Map<string, AiRouteHandler>();

/** Serves every path under `prefix` (e.g. '/auto/') with `handler`; returns the function that removes it. */
export function registerAiRoutes(prefix: string, handler: AiRouteHandler): () => void {
  extraRoutes.set(prefix, handler);
  return () => {
    if (extraRoutes.get(prefix) === handler) extraRoutes.delete(prefix);
  };
}
const extraRoute = (pathname: string): AiRouteHandler | undefined =>
  [...extraRoutes.entries()].find(([prefix]) => pathname.startsWith(prefix))?.[1];

export class FleetAiApi {
  readonly token: string;
  private server: http.Server | null = null;
  private tier0 = new Map<string, number[]>();

  constructor(
    private readonly deps: AiApiDeps,
    token: string = randomBytes(32).toString('hex')
  ) {
    this.token = token;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private authorized(header: string | undefined): boolean {
    const m = /^Bearer\s+([0-9a-f]+)$/i.exec(header ?? '');
    if (!m) return false;
    const a = Buffer.from(m[1].toLowerCase(), 'utf8');
    const b = Buffer.from(this.token, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Transport-free request handler (unit-tested directly). file_push is
   *  refused here (it needs the async host-side preparation): use handleAsync. */
  handle(req: AiApiRequest): AiApiResponse {
    const gate = this.gate(req);
    if ('status' in gate) return gate;
    return this.route(req.path, gate.input);
  }

  /** What the HTTP listener calls: like `handle`, but `/request` for
   *  file_push first reads the host `source` (sha256, size). */
  async handleAsync(req: AiApiRequest): Promise<AiApiResponse> {
    const other = extraRoute(req.path);
    if (other) {
      const checked = this.gate(req, false);
      return 'status' in checked ? checked : other(req.path, checked.input);
    }
    const gate = this.gate(req);
    if ('status' in gate) return gate;
    if (req.path === '/request' && gate.input.kind === 'file_push') {
      const checked = this.checkRequest(gate.input);
      if ('status' in checked) return checked;
      const limited = this.rateLimit(checked.deviceId, checked.kind, checked.params, this.now());
      if (limited) return limited;
      const op = await this.deps.service.requestOpAsync({ ...checked, nowMs: this.now(), source: 'ai' });
      return this.requested(op);
    }
    return this.route(req.path, gate.input);
  }

  /** Origin, bearer token, the AI switch (fleet endpoints only), method and JSON body. */
  private gate(req: AiApiRequest, fleet = true): AiApiResponse | { input: Record<string, JsonValue> } {
    if (req.origin) {
      // Browsers send Origin; the MCP worker does not. No web page may call this.
      return { status: 403, body: { error: 'Browser requests are not allowed.' } };
    }
    if (!this.authorized(req.authorization)) {
      return { status: 401, body: { error: 'Missing or wrong bearer token (see ai-api.json).' } };
    }
    if (fleet && !this.deps.settings().aiAccess) {
      return {
        status: 403,
        body: {
          error:
            'AI access to the fleet is turned off. The operator can enable "Allow AI to use fleet tools" in Workbarn → Fleet → Protection settings.',
        },
      };
    }
    if (req.method !== 'POST') return { status: 405, body: { error: 'Use POST.' } };
    let payload: unknown = {};
    if (req.body.trim()) {
      try {
        payload = JSON.parse(req.body);
      } catch {
        return { status: 400, body: { error: 'Body must be JSON.' } };
      }
    }
    return { input: isObject(payload) ? payload : {} };
  }

  private route(pathname: string, input: Record<string, JsonValue>): AiApiResponse {
    switch (pathname) {
      case '/devices':
        return { status: 200, body: { devices: this.devices() } };
      case '/request':
        return this.request(input);
      case '/op': {
        const opId = typeof input.opId === 'string' ? input.opId : '';
        const op = opId ? this.deps.service.getOp(opId) : undefined;
        if (!op) return { status: 404, body: { error: `Unknown op ${opId || '(missing opId)'}.` } };
        return { status: 200, body: { op } };
      }
      default:
        return { status: 404, body: { error: `Unknown endpoint ${pathname}.` } };
    }
  }

  private devices(): Record<string, unknown>[] {
    const { registry } = this.deps.service;
    const now = this.now();
    return registry.list().map((d) => ({
      id: d.id,
      name: d.name,
      hostname: d.info.hostname ?? null,
      online: this.deps.service.deviceStatus(d.id, now) === 'online',
      agentVersion: d.agentVersion ?? null,
      ip: d.info.ip ?? null,
      account: d.info.account ?? null,
      metrics: d.metrics ?? {},
      tailscale: d.info.tailscale ?? null,
      paused: d.paused === true,
      capabilities: d.capabilities ?? [],
      deskUntil: d.info.deskUntil ?? null,
      browserUntil: d.info.browserUntil ?? null,
      maintWindowUntil:
        d.maintWindow && d.maintWindow.untilMs > now ? new Date(d.maintWindow.untilMs).toISOString() : null,
    }));
  }

  /** Validate a /request body (device, kind, reason, params). */
  private checkRequest(
    input: Record<string, JsonValue>
  ): AiApiResponse | { deviceId: string; kind: Kind; params: JsonValue; reason: string } {
    const { service } = this.deps;
    const deviceId = typeof input.deviceId === 'string' ? input.deviceId : '';
    if (!deviceId || !service.registry.get(deviceId)) {
      return {
        status: 404,
        body: { error: `Unknown device ${deviceId || '(missing deviceId)'}; call fleet_devices.` },
      };
    }
    if (!isKnownKind(input.kind)) {
      return { status: 400, body: { error: `Unknown kind ${JSON.stringify(input.kind ?? null)}.` } };
    }
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason) return { status: 400, body: { error: 'A reason is required; the operator sees it.' } };
    if (input.params !== undefined && input.params !== null && !isObject(input.params)) {
      return { status: 400, body: { error: 'params must be an object.' } };
    }
    const params: JsonValue = isObject(input.params) ? input.params : {};
    return { deviceId, kind: input.kind, params, reason: reason.slice(0, MAX_REASON) };
  }

  private requested(op: PendingOp): AiApiResponse {
    return {
      status: 200,
      body: {
        opId: op.opId,
        status: op.status,
        tier: op.tier,
        rule: op.rule,
        blockedReason: op.blockedReason ?? null,
        ...(op.status === 'blocked' && op.result?.error ? { error: op.result.error } : {}),
        ...(op.windowed ? { approvedBy: 'maintenance-window' } : {}),
      },
    };
  }

  private request(input: Record<string, JsonValue>): AiApiResponse {
    const { service } = this.deps;
    const checked = this.checkRequest(input);
    if ('status' in checked) return checked;
    const { deviceId, kind, params, reason } = checked;
    if (kind === 'file_push') {
      return { status: 400, body: { error: 'file_push must go through the HTTP API (it reads the host file first).' } };
    }
    const now = this.now();
    const limited = this.rateLimit(deviceId, kind, params, now);
    if (limited) return limited;
    const op = service.requestOp({ deviceId, kind, params, reason, nowMs: now, source: 'ai' });
    return this.requested(op);
  }

  /** Tier-0 AI budget per device per minute: AI_TIER0_PER_MINUTE in general,
   *  AI_INTERACTIVE_PER_MINUTE (own bucket) for the interactive kinds. Returns
   *  a 429 response when exhausted, else records the request. */
  private rateLimit(deviceId: string, kind: Kind, params: JsonValue, now: number): AiApiResponse | null {
    if (this.deps.service.preview(kind, params).tier !== 0) return null;
    const interactive = INTERACTIVE_KINDS.has(kind);
    const limit = interactive ? AI_INTERACTIVE_PER_MINUTE : AI_TIER0_PER_MINUTE;
    const key = `${interactive ? 'i' : 'r'}:${deviceId}`;
    const recent = (this.tier0.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
    if (recent.length >= limit) {
      this.tier0.set(key, recent);
      const retry = Math.max(1, Math.ceil((WINDOW_MS - (now - recent[0])) / 1000));
      return {
        status: 429,
        body: {
          error: `Too many ${interactive ? kind : 'read-only'} requests for this device (max ${limit} per minute). Retry in ${retry} s.`,
          retryAfterSeconds: retry,
        },
      };
    }
    recent.push(now);
    this.tier0.set(key, recent);
    return null;
  }

  /** Bind 127.0.0.1 on a random free port; resolves to the port. */
  async listen(): Promise<number> {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let tooBig = false;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY_BYTES) {
          tooBig = true;
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (tooBig) return;
        void this.handleAsync({
          method: req.method ?? 'GET',
          path: (req.url ?? '/').split('?')[0],
          authorization: req.headers.authorization,
          origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
          body: Buffer.concat(chunks).toString('utf8'),
        })
          .catch(
            (e: unknown): AiApiResponse => ({
              status: 500,
              body: { error: e instanceof Error ? e.message : String(e) },
            })
          )
          .then((out) => {
            res.writeHead(out.status, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(out.body));
          });
      });
      req.on('error', () => res.destroy());
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('fleet: AI API has no port');
    return addr.port;
  }

  async close(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }
}
