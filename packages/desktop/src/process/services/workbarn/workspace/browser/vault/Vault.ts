/**
 * The browser's vault: sign-ins the user makes in the in-app browser are remembered (encrypted, see
 * `VaultStore.ts`) and can be used again by agents — which never get to read a password.
 *
 *   page ── isolated-world script ── binding ──▶ capture (+ what the network says) ──▶ store (vault.bin, sealed)
 *   agent ── browser_login ──▶ sign-in: a stand-in goes into the form, the password into the request (Fetch)
 *   every agent tool call ──▶ guard: refused while a real password is in the tab's page
 *   any tool result ──▶ scrub() ──▶ agent          settings page ── vault.* requests ──▶ vault
 *
 * Limits: a page that transforms the password itself still gets the real one typed in (locked, then wiped); an
 * agent can still act on a page after the user left a password in it (scripts are refused there, clicks are not);
 * and anything running as the same Windows user can unseal `vault.bin`.
 */

import { randomBytes } from 'node:crypto';
import type { BrowserCoreApi, PageHookContext, TabId, TabInfo, ToolCall, VaultApi, VaultSealer } from '../types';
import { Capture, type Candidate } from './capture';
import { adoptClosedFields, httpOrigin, installInFrames, pageFrames, wipeFrames } from './frames';
import { LoginGuard } from './guard';
import { loginTools } from './loginTools';
import { VAULT_WORLD, vaultPageScript } from './pageScript';
import { Scrubber } from './scrubber';
import { signIn } from './signIn';
import type { Substitution } from './substitution';
import { cleanRecipe, VaultStore, type LoginRecipe, type VaultEntryInfo } from './VaultStore';

const FRAME_QUERY_TIMEOUT_MS = 1500;
const MAX_FIELD = 1024;
/** A password the vault just sent stays "in use" on its tab this long (a copy the site echoes back is wiped). */
const USED_MS = 2 * 60 * 1000;
/** A copied password leaves the clipboard after this long, unless something else was copied meanwhile. */
export const CLIPBOARD_CLEAR_MS = 30_000;
const MAX_STAND_INS = 50;

type Snapshot = { u: string; p: string; k: 'login' | 'new'; r?: unknown };
type PageMessage =
  | { t: 'typed'; k: number; v: string; o?: string; s?: Snapshot }
  | { t: 'held'; k: number; v: string }
  | { t: 'cred'; u: string; p: string; k: 'login' | 'new'; o: string; r?: unknown; sure: boolean }
  | { t: 'user'; u: string; o: string; r?: unknown }
  | { t: 'state'; pw: boolean; held: boolean }
  | { t: 'closed' };
export type VaultClipboard = { readText(): Promise<string>; writeText(text: string): Promise<void>; clear(): void };

/** Clears the clipboard while it still holds this password. When it cannot be read, it is cleared to be safe. */
async function clearCopied(board: VaultClipboard, password: string): Promise<void> {
  const text = await board.readText().catch((): string => password);
  if (text === password) board.clear();
}

const short = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_FIELD;
const kindOf = (value: unknown): 'login' | 'new' => (value === 'new' ? 'new' : 'login');

