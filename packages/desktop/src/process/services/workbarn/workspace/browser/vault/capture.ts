/**
 * Decides when something typed into a password field was a sign-in, and whether the site took it.
 *
 * The page script says what a form would send (`typed`) and when the user seems to submit (`credential`). The
 * network says the rest: a request of the tab that carries the password is the submission, and its answer tells
 * whether the site accepted it (2xx / 3xx) or not (4xx / 5xx). Only when no such request shows up — the page
 * hashes or encrypts the password before sending — the page's own signs decide, as they did before.
 */

import type { TabId } from '../types';
import { httpOrigin, siteOf } from './frames';
import type { LoginRecipe, LoginStep } from './VaultStore';

export type Candidate = {
  origin: string;
  username: string;
  password: string;
  kind: 'login' | 'new';
  recipe?: LoginRecipe;
};
export type Verdict = { ok: boolean; via: 'network' | 'page'; status?: number };
export type CaptureDeps = {
  now(): number;
  /** The site took the sign-in, or the page was sure and the network showed nothing. */
  accept(tabId: TabId, candidate: Candidate, via: Verdict['via']): void;
  /** The site answered the sign-in with an error. */
  reject(tabId: TabId, candidate: Candidate, status: number): void;
  /** The body of a request whose event did not carry it. */
  postData(tabId: TabId, requestId: string): Promise<string | undefined>;
};

/** After the page is sure, a request with the password gets this long to show up before the page is believed. */
export const NETWORK_GRACE_MS = 1500;
const RESPONSE_WAIT_MS = 20_000;
/** A verdict stands this long: a late "sure" of the page does not overrule what the site just answered. */
const VERDICT_HOLD_MS = 15_000;
const WATCH_TTL_MS = 10 * 60 * 1000;
const MAX_WATCHES = 12;
/** Shorter passwords are too likely to appear in a request by chance. */
const MIN_NETWORK_LENGTH = 6;
/** An account typed in the first step of a two-step sign-in belongs to a password typed within this time. */
const PENDING_ACCOUNT_MS = 10 * 60 * 1000;

type Timer = ReturnType<typeof setTimeout>;
type Watch = {
  candidate: Candidate;
  forms: string[];
  at: number;
  /** The page saw the user submit. */
  sure: boolean;
  grace?: Timer;
  request?: { id: string; target?: string; timer: Timer };
  verdict?: { ok: boolean; at: number };
};
type TabState = {
  watches: Map<string, Watch>;
  account?: { username: string; site: string; at: number; step?: LoginStep };
};
type RequestEvent = {
  requestId?: string;
  request?: { url?: string; postData?: string; hasPostData?: boolean; headers?: Record<string, unknown> };
  redirectResponse?: { status?: number };
  response?: { status?: number };
};

/** How a password looks inside a request that submits it as typed. */
export function submissionForms(password: string): string[] {
  const forms = new Set([password, JSON.stringify(password).slice(1, -1)]);
  try {
    const encoded = encodeURIComponent(password);
    forms.add(encoded);
    forms.add(encoded.replace(/%20/g, '+'));
    forms.add(new URLSearchParams({ v: password }).toString().slice(2));
  } catch {
    // A lone surrogate cannot be URL-encoded; the other forms still apply.
  }
  const base64 = Buffer.from(password, 'utf8').toString('base64');
  forms.add(base64);
  forms.add(base64.replace(/=+$/, ''));
  return [...forms];
}

/** `user:password` of an HTTP Basic header, or ''. */
function basicAuth(headers: Record<string, unknown> | undefined): string {
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (name.toLowerCase() !== 'authorization' || typeof value !== 'string') continue;
    const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(value.trim());
    if (match) return Buffer.from(match[1], 'base64').toString('utf8');
  }
  return '';
}

const pathOf = (url: string): string | undefined => {
  try {
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname;
  } catch {
    return undefined;
  }
};

export class Capture {
  private readonly tabs = new Map<TabId, TabState>();
  /** Requests whose body is being asked for, with the answer that came in meanwhile. */
  private readonly asking = new Map<string, { status?: number; over?: boolean }>();
  private readonly listeners = new Set<(tabId: TabId, password: string, verdict: Verdict) => void>();

