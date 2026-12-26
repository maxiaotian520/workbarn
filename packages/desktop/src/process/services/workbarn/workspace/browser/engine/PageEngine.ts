/**
 * The page of one tab as the tools use it: structured reading (text, elements, network data), actions, and — only on
 * request — pixels. It talks to the page over the DevTools protocol and through a small script it runs in an
 * isolated world of every frame (`pageAgent.ts`); it never needs the page to be on screen.
 */

import type { WebContents } from 'electron';
import type { CdpSend, NavigateAction, PageEngineBase, TabId } from '../types';
import { runSteps } from './actions';
import { CdpConnection, isContextGone } from './cdp';
import { diffItems, snapshotItems, type ItemDelta } from './format';
import { NetworkRecorder } from './NetworkRecorder';
import { PAGE_AGENT_CORE, PAGE_AGENT_WORLD } from './pageAgent';
import { PAGE_AGENT_READ } from './pageAgentRead';
import {
  StaleRefError,
  type ActResult,
  type ActStep,
  type ConsoleEntry,
  type DialogInfo,
  type ElementInfo,
  type FrameInfo,
  type Locator,
  type NavigateResult,
  type PageDigest,
  type ReadResult,
  type RequestOptions,
  type RequestResult,
  type Snapshot,
  type SnapshotFrame,
} from './types';

const MAX_FRAMES = 40;
const PAGE_CALL_TIMEOUT_MS = 10_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const HIGHLIGHT_MS = 900;
const REF_PATTERN = /^(f\d+)?e\d+$/;

type FrameTree = { frame: { id: string; url: string; parentId?: string }; childFrames?: FrameTree[] };
type Evaluated = {
  result?: { type?: string; subtype?: string; value?: unknown; description?: string; objectId?: string };
  exceptionDetails?: { text?: string; exception?: { description?: string; className?: string } };
};
type PageState = {
  doc: string;
  url: string;
  title: string;
  ready: string;
  hidden: boolean;
  shown: boolean;
  quiet: number;
};
type PageSnapshot = { items: ElementInfo[]; truncated: number; doc: string; url: string; title: string };
type Scope = { gone?: boolean; error?: string };

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const noop = (): undefined => undefined;

const exceptionText = (details: NonNullable<Evaluated['exceptionDetails']>): string =>
  (details.exception?.description ?? details.text ?? 'Script error').split('\n    at ')[0];

export type PageEngineOptions = { tabId: TabId; webContents: WebContents };

export class PageEngine implements PageEngineBase {
  readonly tabId: TabId;
  readonly webContents: WebContents;
  readonly cdp: CdpConnection;
  readonly network: NetworkRecorder;
  readonly send: CdpSend;
  /** `auto`: script dialogs (alert, confirm…) are answered at once and reported; `user`: left to the person. */
  dialogMode: 'auto' | 'user' = 'auto';
  dialogAnswer: 'accept' | 'dismiss' = 'accept';

  /** Whether no window shows the page. Every page starts that way. */
  private parked = true;
  private connected = false;
  private readonly frameKeys = new Map<string, string>();
  private readonly contexts = new Map<string, number>();
  private readonly childSessions = new Map<string, string>();
  private readonly overlayReady = new Set<string>();
  private readonly dialogs: DialogInfo[] = [];
  private readonly consoleEntries: ConsoleEntry[] = [];
  private consoleSequence = 0;
  private refSequence = 0;
  private frameSequence = 0;
  private baseline?: { documentId: string; items: Map<string, string> };
  private readCache?: { key: string; text: string };
  private highlightTimer?: NodeJS.Timeout;
  private unsubscribe?: () => void;

  constructor(options: PageEngineOptions) {
    this.tabId = options.tabId;
    this.webContents = options.webContents;
    this.cdp = new CdpConnection(options.webContents);
    this.send = this.cdp.send;
    this.network = new NetworkRecorder((entry) =>
      this.cdp.sendTo<{ body: string; base64Encoded: boolean }>(entry.sessionId, 'Network.getResponseBody', {
        requestId: entry.requestId,
      })
    );
  }

