/**
 * Workbarn's in-app browser: the one place where its parts are put together.
 *
 *   agents ── MCP (`workbarn-browser`) ──▶ tools ─┐
 *   browser chrome (panel / window) ── IPC ─────┼──▶ core ──▶ page engine ──▶ page
 *   vault (saved sign-ins) ─────────────────────┘      │
 *                                                       └── events ──▶ chrome, tools, activity log
 *
 * See `types.ts` for the contracts and the design.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { WebContents } from 'electron';
import i18n from '@process/services/i18n';
import { createBrowserCore } from './core/BrowserCore';
import { CERT_TRUST_FILE, CertTrustStore } from './core/certTrust';
import { createBrowserHost, hostIpc } from './host/BrowserHost';
import { fillTemplate, setSay, type Say } from './tools/phrases';
import { coreTools } from './tools/registry';
import { startBrowserMcpServer } from './tools/server';
import { createVault } from './vault/Vault';
import { ANON_GROUP_PREFIX, NEW_GROUP_PREFIX } from './types';
import type {
  BrowserCoreApi,
  BrowserEngineMode,
  BrowserEvent,
  BrowserHostApi,
  BrowserMcpEndpoint,
  GroupId,
  IpcHandlers,
  ToolContext,
  ToolDef,
  ToolResult,
  VaultApi,
  VaultSealer,
  WorkerId,
} from './types';

export * from './types';

/** Where the `workbarn-browser` launcher finds the browser's MCP endpoint (inherited env, then the discovery file). */
export const BROWSER_MCP_URL_ENV = 'WORKBARN_BROWSER_MCP_URL';
export const BROWSER_MCP_TOKEN_ENV = 'WORKBARN_BROWSER_MCP_TOKEN';
/** Full path of the discovery file, given to the launcher in its own env (the MCP registration carries it). */
export const BROWSER_DISCOVERY_ENV = 'WORKBARN_BROWSER_DISCOVERY';
export const BROWSER_EVENT_CHANNEL = 'workbarn:browser-event';
/** Relative to the platform root. Holds `{ url, token }` for launchers whose CLI does not pass the env on. */
export const BROWSER_DISCOVERY_FILE = path.join('data', 'platform', 'browser-endpoint.json');

/** An isolated test instance (build validation) keeps its state away from the real one. */
const testStateRoot = (): string | undefined =>
  process.env.WORKBARN_E2E_TEST === '1' && process.env.WORKBARN_TEST_STATE_ROOT
    ? process.env.WORKBARN_TEST_STATE_ROOT
    : undefined;

/** Where this instance writes `{ url, token, pid }` of its endpoint. */
export function browserDiscoveryFile(platformRoot: string): string {
  const isolated = testStateRoot();
  return isolated ? path.join(isolated, 'browser-endpoint.json') : path.join(platformRoot, BROWSER_DISCOVERY_FILE);
}

/** Where this instance keeps the browser's own data (vault, downloads). */
export function browserDataDir(platformRoot: string): string {
  const isolated = testStateRoot();
  return isolated ? path.join(isolated, 'browser') : path.join(platformRoot, 'data', 'browser');
}

/**
 * `data/platform/browser.json` `{"engine": "legacy"}` switches back to the old webview + chrome-devtools-mcp path.
 * An isolated test instance reads the file of its own state folder, never the real one.
 */
export function browserEngineMode(platformRoot: string): BrowserEngineMode {
  try {
    const isolated = testStateRoot();
    const file = isolated
      ? path.join(isolated, 'browser.json')
      : path.join(platformRoot, 'data', 'platform', 'browser.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      engine?: unknown;
    };
    return raw.engine === 'legacy' ? 'legacy' : 'native';
  } catch {
    return 'native';
  }
}

/** Where the interface keeps the words of the activity lines (`tools/phrases.ts` has the keys and the English). */
const STEP_KEY_PREFIX = 'preview.nativeBrowser.step.';

/**
 * The activity lines in the interface language. Nothing is answered while i18n is not ready or for a phrase the
 * interface has no words for; the English line is used then.
 */
const interfaceSay: Say = (key, params) => {
  const full = `${STEP_KEY_PREFIX}${key}`;
  if (!i18n.isInitialized || !i18n.exists(full)) return '';
  // Only the words come from i18n; the values are put in here, so page text is never read as a template.
  const template: unknown = i18n.t(full, { skipInterpolation: true });
  return typeof template === 'string' && template !== full ? fillTemplate(template, params) : '';
};

type Parts = {
  core: BrowserCoreApi;
  host: BrowserHostApi;
  vault: VaultApi;
  tools: Map<string, ToolDef>;
  ipc: IpcHandlers;
};

