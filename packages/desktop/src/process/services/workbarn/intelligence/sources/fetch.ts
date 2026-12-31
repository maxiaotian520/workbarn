import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { plainText } from './parse';

/** Sent to every site. Names the program only, never the user. */
export const USER_AGENT = 'Workbarn-Intelligence/1.0 (personal news reader)';
const TIMEOUT_MS = 25_000;

/** The computer has no connection (as opposed to one site failing). */
export const isNetworkFailure = (error: unknown): boolean => {
  const cause = (error as { cause?: { code?: string } })?.cause?.code ?? (error as { code?: string })?.code ?? '';
  return /^(ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)$/.test(
    cause
  );
};

export type Fetched = { status: 'same' } | { status: 'ok'; body: string; etag: string; lastModified: string };

/** Reads a catalog address; `same` when the site says nothing changed since the given marks. */
export async function fetchSource(
  url: string,
  marks: { etag?: string; lastModified?: string } = {},
  limit = 6_000_000
): Promise<Fetched> {
  const headers: Record<string, string> = { 'user-agent': USER_AGENT, accept: '*/*' };
  if (marks.etag) headers['if-none-match'] = marks.etag;
  if (marks.lastModified) headers['if-modified-since'] = marks.lastModified;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (response.status === 304) return { status: 'same' };
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > limit) throw new Error('The answer is larger than expected.');
    chunks.push(Buffer.from(chunk));
  }
  const bytes = Buffer.concat(chunks);
  const head = bytes.subarray(0, 200).toString('latin1');
  const charset =
    /charset=["']?([\w-]+)/i.exec(response.headers.get('content-type') ?? '')?.[1] ??
    /encoding=["']([\w-]+)["']/i.exec(head)?.[1] ??
    'utf-8';
  let body: string;
  try {
    body = new TextDecoder(charset).decode(bytes);
  } catch {
    body = bytes.toString('utf8');
  }
  return {
    status: 'ok',
    body,
    etag: response.headers.get('etag') ?? '',
    lastModified: response.headers.get('last-modified') ?? '',
  };
}

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const)
  blocked.addSubnet(address, prefix, 'ipv4');

/** Only addresses on the public internet; IPv6 only from the global range. */
export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family !== 6) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return isPublicAddress(mapped);
  return /^[23][0-9a-f]{3}:/i.test(address) && !/^2002:|^2001:0?:|^2001:db8:/i.test(address);
}

/**
 * Opens a page whose address came from outside (a feed or the search model). https only, the default port, never an
 * address inside the user's own network: the check runs on the very address the connection then uses, and again on
 * every redirect. No cookies, no sign-in.
 */
export function fetchPage(address: string, redirects = 4): Promise<{ url: string; html: string }> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      return reject(new Error('Not a web address.'));
    }
    if (url.protocol === 'http:') url.protocol = 'https:';
    if (url.protocol !== 'https:' || url.port || url.username || net.isIP(url.hostname.replace(/^\[|\]$/g, '')))
      return reject(new Error('This address is not opened.'));
    const request = https.get(
      url,
      {
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,text/plain,application/xhtml+xml',
          'accept-encoding': 'gzip, br',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        lookup: (host, options, done) => {
          dns.lookup(host, { all: true, verbatim: false }, (error, found) => {
            if (error) return done(error, []);
            if (!found.length || found.some((entry) => !isPublicAddress(entry.address)))
              return done(Object.assign(new Error('This address is not public.'), { code: 'EACCES' }), []);
            if (options.all) done(null, found);
            else done(null, found[0].address, found[0].family);
          });
        },
      },
      (response) => {
        const code = response.statusCode ?? 0;
        if (code >= 300 && code < 400 && response.headers.location) {
          response.resume();
          if (redirects <= 0) return reject(new Error('Too many redirects.'));
          let next: string;
          try {
            next = new URL(response.headers.location, url).href;
          } catch {
            return reject(new Error('Bad redirect.'));
          }
          return resolve(fetchPage(next, redirects - 1));
        }
        if (code !== 200 || !/text\/|xhtml/i.test(response.headers['content-type'] ?? '')) {
          response.resume();
          return reject(new Error(code === 200 ? 'Not a text page.' : 'HTTP ' + code));
        }
        const encoding = response.headers['content-encoding'];
        const stream =
          encoding === 'gzip'
            ? response.pipe(zlib.createGunzip())
            : encoding === 'br'
              ? response.pipe(zlib.createBrotliDecompress())
              : response;
        const chunks: Buffer[] = [];
        let size = 0;
        stream.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 4_000_000) request.destroy(new Error('The page is too large.'));
          else chunks.push(chunk);
        });
        stream.on('error', reject);
        stream.on('end', () => {
          const bytes = Buffer.concat(chunks);
          const charset =
            /charset=["']?([\w-]+)/i.exec(response.headers['content-type'] ?? '')?.[1] ??
            /<meta[^>]+charset=["']?([\w-]+)/i.exec(bytes.subarray(0, 2048).toString('latin1'))?.[1] ??
            'utf-8';
          let html: string;
          try {
            html = new TextDecoder(charset).decode(bytes);
          } catch {
            html = bytes.toString('utf8');
          }
          resolve({ url: url.href, html });
        });
      }
    );
    request.on('error', reject);
  });
}

/** The readable part of a page, without menus, forms and scripts. */
export function readableText(html: string, limit = 6000): string {
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|nav|header|footer|aside|form|iframe|template)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  const longest = (name: string): string => {
    const parts: string[] = body.match(new RegExp(`<${name}\\b[\\s\\S]*?</${name}\\s*>`, 'gi')) ?? [];
    return parts.toSorted((a, b) => b.length - a.length)[0] ?? '';
  };
  for (const candidate of [longest('article'), longest('main'), body]) {
    const text = plainText(candidate, limit);
    if (text.length > 400 || candidate === body) return text;
  }
  return '';
}
export const pageTitle = (html: string): string =>
  plainText(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '', 300).replace(/\n/g, ' ');