  /** Connects to the page and switches on what is always needed: page events, the network record, frame sessions. */
  async attach(options: { fresh?: boolean } = {}): Promise<void> {
    // A view that has never loaded anything has no page yet, and every protocol command to it waits forever.
    // Only for a view we created ourselves: a popup gets its first page from the site that opened it.
    const contents = this.webContents;
    if (options.fresh && !contents.isDestroyed() && !contents.getURL() && !contents.isLoading())
      await contents.loadURL('about:blank').catch(noop);
    this.cdp.attach();
    this.unsubscribe?.();
    this.unsubscribe = this.cdp.on((method, params, sessionId) => this.onEvent(method, params, sessionId));
    await this.enable(undefined);
    this.connected = true;
    await this.keepDrawing();
  }

  setParked(parked: boolean): void {
    if (this.parked === parked) return;
    this.parked = parked;
    void this.keepDrawing();
  }

  /**
   * Since Electron 45 (Chromium 156) a page in a window that is off every display is no longer drawn: it gets no
   * animation frames and real mouse input is never answered, so agents fell back to scripted clicks. A page that is
   * told it has the focus keeps being drawn, also on the next sites it visits. A page in a visible window gets the
   * real focus state.
   */
  private async keepDrawing(): Promise<void> {
    if (!this.connected || this.webContents.isDestroyed()) return;
    await this.cdp.sendTo(undefined, 'Emulation.setFocusEmulationEnabled', { enabled: this.parked }, 2000).catch(noop);
  }

  detach(): void {
    this.connected = false;
    clearTimeout(this.highlightTimer);
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.cdp.detach();
    this.contexts.clear();
    this.childSessions.clear();
    this.overlayReady.clear();
  }

  private async enable(sessionId: string | undefined): Promise<void> {
    await this.cdp.sendTo(sessionId, 'Page.enable');
    // `Runtime.compileScript` (browser_eval) refuses to run until the runtime agent is on.
    await this.cdp.sendTo(sessionId, 'Runtime.enable');
    // Browser-side messages (failed requests, blocked content) join the page's own console output.
    await this.cdp.sendTo(sessionId, 'Log.enable').catch(noop);
    await this.cdp
      .sendTo(sessionId, 'Network.enable', {
        maxTotalBufferSize: 64 * 1024 * 1024,
        maxResourceBufferSize: 8 * 1024 * 1024,
      })
      .catch(() => this.cdp.sendTo(sessionId, 'Network.enable'));
    const auto = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
    await this.cdp
      .sendTo(sessionId, 'Target.setAutoAttach', { ...auto, filter: [{ type: 'iframe' }] })
      .catch(() => this.cdp.sendTo(sessionId, 'Target.setAutoAttach', auto))
      .catch(noop);
  }

  private onEvent(method: string, params: unknown, sessionId?: string): void {
    this.network.handle(method, params, sessionId);
    if (method === 'Target.attachedToTarget') {
      const event = params as { sessionId: string; targetInfo?: { type?: string; targetId?: string } };
      if (event.targetInfo?.type !== 'iframe' || !event.targetInfo.targetId) return;
      this.childSessions.set(event.targetInfo.targetId, event.sessionId);
      void this.enable(event.sessionId).catch(noop);
    } else if (method === 'Target.detachedFromTarget') {
      const gone = (params as { sessionId?: string }).sessionId;
      for (const [targetId, child] of this.childSessions) if (child === gone) this.childSessions.delete(targetId);
      if (gone) this.overlayReady.delete(gone);
    } else if (method === 'Page.frameNavigated') {
      this.contexts.delete((params as { frame?: { id?: string } }).frame?.id ?? '');
    } else if (method === 'Page.frameDetached') {
      this.contexts.delete((params as { frameId?: string }).frameId ?? '');
    } else if (method === 'Runtime.consoleAPICalled') {
      const event = params as { type?: string; args?: RemoteValue[]; stackTrace?: { callFrames?: CallFrame[] } };
      const frame = event.stackTrace?.callFrames?.[0];
      this.recordConsole(consoleLevel(event.type), (event.args ?? []).map(remoteText).join(' '), frame);
    } else if (method === 'Runtime.exceptionThrown') {
      const details = (params as { exceptionDetails?: ExceptionDetails }).exceptionDetails;
      if (details)
        this.recordConsole('error', details.exception?.description ?? details.text ?? 'Uncaught error', {
          url: details.url,
          lineNumber: details.lineNumber,
        });
    } else if (method === 'Log.entryAdded') {
      const entry = (params as { entry?: { level?: string; text?: string; url?: string; lineNumber?: number } }).entry;
      if (entry?.text) this.recordConsole(consoleLevel(entry.level), entry.text, entry);
    } else if (method === 'Page.javascriptDialogOpening') {
      if (this.dialogMode !== 'auto') return;
      const event = params as { type?: string; message?: string; defaultPrompt?: string };
      const accept = event.type === 'beforeunload' || this.dialogAnswer === 'accept';
      this.dialogs.push({
        type: event.type ?? 'alert',
        message: (event.message ?? '').slice(0, 500),
        handled: accept ? 'accepted' : 'dismissed',
      });
      if (this.dialogs.length > 20) this.dialogs.shift();
      void this.cdp
        .sendTo(sessionId, 'Page.handleJavaScriptDialog', { accept, promptText: event.defaultPrompt ?? '' })
        .catch(noop);
    }
  }