export class BrowserService {
  private parts?: Parts;
  private endpoint?: BrowserMcpEndpoint;
  /**
   * Ids that mean the same conversation as another id: the later parts of a conversation (each agent switch or
   * in-place rerun starts a part with an id of its own, and that is the id its agent's launcher reports), and
   * anonymous launchers (a CLI that does not pass the conversation id on) once it is known whose they are.
   */
  private readonly aliases = new Map<GroupId, GroupId>();
  /**
   * Members of a group chat: their id, and the launcher ids known to be theirs → the member. They share the tab group
   * of the group chat's conversation, and each still has a tab of its own (`core/memberTabs.ts`).
   */
  private readonly members = new Map<GroupId, WorkerId>();
  /** Conversations with a group chat; the conversation's own agent counts as one of its members. */
  private readonly groupChats = new Set<GroupId>();
  /** Tool calls in flight per launcher id, to tell which anonymous launcher a conversation's running call is. */
  private readonly inFlight = new Map<GroupId, number>();

  constructor(
    readonly platformRoot: string,
    private readonly options: {
      /** Missing ⇒ the vault stores nothing (never plain text on disk). */
      sealer?: VaultSealer;
      /** Sends an event to every browser chrome (panel and standalone windows). */
      broadcast?: (event: BrowserEvent) => void;
    } = {}
  ) {}

  get dataDir(): string {
    return browserDataDir(this.platformRoot);
  }

  /** Core, host and vault need a ready Electron app, so they are built on first use, not at start-up. */
  private ensure(): Parts {
    if (this.parts) return this.parts;
    setSay(interfaceSay);
    const core = createBrowserCore({
      dataDir: this.dataDir,
      certificates: new CertTrustStore(path.join(this.dataDir, CERT_TRUST_FILE)),
    });
    const host = createBrowserHost({ core });
    const vault = createVault({ core, sealer: this.options.sealer, dataDir: this.dataDir });
    core.addPageHook(vault.hook);
    const tools = new Map<string, ToolDef>();
    for (const tool of [...coreTools({ core, dataDir: this.dataDir }), ...vault.tools()]) tools.set(tool.name, tool);
    const ipc: IpcHandlers = {
      ...hostIpc({ core, host }),
      ...vault.ipc(),
      'cert.list': () => ({ entries: core.certificates() }),
      'cert.forget': (payload) => ({
        removed: core.forgetCertificate(String(payload.host ?? ''), String(payload.fingerprint ?? '')),
      }),
    };
    if (this.options.broadcast) core.on(this.options.broadcast);
    this.parts = { core, host, vault, tools, ipc };
    return this.parts;
  }

  /** Starts the MCP endpoint the `workbarn-browser` launcher connects to. Safe before the app is ready. */
  async startEndpoint(): Promise<BrowserMcpEndpoint> {
    if (this.endpoint) return this.endpoint;
    this.endpoint = await startBrowserMcpServer({
      tools: () => this.tools(),
      call: (name, args, context) => this.callTool(name, args, context),
    });
    return this.endpoint;
  }

  tools(): ToolDef[] {
    return [...this.ensure().tools.values()];
  }

  /** The tab group an id stands for. */
  resolveGroup(groupId: GroupId): GroupId {
    let current = groupId;
    for (let hops = 0; hops < 8; hops += 1) {
      const next = this.aliases.get(current);
      if (!next || next === current) break;
      current = next;
    }
    return current;
  }

  /** Which member of a group chat an id stands for; nothing in a conversation with one agent. */
  private workerOf(id: GroupId): WorkerId | undefined {
    let current = id;
    for (let hops = 0; hops < 8; hops += 1) {
      const member = this.members.get(current);
      if (member) return member;
      const next = this.aliases.get(current);
      if (!next || next === current) break;
      current = next;
    }
    return this.groupChats.has(current) ? current : undefined;
  }

  /** From now on `from` means the group of `to`; tabs already opened under `from` move over. */
  private alias(from: GroupId, to: GroupId): void {
    const target = this.resolveGroup(to);
    if (!from || !target || from === target || this.resolveGroup(from) === target) return;
    const worker = this.members.get(from) ?? this.workerOf(to);
    if (worker) this.members.set(from, worker);
    this.aliases.set(from, target);
    this.parts?.core.adoptGroup(from, target, worker);
  }

  /** `member` is an agent of the group chat of conversation `root`: it works in that conversation's tab group. */
  private join(member: GroupId, root: GroupId): void {
    const target = this.resolveGroup(root);
    if (!member || !target || member === target) return;
    this.groupChats.add(target);
    this.members.set(member, member);
    this.alias(member, target);
  }

  /**
   * The conversation created with the caller key `key` (its launcher reports that key, see `sessionServer.ts`) is
   * `conversationId`: from now on the key means that conversation's tab group.
   */
  linkCaller(key: GroupId, conversationId: GroupId): void {
    if (key.startsWith(NEW_GROUP_PREFIX) && conversationId) this.alias(key, conversationId);
  }

