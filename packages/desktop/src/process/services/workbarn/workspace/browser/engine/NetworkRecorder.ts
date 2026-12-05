/**
 * Always-on record of one tab's network requests, fed by the page's `Network.*` protocol events. It keeps the most
 * recent requests and a bounded amount of response bodies (data requests are saved as they finish, because the
 * browser drops them on the next navigation), so an agent can take the JSON a page loaded instead of reading it
 * off the screen.
 */

import type { NetworkEntry, NetworkFilter } from './types';

export type BodyFetcher = (entry: NetworkEntry) => Promise<{ body: string; base64Encoded: boolean }>;

export type RecorderLimits = {
  maxEntries: number;
  /** Largest single body kept (characters). */
  maxBodyChars: number;
  /** All kept bodies together (characters). */
  maxTotalBodyChars: number;
  /** A request older than this no longer counts as "in flight" (streams, long polling). */
  inflightWindowMs: number;
};

export const DEFAULT_RECORDER_LIMITS: RecorderLimits = {
  maxEntries: 300,
  maxBodyChars: 512 * 1024,
  maxTotalBodyChars: 6 * 1024 * 1024,
  inflightWindowMs: 15_000,
};

const STATIC_TYPES = new Set(['image', 'font', 'stylesheet', 'media', 'manifest', 'ping', 'other', 'script']);
const NEVER_IDLE_TYPES = new Set(['websocket', 'eventsource', 'media', 'ping']);
const DATA_TYPES = new Set(['xhr', 'fetch']);
const TEXT_MIME = /json|text\/|xml|javascript|x-www-form-urlencoded|graphql/i;

type Recorded = NetworkEntry & { frameId?: string };

type RequestEvent = {
  requestId: string;
  type?: string;
  frameId?: string;
  request?: { url?: string; method?: string; postData?: string };
  redirectResponse?: { status?: number; mimeType?: string };
};
type ResponseEvent = { requestId: string; type?: string; response?: { status?: number; mimeType?: string } };
type FinishedEvent = { requestId: string; encodedDataLength?: number };
type FailedEvent = { requestId: string; errorText?: string; canceled?: boolean };

export class NetworkRecorder {
  private entries: Recorded[] = [];
  private readonly open = new Map<string, Recorded>();
  private sequence = 0;
  private bodyChars = 0;
  private lastActivityAt = 0;

  constructor(
    private readonly fetchBody: BodyFetcher,
    private readonly limits: RecorderLimits = DEFAULT_RECORDER_LIMITS,
    private readonly now: () => number = Date.now
  ) {}

  /** Feeds one protocol event; anything that is not a `Network.*` request event is ignored. */
  handle(method: string, params: unknown, sessionId?: string): void {
    if (!method.startsWith('Network.')) return;
    const key = (requestId: string): string => `${sessionId ?? ''}|${requestId}`;
    if (method === 'Network.requestWillBeSent') {
      const event = params as RequestEvent;
      const url = event.request?.url ?? '';
      if (!event.requestId || /^(data|blob|chrome|devtools|about):/i.test(url)) return;
      const previous = this.open.get(key(event.requestId));
      if (previous && event.redirectResponse) {
        previous.status = event.redirectResponse.status;
        previous.mimeType = event.redirectResponse.mimeType;
        previous.finishedAt = this.now();
      }
      const entry: Recorded = {
        id: `n${++this.sequence}`,
        requestId: event.requestId,
        sessionId,
        method: event.request?.method ?? 'GET',
        url,
        type: (event.type ?? 'other').toLowerCase(),
        startedAt: this.now(),
        frameId: event.frameId,
      };
      if (event.request?.postData) entry.postData = event.request.postData.slice(0, 4000);
      this.open.set(key(event.requestId), entry);
      this.entries.push(entry);
      this.lastActivityAt = entry.startedAt;
      this.trim();
      return;
    }
    const requestId = (params as { requestId?: string })?.requestId;
    const entry = requestId ? this.open.get(key(requestId)) : undefined;
    if (!entry) return;
    if (method === 'Network.responseReceived') {
      const event = params as ResponseEvent;
      entry.status = event.response?.status;
      entry.mimeType = event.response?.mimeType;
      if (event.type) entry.type = event.type.toLowerCase();
    } else if (method === 'Network.loadingFinished') {
      entry.size = (params as FinishedEvent).encodedDataLength;
      entry.finishedAt = this.now();
      this.lastActivityAt = entry.finishedAt;
      this.open.delete(key(entry.requestId));
      if (
        DATA_TYPES.has(entry.type) &&
        TEXT_MIME.test(entry.mimeType ?? '') &&
        (entry.size ?? 0) <= this.limits.maxBodyChars
      )
        void this.body(entry.id).catch((): undefined => undefined);
    } else if (method === 'Network.loadingFailed') {
      const event = params as FailedEvent;
      entry.failed = event.canceled ? 'cancelled' : event.errorText || 'failed';
      entry.finishedAt = this.now();
      this.lastActivityAt = entry.finishedAt;
      this.open.delete(key(entry.requestId));
    }
  }

