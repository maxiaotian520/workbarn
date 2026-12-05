/**
 * Signs in with a saved entry. Two ways, the safer one first:
 *
 *  1. stand-in: the form gets a random stand-in and the real password is put into the request on its way out
 *     (`substitution.ts`). The page never holds the password.
 *  2. page: for sites that transform the password in the page (so no request carries the stand-in), the real
 *     password is typed into the form — with the tab locked for agents, in a document no agent script ran in, and
 *     taken out of the form again as soon as the site answered or the wait is over.
 *
 * Which way a site needs is remembered with the entry, so the detour through 1 happens once per site.
 */

import type { CdpSend, TabId } from '../types';
import type { Capture } from './capture';
import { adoptClosedFields, fillFrame, installInFrame, pageFrames, unfillFrames, type PageFrame } from './frames';
import type { LoginGuard } from './guard';
import type { FillStatus } from './pageScript';
import { newPlaceholder, startSubstitution, type Substitution } from './substitution';
import type { LoginRecipe, VaultEntry } from './VaultStore';

export type SignInOutcome = 'filled' | 'two-step' | 'username' | 'username-timeout' | 'none' | 'unsafe';
export type SignInResult = {
  outcome: SignInOutcome;
  /** `stand-in`: the page only ever held a stand-in. `page`: the real password was typed into the page under lock. */
  way: 'stand-in' | 'page';
  /** What the site answered to the sign-in, when that was seen. */
  status?: number;
  /** The page was reloaded first because an agent had run a script in it. */
  reloaded: boolean;
  /** The stand-in was tried first and the site did not take it. */
  detour: boolean;
};
export type SignInDeps = {
  /** The page script (see `pageScript.ts`). */
  script: string;
  guard: LoginGuard;
  capture: Capture;
  /** Protocol events of a tab's page; `undefined` when the tab has no page right now. */
  subscribe(tabId: TabId, listener: (method: string, params: unknown) => void): (() => void) | undefined;
  /** A stand-in is in use: it is scrubbed like a secret and never saved as a password. */
  standIn(value: string): void;
  /** The real password of this entry went to the site from this tab (a copy the site echoes back is wiped). */
  used(tabId: TabId, password: string): void;
  learn(id: string, patch: Pick<LoginRecipe, 'target' | 'mode'>): void;
  /** The interception running on each tab: one at a time, or two would answer the same request. */
  sessions: Map<TabId, Substitution>;
  sleep(ms: number): Promise<void>;
};

/** How long the password step of a two-step sign-in may take to appear. */
export const TWO_STEP_WAIT_MS = 12_000;
const TWO_STEP_POLL_MS = 400;
/** How long a request with the stand-in may take to leave after the form was submitted. */
const STAND_IN_WAIT_MS = 5000;
/** How long a filled, not submitted stand-in waits for the agent to submit the form. */
const STAND_IN_IDLE_MS = 90_000;
/** How long the real password stays in the page at most while the site answers. */
const PAGE_WAIT_MS = 8000;
const PAGE_POLL_MS = 200;
const PAGE_SETTLE_MS = 600;
const RELOAD_WAIT_MS = 15_000;
const RELOAD_SETTLE_MS = 300;
const noop = (): undefined => undefined;