  constructor(private readonly deps: CaptureDeps) {}

  /** Tells about every verdict (used by a sign-in the vault itself is doing on that tab). */
  subscribe(listener: (tabId: TabId, password: string, verdict: Verdict) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private state(tabId: TabId): TabState {
    let state = this.tabs.get(tabId);
    if (!state) {
      state = { watches: new Map() };
      this.tabs.set(tabId, state);
    }
    return state;
  }

  private fresh(watch: Watch): boolean {
    return !!watch.verdict && this.deps.now() - watch.verdict.at < VERDICT_HOLD_MS;
  }

  private drop(watch: Watch): void {
    clearTimeout(watch.grace);
    clearTimeout(watch.request?.timer);
  }

  /** Keeps what `key` stood for when it is still being decided; a field can only hold one value at a time. */
  private upsert(state: TabState, key: string, candidate: Candidate): Watch {
    const now = this.deps.now();
    for (const [name, watch] of state.watches) {
      if (now - watch.at > WATCH_TTL_MS && !watch.request && !watch.grace) state.watches.delete(name);
    }
    const old = state.watches.get(key);
    if (old && old.candidate.password === candidate.password) {
      old.candidate = {
        ...candidate,
        username: candidate.username || old.candidate.username,
        recipe: candidate.recipe ?? old.candidate.recipe,
      };
      old.at = now;
      return old;
    }
    if (old) {
      state.watches.delete(key);
      if (old.request || old.grace || this.fresh(old)) state.watches.set(`was:${old.candidate.password}`, old);
    }
    const watch: Watch = { candidate, forms: submissionForms(candidate.password), at: now, sure: false };
    state.watches.set(key, watch);
    while (state.watches.size > MAX_WATCHES) {
      const [oldest, dropped] = state.watches.entries().next().value as [string, Watch];
      this.drop(dropped);
      state.watches.delete(oldest);
    }
    return watch;
  }

  /** A password field changed: what its form would send now (nothing when the field is empty). */
  typed(tabId: TabId, fieldKey: string, candidate: Candidate | undefined): void {
    const state = this.state(tabId);
    const key = `field:${fieldKey}`;
    if (candidate) {
      this.upsert(state, key, candidate);
      return;
    }
    const old = state.watches.get(key);
    if (old && !old.request && !old.grace) state.watches.delete(key);
  }

  /** The page saw the user submit (`sure`) or click something that may have been "sign in". */
  credential(tabId: TabId, candidate: Candidate, sure: boolean): void {
    const state = this.state(tabId);
    let key = `cred:${candidate.password}`;
    for (const [name, watch] of state.watches) if (watch.candidate.password === candidate.password) key = name;
    const watch = this.upsert(state, key, candidate);
    if (!sure) return;
    watch.sure = true;
    if (watch.request || this.fresh(watch) || watch.grace) return;
    if (candidate.password.length < MIN_NETWORK_LENGTH) {
      this.settle(tabId, watch, { ok: true, via: 'page' });
      return;
    }
    watch.grace = setTimeout(() => {
      watch.grace = undefined;
      if (!watch.request && !this.fresh(watch)) this.settle(tabId, watch, { ok: true, via: 'page' });
    }, NETWORK_GRACE_MS);
  }

  /** The account step of a two-step sign-in. */
  account(tabId: TabId, username: string, origin: string, step?: LoginStep): void {
    if (!username) return;
    const host = new URL(origin).hostname;
    this.state(tabId).account = { username, site: siteOf(host), at: this.deps.now(), step };
  }

  /** The candidate as it is stored: with the account of step one, and how that step was done. */
  private complete(tabId: TabId, candidate: Candidate, target?: string): Candidate {
    const account = this.tabs.get(tabId)?.account;
    const site = siteOf(new URL(candidate.origin).hostname);
    const recent = account && this.deps.now() - account.at < PENDING_ACCOUNT_MS && account.site === site;
    const first = recent && !candidate.username ? account : undefined;
    const recipe: LoginRecipe = {
      ...candidate.recipe,
      ...(first?.step ? { first: first.step } : {}),
      ...(target ? { target } : {}),
    };
    return {
      ...candidate,
      username: first ? first.username : candidate.username,
      ...(Object.keys(recipe).length ? { recipe } : {}),
    };
  }

  private settle(tabId: TabId, watch: Watch, verdict: Verdict, target?: string): void {
    this.drop(watch);
    watch.grace = undefined;
    watch.request = undefined;
    watch.verdict = { ok: verdict.ok, at: this.deps.now() };
    const candidate = this.complete(tabId, watch.candidate, target);
    if (verdict.ok) this.deps.accept(tabId, candidate, verdict.via);
    else this.deps.reject(tabId, candidate, verdict.status ?? 0);
    for (const listener of this.listeners) listener(tabId, candidate.password, verdict);
  }

  /** Binds the request to the longest watched password it carries. */
  private match(tabId: TabId, requestId: string, url: string, text: string, basic: string): boolean {
    const state = this.tabs.get(tabId);
    if (!state) return false;
    const watches = [...state.watches.values()]
      .filter((watch) => watch.candidate.password.length >= MIN_NETWORK_LENGTH)
      .toSorted((a, b) => b.candidate.password.length - a.candidate.password.length);
    for (const watch of watches) {
      const carried = watch.forms.some((form) => text.includes(form)) || basic.includes(watch.candidate.password);
      if (!carried) continue;
      if (watch.request) return true;
      clearTimeout(watch.grace);
      watch.grace = undefined;
      watch.request = {
        id: requestId,
        target: httpOrigin(url) ? pathOf(url) : undefined,
        timer: setTimeout(() => this.unanswered(tabId, watch), RESPONSE_WAIT_MS),
      };
      return true;
    }
    return false;
  }

  private answered(tabId: TabId, requestId: string | undefined, status: number | undefined): void {
    const state = this.tabs.get(tabId);
    if (!state || !requestId) return;
    const asked = this.asking.get(`${tabId}:${requestId}`);
    if (asked) {
      asked.status = status;
      asked.over = true;
      return;
    }
    for (const watch of state.watches.values()) {
      if (watch.request?.id !== requestId) continue;
      if (status === undefined) this.unanswered(tabId, watch);
      else {
        const ok = status >= 200 && status < 400;
        this.settle(tabId, watch, { ok, via: 'network', status }, watch.request.target);
      }
      return;
    }
  }

  /** No answer (the request failed or never finished): the network taught nothing, so the page's word counts. */
  private unanswered(tabId: TabId, watch: Watch): void {
    clearTimeout(watch.request?.timer);
    watch.request = undefined;
    if (watch.sure && !this.fresh(watch)) this.settle(tabId, watch, { ok: true, via: 'page' });
  }

  /** A protocol event of the tab's page. */
  event(tabId: TabId, method: string, params: unknown): void {
    if (method === 'Network.requestWillBeSent') {
      const event = params as RequestEvent;
      if (event.redirectResponse) this.answered(tabId, event.requestId, event.redirectResponse.status);
      const state = this.tabs.get(tabId);
      const request = event.request;
      if (!state?.watches.size || !request?.url || !event.requestId) return;
      const basic = basicAuth(request.headers);
      if (this.match(tabId, event.requestId, request.url, `${request.url}\n${request.postData ?? ''}`, basic)) return;
      if (!request.hasPostData || request.postData !== undefined) return;
      const { requestId } = event;
      const { url } = request;
      const key = `${tabId}:${requestId}`;
      const asked: { status?: number; over?: boolean } = {};
      this.asking.set(key, asked);
      void this.deps
        .postData(tabId, requestId)
        .catch((): undefined => undefined)
        .then((body) => {
          this.asking.delete(key);
          // The answer may have come in before the body did.
          if (body && this.match(tabId, requestId, url, body, '') && asked.over) {
            this.answered(tabId, requestId, asked.status);
          }
        });
    } else if (method === 'Network.responseReceived') {
      const event = params as RequestEvent;
      this.answered(tabId, event.requestId, event.response?.status);
    } else if (method === 'Network.loadingFailed') {
      this.answered(tabId, (params as RequestEvent).requestId, undefined);
    }
  }

  forget(tabId: TabId): void {
    for (const watch of this.tabs.get(tabId)?.watches.values() ?? []) this.drop(watch);
    this.tabs.delete(tabId);
  }
}