  list(filter: NetworkFilter = {}): { entries: NetworkEntry[]; total: number } {
    const since = filter.since ? Number(filter.since.replace(/^n/, '')) : 0;
    const url = filter.url?.toLowerCase();
    const type = filter.type?.toLowerCase();
    const method = filter.method?.toUpperCase();
    const matches = this.entries.filter((entry) => {
      if (since && Number(entry.id.slice(1)) <= since) return false;
      if (url && !entry.url.toLowerCase().includes(url)) return false;
      if (method && entry.method.toUpperCase() !== method) return false;
      if (type) return entry.type === type;
      return filter.all || !STATIC_TYPES.has(entry.type);
    });
    const limit = Math.max(1, filter.limit ?? 50);
    return { entries: matches.slice(-limit), total: matches.length };
  }

  get(id: string): NetworkEntry | undefined {
    return this.entries.find((entry) => entry.id === id);
  }

  /** The response body of one request: the saved copy, or fetched now if the browser still has it. */
  async body(id: string): Promise<NonNullable<NetworkEntry['body']>> {
    const entry = this.get(id);
    if (!entry)
      throw new Error(`No request ${id} in the record (only the most recent ${this.limits.maxEntries} are kept).`);
    if (entry.body) return entry.body;
    if (!entry.finishedAt) throw new Error(`Request ${id} has not finished yet.`);
    if (entry.failed) throw new Error(`Request ${id} failed (${entry.failed}); it has no response body.`);
    let raw: { body: string; base64Encoded: boolean };
    try {
      raw = await this.fetchBody(entry);
    } catch (error) {
      throw new Error(
        `The response body of ${id} is no longer available (${(error as Error)?.message ?? String(error)}). ` +
          'Bodies are dropped when the page navigates; repeat the request with browser_request.',
        { cause: error }
      );
    }
    const truncated = raw.body.length > this.limits.maxBodyChars;
    const body = {
      text: truncated ? raw.body.slice(0, this.limits.maxBodyChars) : raw.body,
      base64: raw.base64Encoded,
      truncated,
    };
    // The entry may have been trimmed away while the body was fetched.
    if (this.entries.includes(entry as Recorded)) {
      entry.body = body;
      this.bodyChars += body.text.length;
      this.trimBodies(entry);
    }
    return body;
  }

  /** Requests still running (long-lived streams and old requests do not count). */
  inflight(): number {
    const now = this.now();
    let count = 0;
    for (const entry of this.open.values())
      if (!NEVER_IDLE_TYPES.has(entry.type) && now - entry.startedAt < this.limits.inflightWindowMs) count += 1;
    return count;
  }

  /** How long the network has been silent; 0 while something is in flight. */
  quietFor(): number {
    if (this.inflight() > 0) return 0;
    return this.lastActivityAt ? this.now() - this.lastActivityAt : Number.MAX_SAFE_INTEGER;
  }

  /** HTTP status of the latest page load of a frame (the main frame when `frameId` is its id). */
  documentStatus(frameId?: string): number | undefined {
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index];
      if (entry.type === 'document' && (!frameId || !entry.frameId || entry.frameId === frameId)) return entry.status;
    }
    return undefined;
  }

  clear(): void {
    this.entries = [];
    this.open.clear();
    this.bodyChars = 0;
  }

  private trim(): void {
    while (this.entries.length > this.limits.maxEntries) {
      const dropped = this.entries.shift();
      if (!dropped) break;
      if (dropped.body) this.bodyChars -= dropped.body.text.length;
      const key = `${dropped.sessionId ?? ''}|${dropped.requestId}`;
      if (this.open.get(key) === dropped) this.open.delete(key);
    }
  }

  private trimBodies(keep: NetworkEntry): void {
    for (const entry of this.entries) {
      if (this.bodyChars <= this.limits.maxTotalBodyChars) return;
      if (entry === keep || !entry.body) continue;
      this.bodyChars -= entry.body.text.length;
      entry.body = undefined;
    }
  }
}