export async function signIn(
  deps: SignInDeps,
  tabId: TabId,
  send: CdpSend,
  entry: VaultEntry,
  submit: boolean
): Promise<SignInResult> {
  const site = new URL(entry.origin).host;
  let reloaded = false;
  const subscribe = (listener: (method: string, params: unknown) => void): (() => void) =>
    deps.subscribe(tabId, listener) ?? noop;

  /** A document an agent scripted may hold a listener of the agent: start from a fresh one. */
  const reload = async (): Promise<void> => {
    let loaded = false;
    const off = subscribe((method) => {
      if (method === 'Page.loadEventFired') loaded = true;
    });
    try {
      await send('Page.reload');
      for (let waited = 0; waited < RELOAD_WAIT_MS && !loaded; waited += PAGE_POLL_MS) await deps.sleep(PAGE_POLL_MS);
      await deps.sleep(RELOAD_SETTLE_MS);
    } finally {
      off();
    }
  };

  /**
   * Fills the frames of the entry's own origin only; a password never goes to another origin's frame. `deep` also
   * hands the page script the fields inside closed shadow roots when the first look found no form.
   */
  const attempt = async (password: string, stage: 1 | 2, deep: boolean): Promise<FillStatus> => {
    let unsafe = false;
    const frames = (await pageFrames(send).catch((): PageFrame[] => [])).filter(
      (frame) => frame.origin === entry.origin
    );
    for (const closed of deep ? [false, true] : [false]) {
      for (const frame of frames) {
        try {
          const contextId = await installInFrame(send, frame.id, deps.script);
          if (closed && !(await adoptClosedFields(send, contextId, 'document'))) continue;
          const status = await fillFrame(
            send,
            contextId,
            { username: entry.username, password },
            { submit, stage, recipe: entry.recipe }
          );
          if (status === 'filled' || status === 'username') return status;
          if (status === 'unsafe') unsafe = true;
        } catch {
          // The frame went away (a navigation); the next frame or the next attempt covers it.
        }
      }
      if (unsafe) break;
    }
    return unsafe ? 'unsafe' : 'none';
  };

  /** Fills the sign-in, walking through the account step of a two-step sign-in when there is one. */
  const fill = async (password: string, onFilled: () => void, before: () => void = noop): Promise<SignInOutcome> => {
    before();
    const first = await attempt(password, 1, true);
    if (first === 'filled') onFilled();
    if (first !== 'username' || !submit) return first;
    // Two-step sign-in: the account step was submitted, the password field shows up on the next step.
    for (let waited = 0; waited < TWO_STEP_WAIT_MS; waited += TWO_STEP_POLL_MS) {
      await deps.sleep(TWO_STEP_POLL_MS);
      before();
      const second = await attempt(password, 2, waited % (TWO_STEP_POLL_MS * 5) === 0);
      if (second === 'unsafe') return 'unsafe';
      if (second === 'filled') {
        onFilled();
        return 'two-step';
      }
    }
    return 'username-timeout';
  };

  /** A result, or — when the stand-in could not be used — whether the site was bothered with it (`detour`). */
  const viaStandIn = async (): Promise<SignInResult | { detour: boolean }> => {
    const placeholder = newPlaceholder();
    deps.standIn(placeholder);
    let session: Substitution;
    try {
      await deps.sessions.get(tabId)?.stop();
      session = await startSubstitution({
        send,
        subscribe,
        placeholder,
        password: entry.password,
        origin: entry.origin,
      });
    } catch {
      return { detour: false };
    }
    deps.sessions.set(tabId, session);
    void session.closed.then(() => {
      if (deps.sessions.get(tabId) === session) deps.sessions.delete(tabId);
    });
    const wipe = (): Promise<unknown> => unfillFrames(send, deps.script).catch(noop);
    const outcome = await fill(placeholder, () => session.arm(submit ? STAND_IN_WAIT_MS : STAND_IN_IDLE_MS));
    if (outcome !== 'filled' && outcome !== 'two-step') {
      await session.stop();
      return { outcome, way: 'stand-in', reloaded, detour: false };
    }
    deps.used(tabId, entry.password);
    if (!submit) {
      // The agent submits the form itself; the stand-in is replaced whenever that happens within the limit.
      void session.outcome.then((later) => {
        if (later.sent) deps.learn(entry.id, { mode: 'placeholder', target: later.target });
        return session.closed.then(wipe);
      });
      return { outcome, way: 'stand-in', reloaded, detour: false };
    }
    const sent = await session.outcome;
    if (sent.sent) {
      deps.learn(entry.id, { mode: 'placeholder', target: sent.target });
      void session.closed.then(wipe);
      return { outcome, way: 'stand-in', status: sent.status, reloaded, detour: false };
    }
    await session.stop();
    await wipe();
    // Requests went to the site without the stand-in: the page transforms the password. Remember it.
    if (sent.attempts > 0) deps.learn(entry.id, { mode: 'page' });
    return { detour: true };
  };

  const viaPage = async (detour: boolean): Promise<SignInResult> => {
    let status: number | undefined;
    let answered = false;
    const off = deps.capture.subscribe((tab, password, verdict) => {
      if (tab !== tabId || password !== entry.password) return;
      status = verdict.status;
      answered = true;
    });
    // Locked before every attempt: the account step of a two-step sign-in leads to a new page, which ends a lock.
    let announced = false;
    const lock = (): void => {
      deps.guard.lock(tabId, 'fill', site, announced);
      announced = true;
    };
    lock();
    try {
      const outcome = await fill(entry.password, () => deps.used(tabId, entry.password), lock);
      if (outcome === 'filled' || outcome === 'two-step') {
        // Until the site answered, the page let go of the password, or the limit: not a moment longer.
        for (let waited = 0; waited < PAGE_WAIT_MS && !answered && deps.guard.isLocked(tabId); waited += PAGE_POLL_MS) {
          await deps.sleep(PAGE_POLL_MS);
          // The first moments are not trusted: the page's last word may be from before the fill.
          if (waited >= PAGE_SETTLE_MS && !deps.guard.hasSecret(tabId)) break;
        }
      }
      return { outcome, way: 'page', status, reloaded, detour };
    } finally {
      off();
      // Emptied by field, not by value: the password crosses the protocol once (the fill), never again.
      await unfillFrames(send, deps.script).catch(noop);
      deps.guard.unlock(tabId, 'done');
    }
  };

  if (deps.guard.isTainted(tabId)) {
    await reload();
    reloaded = true;
  }
  if (entry.recipe?.mode === 'page') return viaPage(false);
  const first = await viaStandIn();
  return 'outcome' in first ? first : viaPage(first.detour);
}