  private recordConsole(
    level: ConsoleEntry['level'],
    text: string,
    where?: { url?: string; lineNumber?: number }
  ): void {
    // Electron's own development-time notice about the page's CSP is not something the page said.
    if (text.startsWith('%cElectron Security Warning')) return;
    this.consoleSequence += 1;
    this.consoleEntries.push({
      id: this.consoleSequence,
      at: Date.now(),
      level,
      text: text.slice(0, MAX_CONSOLE_TEXT),
      source: where?.url
        ? `${where.url}${where.lineNumber === undefined ? '' : `:${where.lineNumber + 1}`}`
        : undefined,
    });
    if (this.consoleEntries.length > MAX_CONSOLE_ENTRIES) this.consoleEntries.shift();
  }

  /** What the page wrote to its console and the errors it threw, oldest first. */
  console(options: { level?: ConsoleEntry['level']; since?: number; limit?: number; clear?: boolean } = {}): {
    entries: ConsoleEntry[];
    total: number;
  } {
    const order = CONSOLE_LEVELS.indexOf(options.level ?? 'debug');
    const matching = this.consoleEntries.filter(
      (entry) => CONSOLE_LEVELS.indexOf(entry.level) >= order && entry.id > (options.since ?? 0)
    );
    const entries = matching.slice(-Math.max(1, options.limit ?? 50));
    if (options.clear) this.consoleEntries.length = 0;
    return { entries, total: matching.length };
  }

  /** Script dialogs answered since the last call. */
  drainDialogs(): DialogInfo[] {
    return this.dialogs.splice(0);
  }

  // ── frames ────────────────────────────────────────────────────────────────────────────────────────────────────

  private keyOf(frameId: string): string {
    let key = this.frameKeys.get(frameId);
    if (!key) {
      key = `f${++this.frameSequence}`;
      this.frameKeys.set(frameId, key);
    }
    return key;
  }

  /** Every frame of the page, the main frame first; frames in other processes come from their own sessions. */
  async frames(): Promise<FrameInfo[]> {
    const out: FrameInfo[] = [];
    const walk = async (sessionId: string | undefined): Promise<void> => {
      const { frameTree } = await this.cdp.sendTo<{ frameTree: FrameTree }>(sessionId, 'Page.getFrameTree');
      const visit = (node: FrameTree, top: boolean): void => {
        if (out.length >= MAX_FRAMES) return;
        const main = top && !sessionId;
        out.push({
          key: main ? '' : this.keyOf(node.frame.id),
          frameId: node.frame.id,
          sessionId,
          url: node.frame.url,
          parentId: node.frame.parentId,
        });
        for (const child of node.childFrames ?? []) visit(child, false);
      };
      visit(frameTree, true);
    };
    await walk(undefined);
    for (const sessionId of new Set(this.childSessions.values())) await walk(sessionId).catch(noop);
    return out;
  }

  async mainFrame(): Promise<FrameInfo> {
    const { frameTree } = await this.cdp.sendTo<{ frameTree: FrameTree }>(undefined, 'Page.getFrameTree');
    return { key: '', frameId: frameTree.frame.id, url: frameTree.frame.url };
  }

