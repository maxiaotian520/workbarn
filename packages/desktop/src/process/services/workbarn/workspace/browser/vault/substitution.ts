/**
 * Keeps a saved password out of the page. The sign-in form gets a random stand-in; while the sign-in runs, the
 * requests of the tab pass through here (protocol domain `Fetch`), and the one that carries the stand-in to the
 * site of the saved sign-in leaves with the real password instead. A request to any other site keeps the stand-in,
 * which is worthless there. Everything else passes unchanged, and interception is switched off when the sign-in is
 * over, so pages are not slowed down outside those few seconds.
 *
 * It cannot work when the page transforms the password before sending it (hashing, encryption): then no request
 * carries the stand-in, the caller is told so, and falls back to typing the real password under lock.
 */

import { randomBytes } from 'node:crypto';
import type { CdpSend } from '../types';
import { siteOf } from './frames';

export type SubstitutionOutcome = {
  /** A request left with the real password in place of the stand-in. */
  sent: boolean;
  /** What the site answered to it, when that was seen. */
  status?: number;
  /** Origin and path the password went to. */
  target?: string;
  /** Requests with a body that went to the site without the stand-in (a sign of hashing in the page). */
  attempts: number;
  /** Other sites that were sent the stand-in. */
  strays: string[];
};
export type Substitution = {
  /** Starts the wait: the stand-in is in the page now. */
  arm(waitMs: number): void;
  outcome: Promise<SubstitutionOutcome>;
  /** Resolves once interception is off again. */
  closed: Promise<void>;
  stop(): Promise<void>;
};

/** After the request went out, its answer gets this long before the outcome is reported without a status. */
const STATUS_WAIT_MS = 6000;
/** Interception stays on this long after the answer, for sites that send the sign-in more than once. */
const HOLD_AFTER_MS = 2500;
const MAX_SUBSTITUTIONS = 3;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

type Paused = {
  requestId: string;
  networkId?: string;
  responseStatusCode?: number;
  responseErrorReason?: string;
  request: { url: string; method: string; postData?: string; hasPostData?: boolean; headers?: Record<string, unknown> };
};
type NetworkEvent = {
  requestId?: string;
  response?: { status?: number };
  redirectResponse?: { status?: number };
  frame?: { parentId?: string };
};

/** A fresh stand-in: letters and digits only, so no encoding changes it on its way through the page. */
export function newPlaceholder(): string {
  let out = '';
  for (const byte of randomBytes(24)) out += ALPHABET[byte % ALPHABET.length];
  return out;
}

/** The password as the body's format needs it: URL-encoded, as JSON string content, or as it is. */
export function encodeForBody(password: string, contentType: string, body: string): string {
  const type = contentType.toLowerCase();
  const json = (): string => JSON.stringify(password).slice(1, -1);
  if (type.includes('x-www-form-urlencoded')) return encodeURIComponent(password);
  if (type.includes('json')) return json();
  if (type) return password;
  // No content type: go by what the body looks like.
  const start = body.trimStart();
  if (start.startsWith('{') || start.startsWith('[')) return json();
  return /^[^=&\s]+=[^\s]*$/.test(start) ? encodeURIComponent(password) : password;
}

const contentTypeOf = (headers: Record<string, unknown> | undefined): string => {
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (name.toLowerCase() === 'content-type') return String(value);
  }
  return '';
};

