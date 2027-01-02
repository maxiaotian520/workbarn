import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { ProjectMemoryView } from '@/common/platformTypes';
import { WORKBARN_CONTEXT_START, WORKBARN_CONTEXT_END, stripWorkbarnContext } from '@/common/platformTypes';
import { MAIL_SCOPE, MemoryStore } from './MemoryStore';
import { MemoryIntelligence } from './intelligence';
import { archiveSnapshot, leaseHolder, type WorkerLease } from './archive';
import { isTempPart } from '@/common/chat/agentHandOff';
import {
  idleQuery,
  readStrongSearchRules,
  STRONG_SEARCH_FILE,
  TEMP_CHAT_GROUP_NOTE,
  TEMP_CHAT_NOTE,
  TEMP_CHAT_OVER,
  TEMP_CHAT_REMINDER,
  type ContextEntry,
} from './context';
import { object, safePath, readJson } from './io';
import { readCodeRules } from './coding/rules';
import { CODING_SKILL, ensureCanonicalSkill, librarySkillDir, splitOldSkill } from './coding/skill';
import { backendCaller, codexImportDirectory, runCodexImport, takeHandoff } from '../workspace/codexImport';
import {
  BROWSER_SERVER_NAME,
  callerKeyOf,
  withBrowserServer,
  type BrowserAttachment,
} from '../workspace/browser/sessionServer';

/** How long a send waits for the query embedding before its memory block is built from keyword search alone. */
export const MEMORY_BUDGET_MS = 300;
/** See KnowledgeService.scheduleCapture. */
export const CAPTURE_DELAY_MS = 1500;

/** The `--caller` key of a conversation's memory server (see `KnowledgeService.memoryServer`). */
export function memoryCallerOf(servers: unknown): string | undefined {
  const row = (Array.isArray(servers) ? servers : [])
    .map(object)
    .find((item) => item.name === 'workbarn_project_memory');
  const args = object(row?.transport).args;
  if (!Array.isArray(args)) return undefined;
  const index = args.indexOf('--caller');
  const key = index >= 0 ? args[index + 1] : undefined;
  return typeof key === 'string' && key ? key : undefined;
}

/** A message with Workbarn's hidden block appended (the agent sees it; the chat shows only the visible text). */
const withBlock = (
  body: Record<string, unknown>,
  block: string,
  key: 'content' | 'message' = 'content'
): Record<string, unknown> => ({
  ...body,
  [key]: `${String(body[key])}\n\n${WORKBARN_CONTEXT_START}\n${block}\n${WORKBARN_CONTEXT_END}`,
});

/** A message to a team: to its Leader, to one member, or one that interrupts a member (that one sends `message`). */
const TEAM_SEND = /^\/api\/teams\/([a-zA-Z0-9_-]+)\/(?:messages|agents\/([^/]+)\/(messages|interrupt))$/;
const STRONG_SEARCH_INTRO = 'Workbarn strong search rules for this conversation (the user switched 「强力搜索」 on):\n';
/** The full rules (about 2k tokens) ride with the first message and every tenth after it; the rest carry a reminder. */
const STRONG_SEARCH_FULL_EVERY = 10;
/** The same for the note of a temporary chat. */
const TEMP_CHAT_FULL_EVERY = 10;