  /** The frame a ref belongs to. A ref of a frame that no longer exists is stale. */
  frameOfRef(ref: string, frames: FrameInfo[]): FrameInfo {
    const match = REF_PATTERN.exec(ref);
    if (!match)
      throw new Error(
        `"${ref}" is not an element ref. Refs look like e12 or f1e3 and come from browser_snapshot / browser_find.`
      );
    const frame = frames.find((item) => item.key === (match[1] ?? ''));
    if (!frame) throw new StaleRefError(ref);
    return frame;
  }

  /**
   * Where a frame's top-left corner is in the page's viewport, for real mouse input. `null` when it cannot be
   * worked out — the caller then acts at script level.
   */
  async frameOrigin(frame: FrameInfo): Promise<{ x: number; y: number } | null> {
    if (!frame.key) return { x: 0, y: 0 };
    try {
      const frames = await this.frames();
      let x = 0;
      let y = 0;
      let current: FrameInfo | undefined = frames.find((item) => item.frameId === frame.frameId);
      for (let depth = 0; current && current.key && depth < 12; depth += 1) {
        const parent: FrameInfo | undefined = frames.find((item) => item.frameId === current?.parentId);
        if (!parent) return null;
        const owner = await this.cdp.sendTo<{ backendNodeId: number }>(parent.sessionId, 'DOM.getFrameOwner', {
          frameId: current.frameId,
        });
        const box = await this.cdp.sendTo<{ model: { content: number[] } }>(parent.sessionId, 'DOM.getBoxModel', {
          backendNodeId: owner.backendNodeId,
        });
        x += box.model.content[0];
        y += box.model.content[1];
        // The box is relative to the viewport of the parent's session root; continue from that root.
        let root: FrameInfo = parent;
        for (;;) {
          const above = frames.find((item) => item.frameId === root.parentId);
          if (!above || above.sessionId !== root.sessionId) break;
          root = above;
        }
        current = root;
      }
      return { x, y };
    } catch {
      return null;
    }
  }

  // ── the in-page script ────────────────────────────────────────────────────────────────────────────────────────

  private async context(frame: FrameInfo): Promise<number> {
    const cached = this.contexts.get(frame.frameId);
    if (cached !== undefined) return cached;
    const world = await this.cdp.sendTo<{ executionContextId: number }>(frame.sessionId, 'Page.createIsolatedWorld', {
      frameId: frame.frameId,
      worldName: PAGE_AGENT_WORLD,
    });
    this.contexts.set(frame.frameId, world.executionContextId);
    return world.executionContextId;
  }

  private async evaluateIn(
    frame: FrameInfo,
    contextId: number,
    expression: string,
    timeoutMs: number
  ): Promise<Evaluated> {
    const answer = await this.cdp.sendTo<Evaluated>(
      frame.sessionId,
      'Runtime.evaluate',
      { expression, contextId, returnByValue: true, awaitPromise: true },
      timeoutMs
    );
    if (answer.exceptionDetails) throw new Error(exceptionText(answer.exceptionDetails));
    return answer;
  }