  /**
   * A browser tool call is running in `conversationId` (the interface saw it in that conversation's stream). If
   * exactly one anonymous launcher has a call in flight, it is that conversation's launcher.
   */
  private claim(conversationId: GroupId): boolean {
    const waiting = [...this.inFlight.keys()].filter(
      (id) => (id.startsWith(ANON_GROUP_PREFIX) || id.startsWith(NEW_GROUP_PREFIX)) && this.resolveGroup(id) === id
    );
    if (waiting.length !== 1) return false;
    this.alias(waiting[0], conversationId);
    return true;
  }

  /** Every tool result passes the vault's scrubber before it leaves for an agent. */
  async callTool(name: string, args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const { tools, vault } = this.ensure();
    const tool = tools.get(name);
    if (!tool) return { text: `Unknown tool: ${name}`, isError: true };
    const caller = context.groupId;
    this.inFlight.set(caller, (this.inFlight.get(caller) ?? 0) + 1);
    try {
      // Resolved per use: the caller may be recognised (`claim`) while this very call is running.
      const groupId = this.resolveGroup(caller);
      const worker = this.workerOf(caller);
      const refused = vault.guard?.({ tool: name, args, groupId, worker });
      if (refused) return { text: refused, isError: true };
      const result = await tool.handler(args, { ...context, groupId, worker });
      return { ...result, text: vault.scrub(result.text) };
    } catch (error) {
      return { text: vault.scrub(error instanceof Error ? error.message : String(error)), isError: true };
    } finally {
      const left = (this.inFlight.get(caller) ?? 1) - 1;
      if (left > 0) this.inFlight.set(caller, left);
      else this.inFlight.delete(caller);
    }
  }

  /** One request of a browser chrome. `config` is answered here (the service only runs in native mode). */
  async ipc(op: string, payload: Record<string, unknown>, sender: WebContents): Promise<unknown> {
    if (op === 'config') return { engine: 'native' };
    if (op === 'group.alias') {
      const root = typeof payload.root === 'string' ? payload.root : '';
      const parts = Array.isArray(payload.parts)
        ? payload.parts.filter((id): id is string => typeof id === 'string')
        : [];
      if (root)
        for (const part of parts)
          if (payload.members === true) this.join(part, root);
          else this.alias(part, root);
      return { group: this.resolveGroup(root) };
    }
    if (op === 'group.claim') {
      const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId : '';
      return { claimed: conversationId ? this.claim(conversationId) : false };
    }
    if (op === 'group.resolve') return { group: this.resolveGroup(String(payload.groupId ?? '')) };
    const handler = this.ensure().ipc[op];
    if (!handler) throw new Error(`Unknown browser request: ${op}`);
    return handler(payload, sender);
  }

  get core(): BrowserCoreApi {
    return this.ensure().core;
  }

  async stop(): Promise<void> {
    const endpoint = this.endpoint;
    this.endpoint = undefined;
    await endpoint?.close().catch((): undefined => undefined);
    const parts = this.parts;
    this.parts = undefined;
    if (parts) setSay();
    parts?.host.dispose();
    await parts?.core.dispose().catch((): undefined => undefined);
  }
}

let service: BrowserService | null = null;

export const browserService = (): BrowserService | null => service;

/**
 * Creates the browser service and publishes its MCP endpoint to WorkbarnCore and the CLIs (inherited env) and to the
 * discovery file. Must run before the backend is spawned, like the hub: env is inherited at spawn time.
 */
export async function startBrowserService(
  platformRoot: string,
  options: ConstructorParameters<typeof BrowserService>[1] = {}
): Promise<BrowserService> {
  if (service) return service;
  const created = new BrowserService(platformRoot, options);
  const endpoint = await created.startEndpoint();
  process.env[BROWSER_MCP_URL_ENV] = endpoint.url;
  process.env[BROWSER_MCP_TOKEN_ENV] = endpoint.token;
  try {
    const file = browserDiscoveryFile(platformRoot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ url: endpoint.url, token: endpoint.token, pid: process.pid }));
    process.env[BROWSER_DISCOVERY_ENV] = file;
  } catch (error) {
    console.warn('[Browser] discovery file not written:', (error as Error)?.message);
  }
  service = created;
  return created;
}

export async function stopBrowserService(platformRoot?: string): Promise<void> {
  const running = service;
  service = null;
  delete process.env[BROWSER_MCP_URL_ENV];
  delete process.env[BROWSER_MCP_TOKEN_ENV];
  delete process.env[BROWSER_DISCOVERY_ENV];
  if (platformRoot) fs.rmSync(browserDiscoveryFile(platformRoot), { force: true });
  await running?.stop();
}