export class KnowledgeService {
  readonly store: MemoryStore;
  readonly intelligence: MemoryIntelligence;
  platformCheckpoint?: () => unknown;
  /** The in-app browser's tools for new conversations; set by the desktop, none while the browser cannot serve them. */
  browserAttachment?: () => BrowserAttachment | undefined;
  /** Told which conversation a new conversation's browser key (see `withBrowser`) turned out to be. */
  browserCallerLinked?: (key: string, conversationId: string) => void;
  /** Told which conversation a new conversation's memory server key (`--caller new:<uuid>`) turned out to be. */
  memoryCallerLinked?: (key: string, conversationId: string) => void;
  readonly database: string;
  memoryBudgetMs = MEMORY_BUDGET_MS;
  /** Strong search rules already given per conversation, and how many messages carried them since. */
  private readonly strongSearchSent = new Map<string, { rules: string; count: number }>();
  /** Messages sent per conversation since 「临时聊天」 was switched on. */
  private readonly tempChatSent = new Map<string, number>();
  constructor(
    readonly root: string,
    readonly desktopData: string,
    dataRoot?: string
  ) {
    this.store = new MemoryStore(root, dataRoot);
    this.intelligence = new MemoryIntelligence(this.store);
    this.database = path.join(desktopData, 'workbarn/workbarn-backend.db');
  }
  async capture(): Promise<number> {
    return archiveSnapshot(this.store, this.database);
  }
  /** Quiet time after the last write request before the archive runs (switching chats sends several in a row). */
  captureDelayMs = CAPTURE_DELAY_MS;
  private captureTimer: ReturnType<typeof setTimeout> | null = null;
  private capturing = false;
  private captureAgain = false;
  /**
   * Archives soon, off the request that asked for it: requests within `captureDelayMs` of each other share one
   * pass, and a request during a pass makes exactly one more pass afterwards. Archiving runs in the app's main
   * process; doing it on every switch's requests, one after another, froze the whole window.
   */
  scheduleCapture(): void {
    if (this.capturing) {
      this.captureAgain = true;
      return;
    }
    if (this.captureTimer) clearTimeout(this.captureTimer);
    this.captureTimer = setTimeout(() => {
      this.captureTimer = null;
      void this.runScheduledCapture();
    }, this.captureDelayMs);
  }
  /**
   * Whether a background archive worker (of any release) is alive. It archives every few seconds in its own process,
   * so the window's process need not: a pass here reads and rewrites whole conversation records synchronously (one
   * record reached 185 MB), which froze the window for seconds to minutes.
   */
  archiveWorkerActive(): boolean {
    const lease = readJson<WorkerLease>(safePath(this.store.base, 'archive-worker.json'), {});
    return leaseHolder(lease, this.workerFile()) !== 'none';
  }
  private async runScheduledCapture(): Promise<void> {
    if (this.archiveWorkerActive()) return;
    this.capturing = true;
    try {
      await this.capture();
    } catch (error) {
      this.store.audit({ action: 'archive-error', error: (error as Error).message });
    } finally {
      this.capturing = false;
      if (this.captureAgain) {
        this.captureAgain = false;
        this.scheduleCapture();
      }
    }
  }
  private workerFile(): string {
    const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const candidate = resources ? path.join(resources, 'workbarn/knowledge-worker.cjs') : '';
    return candidate && fs.existsSync(candidate) ? candidate : path.join(this.root, 'runtime/knowledge-worker.cjs');
  }
  /**
   * Gets the send path ready in the background shortly after start-up, so the first message does not pay for it:
   * starts the local embedding model and fills the search's vector cache (in small, yielding batches).
   */
  warmSendPath(delayMs = 5000): void {
    const timer = setTimeout(() => {
      void (async () => {
        const started = Date.now();
        await this.intelligence.prepareQuery('platform', 'warm up').catch((): undefined => undefined);
        const vectors = await this.store.index.preload([...this.store.projects().map((p) => p.id), MAIL_SCOPE]);
        this.store.audit({ action: 'send-path-warm', vectors, ms: Date.now() - started });
      })().catch((error: unknown) =>
        this.store.audit({ action: 'send-path-warm-error', error: (error as Error)?.message || String(error) })
      );
    }, delayMs);
    timer.unref?.();
  }
  /** Applies a pending Codex project import (if any) once the conversation backend is up. */
  startPendingImports(delayMs = 15000): void {
    if (!fs.existsSync(path.join(codexImportDirectory(this.store), 'plan.json'))) return;
    const attempt = (left: number): void => {
      const timer = setTimeout(() => {
        const ready = Boolean((globalThis as typeof globalThis & { __backendPort?: number }).__backendPort);
        if (!ready) {
          if (left > 0) attempt(left - 1);
          return;
        }
        runCodexImport(this.store, this.database, backendCaller()).catch((error: unknown) =>
          this.store.audit({ action: 'codex-import-error', error: (error as Error)?.message || String(error) })
        );
      }, delayMs);
      timer.unref?.();
    };
    attempt(20);
  }
  startArchiveWorker(): void {
    const worker = this.workerFile();
    const node = path.join(this.root, 'runtime/node.exe');
    if (!fs.existsSync(worker) || !fs.existsSync(node)) return;
    // A worker of this release is left alone. One of another release (it survived the install, being detached) is
    // replaced: the new worker takes the lease over and the old one leaves (see worker.ts `archive`).
    const lease = readJson<WorkerLease>(safePath(this.store.base, 'archive-worker.json'), {});
    if (leaseHolder(lease, worker) === 'same') return;
    const child = spawn(
      node,
      [worker, '--archive', '--root', this.root, '--data', this.store.dataRoot, '--database', this.database],
      { detached: true, windowsHide: true, stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } }
    );
    child.on('error', (error) => this.store.audit({ action: 'archive-worker-error', error: error.message }));
    child.unref();
  }
  private async backend(relative: string): Promise<Record<string, unknown>> {
    const port = (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort;
    if (!port) throw new Error('The conversation backend is not ready.');
    const response = await fetch(`http://127.0.0.1:${port}${relative}`, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error('Cannot resolve the authoritative conversation workspace.');
    const value = object(await response.json());
    return object(value.data || value);
  }
  private async backendPost(relative: string, payload: unknown): Promise<void> {
    const port = (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort;
    if (!port) throw new Error('The conversation backend is not ready.');
    const response = await fetch(`http://127.0.0.1:${port}${relative}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`The conversation backend refused ${relative} (${response.status}).`);
  }
  /**
   * Make sure the `coding` skill is in the skills library (imported once from Workbarn's own copy; the background
   * reviewer keeps both copies up to date afterwards). Returns the skill names to enable, or none when importing fails.
   */
  private async codingSkills(): Promise<string[]> {
    const library = librarySkillDir(this.database);
    try {
      if (fs.existsSync(path.join(library, 'SKILL.md'))) {
        splitOldSkill(library);
        return [CODING_SKILL];
      }
      await this.backendPost('/api/skills/import', { skill_path: ensureCanonicalSkill(this.store.base) });
      return [CODING_SKILL];
    } catch (error) {
      this.store.audit({ action: 'coding-skill-import-error', error: (error as Error)?.message || String(error) });
      return [];
    }
  }
  /**
   * Workbarn's memory MCP server for one conversation (memory tools, plan checklist), run from the current
   * release's worker. The same server is attached to new conversations and refreshed on old ones at start-up.
   * `caller` says whose server it is (the Auto dispatcher tools need it): the conversation id, or `new:<uuid>` for a
   * conversation being created, linked to its id once the creation is answered (see `linkBrowserCaller`).
   */
  memoryServer(
    scope: string,
    engine: 'claude' | 'codex',
    model?: string,
    effort?: string,
    caller?: string
  ): { id: string; name: string; transport: Record<string, unknown> } {
    return {
      id: 'workbarn-project-memory',
      name: 'workbarn_project_memory',
      transport: {
        type: 'stdio',
        command: path.join(this.root, 'runtime/node.exe'),
        args: [
          this.workerFile(),
          '--mcp',
          '--root',
          this.root,
          '--data',
          this.store.dataRoot,
          '--scope',
          scope,
          '--engine',
          engine,
          ...(model ? ['--model', model] : []),
          ...(effort ? ['--effort', effort] : []),
          ...(caller ? ['--caller', caller] : []),
          '--state',
          process.env.WORKBARN_TEST_STATE_ROOT || path.join(this.root, 'data/platform'),
        ],
        env: {},
      },
    };
  }
  /**
   * The memory server a team member gets when its session starts. WorkbarnCore rebuilds a member's connections from
   * its assistant on every start, so what other conversations store is added here instead. Without a caller: members
   * of one project share one server, and the Auto dispatcher tools stay out of teams.
   */
  memberMemoryServer(
    extra: Record<string, unknown>,
    engine: 'claude' | 'codex'
  ): { name: string; command: string; args: string[]; env: Record<string, string> } | undefined {
    const scope = this.conversationScope(extra);
    if (!scope) return undefined;
    const { name, transport } = this.memoryServer(scope, engine);
    return { name, command: String(transport.command), args: (transport.args as unknown[]).map(String), env: {} };
  }
  /** The memory scope of an existing conversation: mail chats share mail memory, others their folder's project. */
  conversationScope(extra: Record<string, unknown>): string | undefined {
    const auto = this.autoScope(extra);
    if (auto) return auto;
    if (typeof extra.workbarn_inbox === 'string' && extra.workbarn_inbox) return MAIL_SCOPE;
    return typeof extra.workspace === 'string' && extra.workspace ? this.store.find(extra.workspace)?.id : undefined;
  }
  /**
   * Auto workers work in a git worktree or an output folder, not in a project folder of their own: they share the
   * memory of the dispatcher's scope (`extra.workbarn_auto_scope`) instead of registering that folder as a project.
   */
  autoScope(extra: Record<string, unknown>): string | undefined {
    const scope = extra.workbarn_auto_scope;
    if (typeof scope !== 'string' || !scope) return undefined;
    try {
      return this.store.project(scope).id;
    } catch {
      return undefined;
    }
  }
  /** Called only by the trusted desktop transport, before its ordinary Core request. */
  async prepare(method: string, endpoint: string, input: unknown): Promise<unknown> {
    const prepared = await this.prepareMemory(method, endpoint, input);
    return method === 'POST' && endpoint === '/api/conversations' ? this.withBrowser(prepared) : prepared;
  }
  /**
   * A new Claude Code / Codex / Gemini (Antigravity) conversation gets the in-app browser's tools, whatever page it is started from and
   * with or without a project folder; without them its agent opens outside browser windows. Not when the user
   * switched the browser connection off in the MCP settings.
   */
  private async withBrowser(input: unknown): Promise<unknown> {
    const attachment = this.browserAttachment?.();
    if (!attachment?.attach) return input;
    const body = object(input);
    const extra = object(body.extra);
    if (extra.is_health_check === true) return input;
    if (!['claude', 'codex', 'antigravity'].includes(String(extra.workbarn_engine))) return input;
    try {
      const port = (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort;
      const response = await fetch(`http://127.0.0.1:${port}/api/mcp/servers`, { signal: AbortSignal.timeout(5000) });
      const listed = object(await response.json()).data;
      const row = (Array.isArray(listed) ? listed : []).map(object).find((item) => item.name === BROWSER_SERVER_NAME);
      if (row && row.enabled === false) return input;
    } catch {
      // The list could not be read: the browser is on unless the user is known to have switched it off.
    }
    // The conversation has no id yet: its launcher gets a key, linked to the id when the creation is answered.
    const servers = withBrowserServer(extra.selected_session_mcp_servers, attachment, true, {
      caller: `new:${randomUUID()}`,
    });
    return servers ? { ...body, extra: { ...extra, selected_session_mcp_servers: servers } } : input;
  }
  private async prepareMemory(method: string, endpoint: string, input: unknown): Promise<unknown> {
    if (method !== 'POST') return input;
    const body = object(input);
    if (endpoint === '/api/conversations') {
      const extra = object(body.extra);
      // Mail conversations (Messages page) have no folder of their own: they read and write the shared mail memory.
      const mailChat = typeof extra.workbarn_inbox === 'string' && extra.workbarn_inbox.length > 0;
      const autoScope = this.autoScope(extra);
      if (
        !autoScope &&
        !mailChat &&
        (typeof extra.workspace !== 'string' || !extra.workspace || !fs.existsSync(extra.workspace))
      )
        return input;
      // `workbarn_code` (older start pages) turns the folder's Code rules on; the project menu switches them now.
      const project = autoScope
        ? this.store.project(autoScope)
        : mailChat
          ? this.store.project(MAIL_SCOPE)
          : await this.store.register(
              String(extra.workspace),
              extra.workbarn_code === true ? { code: true } : undefined
            );
      const servers = Array.isArray(extra.selected_session_mcp_servers) ? extra.selected_session_mcp_servers : [];
      // Improvement-workbench chats work on the platform with full permissions; they are never forced read-only below
      // (that applies to the older `workbarn_mode: 'self-improve'` chats only) but get platform memory the same way.
      const improvementChat = typeof extra.workbarn_improvement === 'string' && extra.workbarn_improvement.length > 0;
      // Claude Code and agy have no built-in plan tool here, so their chats always get plan_update (and memory).
      const needsMemoryMcp =
        Boolean(autoScope) ||
        mailChat ||
        improvementChat ||
        project.code === true ||
        extra.workbarn_mode === 'self-improve' ||
        extra.workbarn_engine === 'claude' ||
        extra.workbarn_engine === 'antigravity' ||
        servers.length > 0 ||
        (Array.isArray(extra.selected_mcp_server_ids) && extra.selected_mcp_server_ids.length > 0);
      if (!needsMemoryMcp) return input;
      const requested = object(object(body.assistant).conversation_overrides);
      const server = this.memoryServer(
        project.id,
        extra.workbarn_engine === 'claude' ? 'claude' : 'codex',
        requested.model ? String(requested.model) : undefined,
        requested.thought_level ? String(requested.thought_level) : undefined,
        `new:${randomUUID()}`
      );
      const codeSkills = project.code ? await this.codingSkills() : [];
      const presetSkills = Array.isArray(extra.preset_enabled_skills) ? extra.preset_enabled_skills.map(String) : [];
      const prepared: Record<string, unknown> = {
        ...body,
        extra: {
          ...extra,
          selected_session_mcp_servers: [...servers.filter((item) => object(item).id !== server.id), server],
          ...(codeSkills.length ? { preset_enabled_skills: [...new Set([...presetSkills, ...codeSkills])] } : {}),
        },
      };
      if (project.id === 'platform' && extra.workbarn_mode === 'self-improve' && !improvementChat) {
        const assistant = object(body.assistant);
        const overrides = object(assistant.conversation_overrides);
        const agents = await this.backend('/api/assistants/' + encodeURIComponent(String(assistant.id)));
        const backend = String(agents.agent_backend || agents.backend || object(agents.agent).backend || '');
        prepared.assistant = {
          ...assistant,
          conversation_overrides: {
            ...overrides,
            permission: /codex/i.test(String(extra.workbarn_engine || backend || agents.name)) ? ':read-only' : 'plan',
          },
        };
      }
      return prepared;
    }
    const team = endpoint.match(TEAM_SEND);
    if (team)
      return this.prepareTeamSend(team[1], team[2], team[3] === 'interrupt' ? 'message' : 'content', body, input);
    const match = endpoint.match(/^\/api\/conversations\/([a-zA-Z0-9_-]+)\/messages$/);
    if (!match || typeof body.content !== 'string') return input;
    const conversation = await this.backend('/api/conversations/' + encodeURIComponent(match[1]));
    const conversationExtra = object(conversation.extra);
    const mailChat = typeof conversationExtra.workbarn_inbox === 'string' && conversationExtra.workbarn_inbox;
    const workspace = conversationExtra.workspace;
    const autoScope = this.autoScope(conversationExtra);
    // 「强力搜索」 is switched on the conversation the user sees (its root).
    const search =
      !body.content.trimStart().startsWith('/') && (await this.strongSearchOn(conversationExtra))
        ? this.strongSearchBlock(match[1])
        : '';
    // 「临时聊天」: this part began clean and stays so; nothing of Workbarn's memory or rules is attached.
    if (!body.content.trimStart().startsWith('/') && isTempPart(conversation))
      return withBlock(body, [search, this.tempChatBlock(match[1])].filter(Boolean).join('\n\n'));
    if (!autoScope && !mailChat && (typeof workspace !== 'string' || !workspace))
      return search ? withBlock(body, search) : input;
    const project = autoScope
      ? this.store.project(autoScope)
      : mailChat
        ? this.store.project(MAIL_SCOPE)
        : await this.store.register(String(workspace));
    // No archive snapshot here: the archive worker snapshots every 3 s and `observe` after each request, and the
    // message being sent is not in the database yet, so a snapshot would only add lock waits to the send.
    if (body.content.trimStart().startsWith('/')) return input;
    // A conversation moved in from another app: its first new message carries the earlier conversation.
    const handoff = takeHandoff(this.store, match[1]);
    // Memory is searched for what the user wrote, not for a hidden block the message already carries.
    // Claude Code and Codex read the general rules from their own CLI homes; any other agent gets them in the block.
    const engine = String(conversationExtra.backend || conversationExtra.workbarn_engine || conversation.type || '');
    const generalRules = Boolean(engine) && !/claude|codex/i.test(engine);
    const context = await this.memoryBlock(project.id, stripWorkbarnContext(body.content), match[1], generalRules);
    // Code projects: the standing rules ride with every message, so they survive context compaction.
    const rules = project.code
      ? 'Workbarn Code mode rules for this conversation (standing user rules):\n' + readCodeRules(this.store.base)
      : '';
    const block = [handoff, rules, search, context].filter(Boolean).join('\n\n');
    if (!block) return input;
    return withBlock(body, block);
  }
  /**
   * A message to a team member carries what an ordinary conversation's does: the project's memory with the Workbarn
   * map (without it a member does not know what "the Messages module" is) and the Code rules. The group chat's
   * 「强力搜索」 is stored on its Leader's conversation; its rules ride with a message to any member. So is
   * 「临时聊天」: while it is on, memory and Code rules are left out.
   */
  private async prepareTeamSend(
    teamId: string,
    slot: string | undefined,
    key: 'content' | 'message',
    body: Record<string, unknown>,
    input: unknown
  ): Promise<unknown> {
    const text = body[key];
    if (typeof text !== 'string' || text.trimStart().startsWith('/')) return input;
    const blocks: string[] = [];
    try {
      const team = await this.backend('/api/teams/' + encodeURIComponent(teamId));
      const members = (Array.isArray(team.assistants) ? team.assistants : []).map(object);
      const leader = members.find((row) => row.role === 'leader' || row.role === 'lead') ?? members[0];
      const member = slot ? members.find((row) => row.slot_id === decodeURIComponent(slot)) : leader;
      const extraOf = async (row: Record<string, unknown> | undefined): Promise<Record<string, unknown>> =>
        typeof row?.conversation_id === 'string'
          ? object((await this.backend('/api/conversations/' + encodeURIComponent(row.conversation_id))).extra)
          : {};
      const leaderExtra = await extraOf(leader);
      if (await this.strongSearchOn(leaderExtra))
        blocks.push(STRONG_SEARCH_INTRO + readStrongSearchRules(this.store.base));
      const extra = member === leader ? leaderExtra : await extraOf(member);
      const memberId = typeof member?.conversation_id === 'string' ? member.conversation_id : '';
      if (memberId && isTempPart({ extra: leaderExtra })) {
        blocks.push(this.tempChatBlock(memberId, TEMP_CHAT_GROUP_NOTE));
        return withBlock(body, blocks.join('\n\n'), key);
      }
      if (this.tempChatSent.delete(memberId)) blocks.push(TEMP_CHAT_OVER);
      if (typeof member?.conversation_id === 'string' && typeof extra.workspace === 'string' && extra.workspace) {
        const project = await this.store.register(extra.workspace);
        if (project.code)
          blocks.unshift(
            'Workbarn Code mode rules for this conversation (standing user rules):\n' + readCodeRules(this.store.base)
          );
        const engine = String(extra.backend || '');
        const generalRules = Boolean(engine) && !/claude|codex/i.test(engine);
        blocks.push(
          await this.memoryBlock(project.id, stripWorkbarnContext(text), member.conversation_id, generalRules)
        );
      }
    } catch (error) {
      // Something cannot be read: the message goes out with what there is rather than failing the send.
      this.store.audit({
        action: 'team-context-error',
        team: teamId,
        error: (error as Error)?.message || String(error),
      });
    }
    const block = blocks.filter(Boolean).join('\n\n');
    return block ? withBlock(body, block, key) : input;
  }
  /** The note of a temporary chat for one message: in full now and then, else one line. */
  private tempChatBlock(conversation: string, more = ''): string {
    const count = this.tempChatSent.get(conversation) ?? 0;
    this.tempChatSent.set(conversation, count + 1);
    return count % TEMP_CHAT_FULL_EVERY === 0 ? [TEMP_CHAT_NOTE, more].filter(Boolean).join('\n') : TEMP_CHAT_REMINDER;
  }
  /** The strong search rules for one message: in full now and then, else one line that says where they are. */
  private strongSearchBlock(conversation: string): string {
    const rules = readStrongSearchRules(this.store.base);
    const sent = this.strongSearchSent.get(conversation);
    // Rules edited meanwhile are given in full again.
    const count = sent?.rules === rules ? sent.count : 0;
    this.strongSearchSent.set(conversation, { rules, count: count + 1 });
    if (count % STRONG_SEARCH_FULL_EVERY === 0) return STRONG_SEARCH_INTRO + rules;
    return `「强力搜索」 is still on: the strong search rules given earlier in this conversation apply to every question that needs information from outside. If they are no longer in your context, read ${path.join(this.store.base, STRONG_SEARCH_FILE)} before searching.`;
  }
  /**
   * Whether 「强力搜索」 is on for the conversation a message is sent in. The switch is stored on the root: a part
   * continued by another agent, or a background Auto worker, follows the conversation it belongs to.
   */
  private async strongSearchOn(extra: Record<string, unknown>): Promise<boolean> {
    if (extra.workbarn_strong_search === true) return true;
    const root = [extra.workbarn_thread, extra.workbarn_auto_worker].find(
      (id): id is string => typeof id === 'string' && id.length > 0
    );
    if (!root) return false;
    try {
      const conversation = await this.backend('/api/conversations/' + encodeURIComponent(root));
      return object(conversation.extra).workbarn_strong_search === true;
    } catch {
      // The root cannot be read: the message goes out without the rules rather than failing the send.
      return false;
    }
  }
  /**
   * The memory block for one message. Only the query embedding is asynchronous, so it races `memoryBudgetMs`: in
   * time, the block uses keyword and meaning search; late, it is built at once from keyword search alone (the
   * embedding still finishes in the background and is cached for the same text). Either way the block belongs to this
   * message and is recorded as sent, so the full-every-N counter and the "already given" marks stay exact.
   */
  private async memoryBlock(scope: string, query: string, conversation: string, generalRules = false): Promise<string> {
    // Nothing is searched for a follow-up prompt or a one-word reply (see idleQuery), so nothing is embedded either.
    const embedding: Promise<'hybrid' | 'full-text'> = idleQuery(query)
      ? Promise.resolve('full-text')
      : this.intelligence.prepareQuery(scope, query);
    // Memories still lacking a vector are embedded by the archive worker every few seconds, for every category. Not
    // here: finding them runs synchronous queries over all categories, and on the send that froze the window.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), this.memoryBudgetMs);
    });
    let outcome: Awaited<typeof embedding> | 'late';
    try {
      outcome = await Promise.race([embedding, late]);
    } finally {
      clearTimeout(timer);
    }
    if (outcome === 'late')
      this.store.audit({ action: 'memory-budget-exceeded', scope, conversation, budgetMs: this.memoryBudgetMs });
    const block = this.compose(scope, query, conversation, outcome === 'late' ? 'full-text' : outcome, generalRules);
    this.store.recordInjection(conversation, block.used);
    return block.text;
  }
  private compose(
    scope: string,
    query: string,
    conversation: string,
    mode: string,
    generalRules = false
  ): { text: string; used: ContextEntry[] } {
    const block = this.store.composeContext(
      scope,
      query,
      conversation,
      scope === 'platform' && this.platformCheckpoint
        ? 'Current platform task checkpoints (use these over stale task memories):\n' +
            JSON.stringify(this.platformCheckpoint())
        : '',
      { generalRules }
    );
    // One shared search serves both the block and the settings page's retrieval trace.
    this.intelligence.trace(scope, query, mode, block.results, true);
    return { text: block.text, used: block.used };
  }
  observe(method: string, endpoint: string, body: unknown, response: unknown): void {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return;
    if (method === 'POST' && endpoint === '/api/conversations') this.linkBrowserCaller(body, response);
    this.store.audit(
      endpoint.startsWith('/api/conversations')
        ? { action: 'backend-request', method, endpoint }
        : { action: 'backend-request', method, endpoint, body, response }
    );
    this.scheduleCapture();
  }
  /**
   * A conversation was created: the browser key its launcher carries, and the caller key of its memory server, now
   * mean that conversation.
   */
  linkBrowserCaller(body: unknown, response: unknown): void {
    const servers = object(object(body).extra).selected_session_mcp_servers;
    const key = callerKeyOf(servers);
    const memoryKey = memoryCallerOf(servers);
    const answer = object(response);
    const id = object(answer.data ?? answer).id;
    if (typeof id !== 'string' || !id) return;
    if (key) this.browserCallerLinked?.(key, id);
    if (memoryKey?.startsWith('new:')) this.memoryCallerLinked?.(memoryKey, id);
  }
  async view(workspace: string): Promise<ProjectMemoryView> {
    const project = await this.store.register(workspace);
    await this.capture();
    return this.store.view(project.id);
  }
}