  /** Calls a function of the in-page script in one frame (installing the script first if the document is new). */
  async call<T>(frame: FrameInfo, name: string, args: unknown[] = [], timeoutMs = PAGE_CALL_TIMEOUT_MS): Promise<T> {
    const expression = `globalThis.__pai ? globalThis.__pai.call(${JSON.stringify(name)}, ${JSON.stringify(args)}) : "__none__"`;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const contextId = await this.context(frame);
        let raw = (await this.evaluateIn(frame, contextId, expression, timeoutMs)).result?.value;
        if (raw === '__none__') {
          const source = `(function (PREFIX, BASE, EXTRA) {${PAGE_AGENT_CORE}\n})(${JSON.stringify(frame.key)}, ${this.refSequence}, function (api, t) {${PAGE_AGENT_READ}\n});`;
          await this.evaluateIn(frame, contextId, source, timeoutMs);
          raw = (await this.evaluateIn(frame, contextId, expression, timeoutMs)).result?.value;
        }
        const parsed = JSON.parse(String(raw)) as { v: T; n: number };
        if (parsed.n > this.refSequence) this.refSequence = parsed.n;
        return parsed.v;
      } catch (error) {
        this.contexts.delete(frame.frameId);
        if (attempt >= 1 || !isContextGone(error)) throw error;
      }
    }
  }

  /** The protocol handle of a ref'd element (for highlighting and file upload). */
  async objectId(frame: FrameInfo, ref: string): Promise<string | undefined> {
    const contextId = await this.context(frame);
    const answer = await this.cdp.sendTo<Evaluated>(frame.sessionId, 'Runtime.evaluate', {
      expression: `globalThis.__pai ? globalThis.__pai.el(${JSON.stringify(ref)}) : null`,
      contextId,
      returnByValue: false,
    });
    return answer.result?.objectId;
  }

  /** Draws a box around the element the agent is about to use. Changes nothing in the page; failures are ignored. */
  async highlight(frame: FrameInfo, ref: string): Promise<void> {
    try {
      const session = frame.sessionId ?? '';
      if (!this.overlayReady.has(session)) {
        await this.cdp.sendTo(frame.sessionId, 'DOM.enable');
        await this.cdp.sendTo(frame.sessionId, 'Overlay.enable');
        this.overlayReady.add(session);
      }
      const objectId = await this.objectId(frame, ref);
      if (!objectId) return;
      await this.cdp.sendTo(frame.sessionId, 'Overlay.highlightNode', {
        objectId,
        highlightConfig: {
          showInfo: false,
          contentColor: { r: 64, g: 128, b: 255, a: 0.22 },
          borderColor: { r: 64, g: 128, b: 255, a: 0.95 },
        },
      });
      void this.cdp.sendTo(frame.sessionId, 'Runtime.releaseObject', { objectId }).catch(noop);
      clearTimeout(this.highlightTimer);
      this.highlightTimer = setTimeout(() => {
        void this.cdp.sendTo(frame.sessionId, 'Overlay.hideHighlight').catch(noop);
      }, HIGHLIGHT_MS);
    } catch {
      // Cosmetic only.
    }
  }

  zoom(): number {
    try {
      return this.webContents.getZoomFactor() || 1;
    } catch {
      return 1;
    }
  }

  // ── looking ───────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The elements a user could click or fill, each with a ref. From the second call on (same document, no scope)
   * `delta` says what changed since the last one; `full` skips that.
   */
  async snapshot(
    options: { full?: boolean; ref?: string; selector?: string; viewport?: boolean; limit?: number } = {}
  ): Promise<{ snapshot: Snapshot; delta?: ItemDelta }> {
    const frames = await this.frames();
    const scoped = !!(options.ref || options.selector);
    const targets = options.ref ? [this.frameOfRef(options.ref, frames)] : options.selector ? [frames[0]] : frames;
    const query = { ref: options.ref, selector: options.selector, viewport: options.viewport, limit: options.limit };
    const parts = await Promise.all(
      targets.map(async (frame): Promise<(SnapshotFrame & { page: PageSnapshot }) | null> => {
        try {
          const page = await this.call<PageSnapshot & Scope>(frame, 'snapshot', [query]);
          if (page.gone) throw new StaleRefError(options.ref ?? '');
          if (page.error) throw new Error(page.error);
          return { key: frame.key, url: page.url, items: page.items, truncated: page.truncated, page };
        } catch (error) {
          if (!frame.key || scoped) throw error;
          return null;
        }
      })
    );
    const main = parts[0];
    if (!main) throw new Error('The page could not be read.');
    const snapshot: Snapshot = {
      url: this.webContents.getURL() || main.page.url,
      title: this.webContents.getTitle() || main.page.title,
      frames: parts
        .filter((part): part is NonNullable<typeof part> => !!part && (!part.key || part.items.length > 0))
        .map(({ key, url, items, truncated }) => ({ key, url, items, truncated })),
    };
    if (scoped || options.viewport) return { snapshot };
    const items = snapshotItems(snapshot);
    const before = this.baseline;
    this.baseline = { documentId: main.page.doc, items };
    if (options.full || !before || before.documentId !== main.page.doc) return { snapshot };
    return { snapshot, delta: diffItems(before.items, items) };
  }

  /** The page (or one element) as Markdown. Frames with content are appended. */
  async read(options: { ref?: string; selector?: string; full?: boolean; links?: boolean } = {}): Promise<ReadResult> {
    const frames = await this.frames();
    const scoped = !!(options.ref || options.selector);
    const first = options.ref ? this.frameOfRef(options.ref, frames) : frames[0];
    const main = await this.call<ReadResult & Scope>(first, 'read', [options]);
    if (main.gone) throw new StaleRefError(options.ref ?? '');
    if (main.error) throw new Error(main.error);
    if (scoped) return main;
    const extra = await Promise.all(
      frames.slice(1).map(async (frame) => {
        try {
          const state = await this.call<PageState>(frame, 'state');
          if (!state.shown) return '';
          const part = await this.call<ReadResult>(frame, 'read', [{ full: true, links: options.links }]);
          return part.markdown ? `\n\n--- frame ${frame.key} (${part.url}) ---\n\n${part.markdown}` : '';
        } catch {
          return '';
        }
      })
    );
    return { ...main, markdown: main.markdown + extra.join('') };
  }

  /** A cached copy of the last long read, so a follow-up call with an offset continues the same text. */
  cachedRead(key: string): string | undefined {
    return this.readCache?.key === key ? this.readCache.text : undefined;
  }
  cacheRead(key: string, text: string): void {
    this.readCache = { key, text };
  }

  /** Elements matching a text / role / selector, best first, across all frames. */
  async find(query: Locator & { limit?: number; hidden?: boolean }): Promise<{ items: ElementInfo[]; total: number }> {
    const frames = await this.frames();
    const limit = query.limit ?? 20;
    const parts = await Promise.all(
      (query.selector ? frames.slice(0, 1) : frames).map((frame) =>
        this.call<{ items: ElementInfo[]; total: number }>(frame, 'find', [{ ...query, limit }]).catch(
          (error: unknown) => {
            if (!frame.key) throw error;
            return { items: [] as ElementInfo[], total: 0 };
          }
        )
      )
    );
    return {
      items: parts.flatMap((part) => part.items).slice(0, limit),
      total: parts.reduce((sum, part) => sum + part.total, 0),
    };
  }

  /** What the page shows right now, for the before/after comparison of an action. */
  async digest(): Promise<PageDigest> {
    type FrameDigest = PageState & { items?: ElementInfo[]; lines?: string[] };
    const frames = await this.frames();
    const parts = await Promise.all(
      frames.map((frame) => this.call<FrameDigest>(frame, 'digest').catch((): FrameDigest | null => null))
    );
    const main = parts[0];
    const digest: PageDigest = {
      url: this.webContents.getURL(),
      title: this.webContents.getTitle(),
      documentId: main?.doc ?? `unreadable:${this.webContents.getURL()}`,
      lines: [],
      items: new Map(),
    };
    for (const part of parts) {
      if (!part?.shown) continue;
      digest.lines.push(...(part.lines ?? []));
      for (const [ref, line] of snapshotItems({
        url: '',
        title: '',
        frames: [{ key: '', url: '', items: part.items ?? [], truncated: 0 }],
      }))
        digest.items.set(ref, line);
    }
    return digest;
  }

  /** Waits until the page has calmed down after an action: no load, no requests in flight, no DOM changes. */
  async settle(maxMs = 4000): Promise<void> {
    const started = Date.now();
    await delay(60);
    for (;;) {
      const loading = !this.webContents.isDestroyed() && this.webContents.isLoading();
      const limit = loading ? Math.max(maxMs, 12_000) : maxMs;
      if (Date.now() - started >= limit) return;
      if (!loading && this.network.quietFor() >= 200) {
        const quiet = await this.mainFrame()
          .then((frame) => this.call<PageState>(frame, 'state', [], 3000))
          .then(
            (state) => state.quiet,
            () => 0
          );
        if (quiet >= 120) return;
      }
      await delay(60);
    }
  }

  // ── doing ─────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Runs steps one after the other, stops at the first failure, and reports what the page did in response. */
  act(steps: ActStep[]): Promise<ActResult> {
    return runSteps(this, steps);
  }

  async navigate(action: NavigateAction, timeoutMs = NAVIGATION_TIMEOUT_MS): Promise<NavigateResult> {
    const contents = this.webContents;
    let error: string | undefined;
    const state = (): NavigateResult => ({
      url: contents.getURL(),
      title: contents.getTitle(),
      loading: contents.isLoading(),
      ...(error ? { error } : {}),
    });
    if (action.type === 'stop') {
      contents.stop();
      return state();
    }
    const history = contents.navigationHistory;
    if (action.type === 'back' && !history.canGoBack()) return { ...state(), error: 'There is no page to go back to.' };
    if (action.type === 'forward' && !history.canGoForward())
      return { ...state(), error: 'There is no page to go forward to.' };
    const done = new Promise<void>((resolve) => {
      const events = ['did-stop-loading', 'did-navigate-in-page', 'destroyed'] as const;
      const finish = (): void => {
        clearTimeout(timer);
        for (const name of events) contents.removeListener(name as 'did-stop-loading', finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      for (const name of events) contents.once(name as 'did-stop-loading', finish);
    });
    if (action.type === 'url')
      contents.loadURL(action.url).catch((failure: Error) => {
        // ERR_ABORTED: the page itself went somewhere else while loading (a redirect by script) — not a failure.
        if (!/ERR_ABORTED/.test(failure?.message ?? '')) error = failure?.message ?? String(failure);
      });
    else if (action.type === 'back') history.goBack();
    else if (action.type === 'forward') history.goForward();
    else contents.reload();
    await done;
    if (contents.isDestroyed()) throw new Error('The tab was closed.');
    const result = state();
    if (action.type === 'url' || action.type === 'reload') result.status = this.network.documentStatus();
    return result;
  }

  /**
   * Runs JavaScript in the page's own world and returns its JSON value. Accepts an expression or a function body
   * (with `return`); promises are awaited.
   */
  async evaluate(code: string, timeoutMs = 15_000): Promise<{ value: unknown; type: string }> {
    const expression = `(async () => { return (\n${code}\n); })()`;
    const compiled = await this.cdp.sendTo<Evaluated>(undefined, 'Runtime.compileScript', {
      expression,
      sourceURL: '',
      persistScript: false,
    });
    const source = compiled.exceptionDetails ? `(async () => {\n${code}\n})()` : expression;
    const answer = await this.cdp.sendTo<Evaluated>(
      undefined,
      'Runtime.evaluate',
      { expression: source, returnByValue: true, awaitPromise: true, userGesture: true, timeout: timeoutMs },
      timeoutMs + 2000
    );
    if (answer.exceptionDetails) throw new Error(exceptionText(answer.exceptionDetails));
    const result = answer.result ?? {};
    return { value: result.value, type: result.subtype ?? result.type ?? 'undefined' };
  }

  /** An HTTP request with the browser's sign-in state (cookies of its session), without opening a page. */
  async request(options: RequestOptions): Promise<RequestResult> {
    return sessionRequest(this.webContents.session, options);
  }

  /** A picture of the page — only for tasks that really need to see it. Fails when the tab is on no visible surface. */
  async capture(options: { fullPage?: boolean; ref?: string } = {}): Promise<{ data: string; mimeType: string }> {
    let clip: Record<string, number> | undefined;
    if (options.ref) {
      const frame = this.frameOfRef(options.ref, await this.frames());
      await this.call(frame, 'check', [options.ref, { hit: false, enabled: false }]);
      const check = await this.call<{ gone?: boolean; box?: number[] }>(frame, 'check', [
        options.ref,
        { hit: false, enabled: false },
      ]);
      if (check.gone) throw new StaleRefError(options.ref);
      const origin = await this.frameOrigin(frame);
      if (check.box && origin)
        clip = {
          x: origin.x + check.box[0],
          y: origin.y + check.box[1],
          width: check.box[2],
          height: check.box[3],
          scale: 1,
        };
    }
    // A picture does not pass the text scrubber, so secret fields are drawn as dots while it is taken.
    const pictured = await this.frames().catch((): FrameInfo[] => []);
    const mask = (on: boolean): Promise<unknown> =>
      Promise.all(pictured.map((frame) => this.call(frame, 'maskSecrets', [on], 2000).catch(noop)));
    await mask(true);
    try {
      const shot = await this.cdp.sendTo<{ data: string }>(
        undefined,
        'Page.captureScreenshot',
        { format: 'jpeg', quality: 72, captureBeyondViewport: !!options.fullPage, ...(clip ? { clip } : {}) },
        15_000
      );
      return { data: shot.data, mimeType: 'image/jpeg' };
    } catch (error) {
      throw new Error(
        `No picture could be taken (${(error as Error)?.message ?? String(error)}). The tab may not be on a visible surface; ` +
          'use browser_read / browser_snapshot instead, which never need the page to be visible.',
        { cause: error }
      );
    } finally {
      await mask(false);
    }
  }
}

const MAX_CONSOLE_ENTRIES = 300;
const MAX_CONSOLE_TEXT = 2000;
const CONSOLE_LEVELS: Array<ConsoleEntry['level']> = ['debug', 'info', 'warning', 'error'];
type RemotePreview = { overflow?: boolean; properties?: Array<{ name: string; value?: string; type?: string }> };
type RemoteValue = {
  type?: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  unserializableValue?: string;
  preview?: RemotePreview;
};
type CallFrame = { url?: string; lineNumber?: number };
type ExceptionDetails = { text?: string; url?: string; lineNumber?: number; exception?: { description?: string } };

const consoleLevel = (type: string | undefined): ConsoleEntry['level'] =>
  type === 'error' || type === 'assert'
    ? 'error'
    : type === 'warning' || type === 'warn'
      ? 'warning'
      : type === 'debug' || type === 'verbose' || type === 'trace'
        ? 'debug'
        : 'info';

/** One console argument as text: plain values as they are, objects by their short description. */
function remoteText(value: RemoteValue): string {
  if (value.type === 'string') return String(value.value ?? '');
  if (value.value !== undefined && typeof value.value !== 'object') return String(value.value);
  if (value.value && typeof value.value === 'object') {
    try {
      return JSON.stringify(value.value).slice(0, 500);
    } catch {
      // Falls through to the description.
    }
  }
  if (value.preview?.properties?.length && value.subtype !== 'error') {
    const list = value.subtype === 'array';
    const parts = value.preview.properties.map((property) => {
      const shown = property.type === 'string' ? JSON.stringify(property.value ?? '') : (property.value ?? '');
      return list ? shown : `${property.name}: ${shown}`;
    });
    if (value.preview.overflow) parts.push('…');
    return list ? `[${parts.join(', ')}]` : `{${parts.join(', ')}}`;
  }
  return value.unserializableValue ?? value.description ?? value.subtype ?? value.type ?? '';
}

const TEXT_TYPES = /json|text\/|xml|javascript|x-www-form-urlencoded|graphql|csv|html/i;

/** `session.fetch` with limits: http(s) only, a size cap, a time limit. */
export async function sessionRequest(
  session: { fetch: (url: string, init?: RequestInit) => Promise<Response> },
  options: RequestOptions
): Promise<RequestResult> {
  let url: URL;
  try {
    url = new URL(options.url);
  } catch {
    throw new Error(`"${options.url}" is not a valid URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('Only http and https URLs can be requested.');
  const method = (options.method ?? 'GET').toUpperCase();
  const maxBytes = Math.min(Math.max(1, options.maxBytes ?? 200_000), 5_000_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(options.timeoutMs ?? 30_000, 120_000));
  try {
    const response = await session.fetch(url.toString(), {
      method,
      headers: options.headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : options.body,
      signal: controller.signal,
      redirect: 'follow',
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    const reader = response.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      size += value.byteLength;
      chunks.push(Buffer.from(value));
      if (size >= maxBytes) {
        truncated = true;
        await reader.cancel().catch(noop);
        break;
      }
    }
    const data = Buffer.concat(chunks).subarray(0, maxBytes);
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() !== 'set-cookie') headers[key] = value;
    });
    const text = TEXT_TYPES.test(headers['content-type'] ?? 'text/plain');
    return {
      url: response.url || url.toString(),
      status: response.status,
      statusText: response.statusText,
      headers,
      body: text ? data.toString('utf8') : data.toString('base64'),
      bytes: size,
      truncated,
      base64: !text,
    };
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`The request to ${url.host} timed out.`, { cause: error });
    throw new Error(`The request to ${url.host} failed: ${(error as Error)?.message ?? String(error)}`, {
      cause: error,
    });
  } finally {
    clearTimeout(timer);
  }
}