export async function startSubstitution(options: {
  send: CdpSend;
  /** Protocol events of the tab's page; returns the unsubscribe function. */
  subscribe(listener: (method: string, params: unknown) => void): () => void;
  placeholder: string;
  password: string;
  /** Origin of the saved sign-in: only its site gets the password, and never over a weaker protocol. */
  origin: string;
}): Promise<Substitution> {
  const { send, placeholder, password } = options;
  const home = new URL(options.origin);
  const site = siteOf(home.hostname);
  const strays = new Set<string>();
  /** Network ids of the requests that carry the password. */
  const carried = new Set<string>();
  let armed = false;
  let substitutions = 0;
  let attempts = 0;
  let target: string | undefined;
  let stopped = false;
  let reported = false;
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let report!: (outcome: SubstitutionOutcome) => void;
  let close!: () => void;
  const outcome = new Promise<SubstitutionOutcome>((resolve) => {
    report = resolve;
  });
  const closed = new Promise<void>((resolve) => {
    close = resolve;
  });

  const finish = (status?: number): void => {
    if (reported) return;
    reported = true;
    clearTimeout(waitTimer);
    clearTimeout(statusTimer);
    report({ sent: substitutions > 0, status, target, attempts, strays: [...strays] });
  };

  const stop = async (): Promise<void> => {
    if (stopped) return closed;
    stopped = true;
    off();
    clearTimeout(holdTimer);
    finish();
    await send('Fetch.disable').catch((): undefined => undefined);
    close();
    return closed;
  };

  const pass = (requestId: string): Promise<unknown> =>
    send('Fetch.continueRequest', { requestId }).catch((): undefined => undefined);

  /** A name with dots has a site; an address or a bare host name only counts with the very same host and port. */
  const named = /[a-z]/i.test(home.hostname) && home.hostname.includes('.') && !home.hostname.includes(':');
  const allowed = (url: URL): boolean => {
    if (url.protocol !== 'https:' && url.protocol !== home.protocol) return false;
    return named ? siteOf(url.hostname) === site : url.host === home.host;
  };

  const paused = async (event: Paused): Promise<void> => {
    const { requestId, request } = event;
    try {
      if (stopped || event.responseStatusCode !== undefined || event.responseErrorReason)
        return void (await pass(requestId));
      const url = new URL(request.url);
      let body = request.postData;
      let binary = false;
      if (body === undefined && request.hasPostData) {
        const read = await send<{ postData?: string; base64Encoded?: boolean }>('Fetch.getRequestPostData', {
          requestId,
        }).catch((): undefined => undefined);
        binary = !!read?.base64Encoded;
        body = binary ? Buffer.from(read?.postData ?? '', 'base64').toString('latin1') : read?.postData;
      }
      const inUrl = request.url.includes(placeholder);
      const inBody = !!body && body.includes(placeholder);
      if (!inUrl && !inBody) {
        if (armed && body && allowed(url)) attempts += 1;
        return void (await pass(requestId));
      }
      if (!allowed(url) || substitutions >= MAX_SUBSTITUTIONS) {
        if (!allowed(url)) strays.add(url.host);
        return void (await pass(requestId));
      }
      const override: Record<string, unknown> = { requestId };
      if (inUrl) override.url = request.url.split(placeholder).join(encodeURIComponent(password));
      if (inBody && body) {
        const encoded = encodeForBody(password, contentTypeOf(request.headers), body);
        // A binary body was read byte for byte, so the password goes in as its UTF-8 bytes.
        const replacement = binary ? Buffer.from(encoded, 'utf8').toString('latin1') : encoded;
        override.postData = Buffer.from(body.split(placeholder).join(replacement), binary ? 'latin1' : 'utf8').toString(
          'base64'
        );
      }
      substitutions += 1;
      target = url.origin + url.pathname;
      carried.add(event.networkId ?? requestId);
      await send('Fetch.continueRequest', override);
      clearTimeout(waitTimer);
      if (!statusTimer && !reported) statusTimer = setTimeout(() => finish(), STATUS_WAIT_MS);
    } catch {
      await pass(requestId);
    }
  };

  const answered = (requestId: string | undefined, status: number | undefined): void => {
    if (!requestId || !carried.has(requestId)) return;
    finish(status);
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => void stop(), HOLD_AFTER_MS);
  };

  const off = options.subscribe((method, params) => {
    if (method === 'Fetch.requestPaused') void paused(params as Paused);
    else if (method === 'Network.responseReceived') {
      const event = params as NetworkEvent;
      answered(event.requestId, event.response?.status);
    } else if (method === 'Network.requestWillBeSent') {
      const event = params as NetworkEvent;
      if (event.redirectResponse) answered(event.requestId, event.redirectResponse.status);
    } else if (method === 'Network.loadingFailed') {
      answered((params as NetworkEvent).requestId, undefined);
    } else if (method === 'Page.frameNavigated' && armed && !(params as NetworkEvent).frame?.parentId) {
      // The page was left. Without a substitution the stand-in went nowhere useful; with one, the sign-in is over.
      if (substitutions === 0) void stop();
      else if (!holdTimer) holdTimer = setTimeout(() => void stop(), HOLD_AFTER_MS);
    }
  });

  try {
    await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  } catch (error) {
    await stop();
    throw error;
  }

  return {
    arm: (waitMs) => {
      if (armed || stopped) return;
      armed = true;
      waitTimer = setTimeout(() => {
        finish();
        void stop();
      }, waitMs);
    },
    outcome,
    closed,
    stop,
  };
}
