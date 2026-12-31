import { plainText, type RawItem } from './parse';

/**
 * Bluesky's public event stream: publishers' own accounts, delivered within seconds and without an account. The
 * server keeps about a day, and a stored cursor asks for what a pause missed.
 */
const PUBLIC_API = 'https://public.api.bsky.app/xrpc/app.bsky.actor.getProfiles';
const KEEPS_HOURS = 24;

export type PushEvent = { publisher: string; item: RawItem; cursor: number };

type Post = {
  did?: string;
  time_us?: number;
  kind?: string;
  commit?: {
    operation?: string;
    collection?: string;
    rkey?: string;
    record?: {
      text?: string;
      createdAt?: string;
      reply?: unknown;
      embed?: { external?: { uri?: string; title?: string; description?: string } };
    };
  };
};

/** One message of the stream; null when it is not a new post of a followed publisher. */
export function parsePush(data: string, publishers: Map<string, string>): PushEvent | null {
  let post: Post;
  try {
    post = JSON.parse(data) as Post;
  } catch {
    return null;
  }
  const publisher = publishers.get(post.did ?? '');
  const record = post.commit?.record;
  if (!publisher || post.kind !== 'commit' || post.commit?.operation !== 'create' || !record || !post.time_us)
    return null;
  if (post.commit.collection !== 'app.bsky.feed.post' || record.reply) return null;
  const text = plainText(record.text ?? '', 600);
  const link = record.embed?.external;
  const url =
    link?.uri && /^https?:\/\//i.test(link.uri)
      ? link.uri
      : `https://bsky.app/profile/${post.did}/post/${post.commit.rkey}`;
  const title = plainText(link?.title || text, 300).replace(/\n/g, ' ');
  if (!title) return null;
  return {
    publisher,
    cursor: post.time_us,
    item: {
      url,
      title,
      excerpt: [text, plainText(link?.description ?? '', 600)].filter((part) => part && part !== title).join('\n'),
      // The server's own clock: a post can claim any time.
      publishedAt: new Date(post.time_us / 1000).toISOString(),
    },
  };
}

/** Headlines that should not wait for the next round. */
export const isUrgent = (item: RawItem): boolean =>
  /\b(breaking|urgent|just in|developing)\b|\b(missiles?|air ?strikes?|invasion|ceasefire|nuclear|assassinat\w+|coup|martial law|earthquake|tsunami|market[- ]wide halt|circuit breaker|emergency (rate|meeting)|bank (failure|run)|zero[- ]day|data breach|resigns?|ousted)\b/i.test(
    item.title + ' ' + item.excerpt.slice(0, 200)
  );

export type PushState = { connected: boolean; error: string };

/** Keeps one connection open, reconnecting with growing pauses and continuing where it stopped. */
export class PushClient {
  private socket: WebSocket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private publishers: Map<string, string> | null = null;
  private stopped = false;
  private tries = 0;
  private lastMessage = 0;
  constructor(
    private readonly options: {
      url: string;
      accounts: Record<string, string>;
      cursor: () => number;
      onEvent: (event: PushEvent) => void;
      onState: (state: PushState) => void;
      connect?: (url: string) => WebSocket;
      resolve?: (handles: string[]) => Promise<Map<string, string>>;
      now?: () => number;
    }
  ) {}
  start(): void {
    this.stopped = false;
    void this.open();
  }
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.socket?.close();
    this.socket = null;
  }
  /** Called every minute: a connection that went silent (after sleep, for example) is replaced. */
  check(): void {
    const now = (this.options.now ?? Date.now)();
    if (this.socket && this.lastMessage && now - this.lastMessage > 15 * 60_000) this.retry('No data for 15 minutes.');
  }
  private async open(): Promise<void> {
    if (this.stopped) return;
    try {
      this.publishers ??= await (this.options.resolve ?? resolveHandles)(Object.keys(this.options.accounts));
      const url = new URL(this.options.url);
      url.searchParams.set('wantedCollections', 'app.bsky.feed.post');
      const names = new Map<string, string>();
      for (const [handle, did] of this.publishers) {
        url.searchParams.append('wantedDids', did);
        names.set(did, this.options.accounts[handle]);
      }
      const now = (this.options.now ?? Date.now)();
      const cursor = this.options.cursor();
      if (cursor) url.searchParams.set('cursor', String(Math.max(cursor, (now - KEEPS_HOURS * 3600_000) * 1000)));
      const socket = (this.options.connect ?? ((address) => new WebSocket(address)))(url.href);
      this.socket = socket;
      this.lastMessage = now;
      socket.addEventListener('open', () => {
        this.tries = 0;
        this.options.onState({ connected: true, error: '' });
      });
      socket.addEventListener('message', (message) => {
        this.lastMessage = (this.options.now ?? Date.now)();
        const event = parsePush(String(message.data), names);
        if (event) this.options.onEvent(event);
      });
      socket.addEventListener('close', () => {
        if (this.socket === socket) this.retry('The connection was closed.');
      });
      socket.addEventListener('error', () => {
        if (this.socket === socket) this.retry('The connection failed.');
      });
    } catch (error) {
      this.retry(error instanceof Error ? error.message : String(error));
    }
  }
  private retry(error: string): void {
    const old = this.socket;
    this.socket = null;
    old?.close();
    if (this.stopped) return;
    this.options.onState({ connected: false, error });
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.open(), Math.min(300_000, 5000 * 2 ** this.tries++));
  }
}

/** The permanent ids behind the publishers' domain handles. */
export async function resolveHandles(handles: string[]): Promise<Map<string, string>> {
  const url = PUBLIC_API + '?' + handles.map((handle) => 'actors=' + encodeURIComponent(handle)).join('&');
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const { profiles } = (await response.json()) as { profiles?: { did?: string; handle?: string }[] };
  const found = new Map<string, string>();
  for (const profile of profiles ?? [])
    if (profile.did && profile.handle && handles.includes(profile.handle)) found.set(profile.handle, profile.did);
  if (!found.size) throw new Error('None of the publisher accounts was found.');
  return found;
}