/** A message of the page script; anything malformed is dropped. */
export function parsePageMessage(payload: unknown): PageMessage | null {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(String(payload)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  if (data.t === 'typed' && typeof data.k === 'number' && short(data.v)) {
    const raw = data.s as Record<string, unknown> | undefined;
    const snapshot =
      raw && short(raw.u) && short(raw.p) && raw.p ? { u: raw.u, p: raw.p, k: kindOf(raw.k), r: raw.r } : undefined;
    return {
      t: 'typed',
      k: data.k,
      v: data.v,
      ...(short(data.o) ? { o: data.o } : {}),
      ...(snapshot ? { s: snapshot } : {}),
    };
  }
  if (data.t === 'held' && typeof data.k === 'number' && short(data.v) && data.v)
    return { t: 'held', k: data.k, v: data.v };
  if (data.t === 'user' && short(data.u) && short(data.o)) return { t: 'user', u: data.u, o: data.o, r: data.r };
  if (data.t === 'cred' && short(data.u) && short(data.p) && data.p && short(data.o)) {
    return { t: 'cred', u: data.u, p: data.p, k: kindOf(data.k), o: data.o, r: data.r, sure: data.sure !== false };
  }
  if (data.t === 'state') return { t: 'state', pw: data.pw === true, held: data.held === true };
  if (data.t === 'closed') return { t: 'closed' };
  return null;
}

export function createVault(options: {
  core: BrowserCoreApi;
  sealer?: VaultSealer;
  dataDir: string;
  now?: () => number;
  /** The system clipboard; Electron's by default. */
  clipboard?: VaultClipboard;
  sleep?: (ms: number) => Promise<void>;
}): VaultApi {
  const { core } = options;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));
  const store = new VaultStore(options.dataDir, options.sealer, now);
  const scrubber = new Scrubber(now);
  /** Unguessable, and only present in the vault's isolated world of each frame. */
  const binding = `__paiVault_${randomBytes(8).toString('hex')}`;
  const script = vaultPageScript(binding);
  const pages = new Map<TabId, { context: PageHookContext; off: () => void }>();
  /** Stand-ins the vault put into pages: scrubbed like secrets, never taken for a password. */
  const standIns = new Set<string>();
  const used = new Map<TabId, { password: string; at: number }>();
  const adopting = new Set<TabId>();
  const sessions = new Map<TabId, Substitution>();
  const fullSites = new Set<string>();
  let warned = false;
  let clipboardTimer: ReturnType<typeof setTimeout> | undefined;

  /** While the vault cannot be read, the scrubber keeps the passwords it knew. */
  const syncSecrets = (): void => {
    const saved = store.passwords();
    if (saved) scrubber.setSaved(saved);
  };
  syncSecrets();

  const tabOf = (tabId: TabId): TabInfo | undefined => pages.get(tabId)?.context.tab() ?? core.tab(tabId);
  const notice = (
    tab: TabInfo | undefined,
    level: 'info' | 'warn',
    code: string,
    params: Record<string, string>
  ): void => {
    if (tab) core.notice({ groupId: tab.groupId, tabId: tab.id, level, code, params });
  };
  /** Tells the user once per run that sign-ins cannot be saved (or that the old vault file was set aside). */
  const warn = (tab: TabInfo | undefined, reason: string): void => {
    if (warned || !tab) return;
    warned = true;
    notice(tab, 'warn', 'vault.unavailable', { reason });
  };
  /** The user wants sign-ins of this site recorded. */
  const saving = (origin: string): boolean => store.settings().autoSave && !store.neverSaves(new URL(origin).hostname);
  const account = (username: string): string => scrubber.scrub(username);

  const guard = new LoginGuard({
    core,
    unlocked: (tabId, reason, why) => {
      // A sign-in of the vault normally wipes its password itself; this is the net below it.
      const recent = used.get(tabId);
      const page = pages.get(tabId);
      if (reason === 'fill' && why === 'timeout' && recent && page) {
        void wipeFrames(page.context.send, script, recent.password).catch((): undefined => undefined);
      }
    },
  });

  const capture = new Capture({
    now,
    postData: async (tabId, requestId) => {
      const page = pages.get(tabId);
      if (!page) return undefined;
      const answer = await page.context.send<{ postData?: string }>('Network.getRequestPostData', { requestId });
      return answer.postData;
    },
    accept: (tabId, candidate) => {
      if (!saving(candidate.origin)) return;
      const tab = tabOf(tabId);
      const site = new URL(candidate.origin).host;
      const { outcome, entry } = store.record(candidate);
      const status = store.status();
      if (outcome === 'unavailable') {
        warn(tab, status.reason ?? 'no-encryption');
        return;
      }
      if (status.reason) warn(tab, status.reason);
      if (outcome === 'full') {
        // Said once per site and run; the sign-in itself went through.
        if (!fullSites.has(site)) notice(tab, 'warn', 'vault.full', { site });
        fullSites.add(site);
        return;
      }
      if (outcome !== 'saved' && outcome !== 'updated') return;
      syncSecrets();
      if (entry) notice(tab, 'info', `vault.${outcome}`, { site, account: account(entry.username) });
    },
    reject: (tabId, candidate) => {
      if (!saving(candidate.origin) || !store.status().available) return;
      // A saved sign-in the site turned down stays as it is; only a new one is reported as not saved.
      const known = store
        .list(candidate.origin)
        .some(
          (entry) =>
            entry.username.toLowerCase() === candidate.username.toLowerCase() &&
            store.get(entry.id)?.password === candidate.password
        );
      if (known) return;
      notice(tabOf(tabId), 'info', 'vault.notSaved', {
        site: new URL(candidate.origin).host,
        account: account(candidate.username),
      });
    },
  });

  const candidateOf = (origin: string, snapshot: Snapshot): Candidate => {
    const recipe: LoginRecipe | undefined = cleanRecipe(snapshot.r);
    return { origin, username: snapshot.u, password: snapshot.p, kind: snapshot.k, ...(recipe ? { recipe } : {}) };
  };

  /** The person at the keyboard typed it — not an agent's own typing, which holds no secret of the user. */
  const typedByUser = (tabId: TabId): boolean => {
    const tab = tabOf(tabId);
    return !tab || tab.busy?.actor !== 'agent' || !!tab.attention;
  };

  const onMessage = (context: PageHookContext, payload: unknown, contextId: unknown): void => {
    const message = parsePageMessage(payload);
    if (!message) return;
    const tabId = context.tabId;
    const field = `${String(contextId)}:${'k' in message ? message.k : ''}`;
    switch (message.t) {
      case 'state':
        guard.pageState(tabId, message.pw, message.held);
        return;
      case 'closed': {
        // The focus went into something the script cannot look into; the protocol can.
        if (adopting.has(tabId) || typeof contextId !== 'number') return;
        adopting.add(tabId);
        void adoptClosedFields(context.send, contextId, 'document.activeElement').finally(() => adopting.delete(tabId));
        return;
      }
      case 'typed': {
        scrubber.note(`typed:${tabId}:${field}`, message.v);
        if (standIns.has(message.v)) return;
        const origin = message.o ? httpOrigin(message.o) : undefined;
        if (!origin) return;
        if (message.v && typedByUser(tabId)) guard.lock(tabId, 'user', new URL(origin).host);
        const snapshot = message.s && !standIns.has(message.s.p) && saving(origin) ? message.s : undefined;
        capture.typed(tabId, field, snapshot ? candidateOf(origin, snapshot) : undefined);
        return;
      }
      case 'held': {
        scrubber.note(`held:${tabId}:${field}`, message.v);
        if (standIns.has(message.v)) return;
        const recent = used.get(tabId);
        if (recent && recent.password === message.v && now() - recent.at < USED_MS) {
          // The site sent the password back into the page (a failed sign-in shown again): take it out.
          void wipeFrames(context.send, script, message.v).catch((): undefined => undefined);
        } else if (store.passwords()?.includes(message.v)) {
          guard.secret(tabId);
        }
        return;
      }
      case 'user': {
        const origin = httpOrigin(message.o);
        if (origin) capture.account(tabId, message.u, origin, cleanRecipe(message.r));
        return;
      }
      case 'cred': {
        // Scrubbed from now on even when it is not saved (switched off, a "never" site, no encryption).
        scrubber.note(`cred:${message.p}`, message.p);
        const origin = httpOrigin(message.o);
        if (!origin || standIns.has(message.p) || !saving(origin)) return;
        capture.credential(
          tabId,
          candidateOf(origin, { u: message.u, p: message.p, k: message.k, r: message.r }),
          message.sure
        );
        return;
      }
    }
  };

  const attach = async (context: PageHookContext): Promise<void> => {
    const tabId = context.tabId;
    pages.get(tabId)?.off();
    const off = context.onEvent((method, params) => {
      try {
        if (method === 'Runtime.bindingCalled') {
          const event = params as { name?: unknown; payload?: unknown; executionContextId?: unknown };
          if (event.name === binding) onMessage(context, event.payload, event.executionContextId);
        } else if (method === 'Page.frameNavigated') {
          if (!(params as { frame?: { parentId?: string } }).frame?.parentId) guard.navigated(tabId);
        } else if (method.startsWith('Network.')) {
          capture.event(tabId, method, params);
        }
      } catch (error) {
        console.warn('[Browser vault] page event failed:', (error as Error)?.name);
      }
    });
    pages.set(tabId, { context, off });
    try {
      await context.send('Page.enable');
      await context.send('Runtime.enable');
      await context.send('Runtime.addBinding', { name: binding, executionContextName: VAULT_WORLD });
      await context.send('Page.addScriptToEvaluateOnNewDocument', { source: script, worldName: VAULT_WORLD });
      await installInFrames(context.send, script);
    } catch (error) {
      console.warn('[Browser vault] page hook not installed:', (error as Error)?.message);
    }
  };

  core.on((event) => {
    if (event.type === 'activity') {
      // Marked when the script really starts, so a navigation queued before it does not clear the mark.
      const { entry } = event;
      if (entry.actor === 'agent' && entry.tool === 'browser_eval' && entry.status === 'running')
        guard.taint(entry.tabId);
      return;
    }
    if (event.type !== 'tabs') return;
    // Forget the per-tab state of closed tabs.
    for (const [tabId, page] of pages) {
      if (core.tab(tabId)) continue;
      page.off();
      pages.delete(tabId);
      capture.forget(tabId);
      guard.forget(tabId);
      used.delete(tabId);
      void sessions.get(tabId)?.stop();
    }
  });

  /** Origins of the frames a tab shows; empty when the page cannot be asked right now (asleep, navigating). */
  const frameOrigins = async (tabId: TabId): Promise<string[]> => {
    const page = pages.get(tabId);
    if (!page) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<string[]>((resolve) => {
      timer = setTimeout(() => resolve([]), FRAME_QUERY_TIMEOUT_MS);
    });
    const query = pageFrames(page.context.send).then(
      (frames) => frames.map((frame) => frame.origin),
      (): string[] => []
    );
    try {
      return await Promise.race([query, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  const tools = loginTools({
    core,
    store,
    frameOrigins,
    scrub: (text) => scrubber.scrub(text),
    notice: (tab, code, entry: VaultEntryInfo) =>
      notice(tab, 'info', code, { site: new URL(entry.origin).host, account: account(entry.username) }),
    signIn: (tabId, send, entry, submit) =>
      signIn(
        {
          script,
          guard,
          capture,
          sessions,
          sleep,
          subscribe: (tab, listener) => pages.get(tab)?.context.onEvent(listener),
          standIn: (value) => {
            standIns.add(value);
            scrubber.note(`stand-in:${value}`, value);
            if (standIns.size > MAX_STAND_INS) standIns.delete(standIns.values().next().value as string);
          },
          used: (tab, password) => used.set(tab, { password, at: now() }),
          learn: (id, patch) => store.learn(id, patch),
        },
        tabId,
        send,
        entry,
        submit
      ),
  });

  const entryOf = (payload: Record<string, unknown>): NonNullable<ReturnType<VaultStore['get']>> => {
    const entry = store.get(String(payload.id ?? ''));
    if (!entry) throw new Error('Saved login not found.');
    return entry;
  };

  return {
    hook: { name: 'vault', attach },
    scrub: (text) => scrubber.scrub(text),
    tools: () => tools,
    guard: (call: ToolCall) => guard.check(call),
    // Only Workbarn's own windows reach these (the bridge checks the sender); agents cannot call them.
    ipc: () => ({
      'vault.status': () => store.status(),
      'vault.list': () => ({ entries: store.list() }),
      'vault.reveal': (payload) => ({ password: entryOf(payload).password }),
      /** The password goes to the clipboard without passing through the window, and leaves it again by itself. */
      'vault.copy': async (payload) => {
        const { password } = entryOf(payload);
        const board = options.clipboard ?? (await import('electron')).clipboard;
        await board.writeText(password);
        clearTimeout(clipboardTimer);
        clipboardTimer = setTimeout(() => {
          void clearCopied(board, password);
        }, CLIPBOARD_CLEAR_MS);
        return { copied: true, clearsAfterMs: CLIPBOARD_CLEAR_MS };
      },
      'vault.delete': (payload) => {
        const entry = store.get(String(payload.id ?? ''));
        const removed = entry ? store.remove(entry.id) : false;
        // A page may still hold the deleted password in a field, so it stays scrubbed for a while.
        if (entry && removed) scrubber.note(`deleted:${entry.id}`, entry.password);
        syncSecrets();
        return { removed };
      },
      'vault.broken.delete': () => ({ removed: store.removeBroken() }),
      'vault.settings.get': () => store.settings(),
      'vault.settings.set': (payload) => store.setSettings(payload),
    }),
  };
}
