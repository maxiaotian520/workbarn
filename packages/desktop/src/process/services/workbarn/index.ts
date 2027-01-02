import fs from 'node:fs';
import { AppsService } from './workspace/AppsService';
import { KnowledgeService } from './memory/KnowledgeService';
import { MailMemory } from './memory/mailMemory';
import { createProject, validateMembers } from './memory/projects';
import { SelfImprovement } from './improvement/SelfImprovement';
import { CategoryStore } from './improvement/categories';
import { LibraryCatalogService } from './library/LibraryCatalog';
import { CheckpointService, releaseChoice } from './improvement/checkpoints';
import { backendRequest, bunPath, MaintenanceService } from './improvement/maintenance/MaintenanceService';
import { BATCH_TIMEOUT, ProjectCleanup } from './improvement/maintenance/cleanup/ProjectCleanup';
import { cleanupPlaces, cleanupReferences, type ScopeDeps } from './improvement/maintenance/cleanup/scope';
import { codexMainModel, CODEX_POLICY_TEXT } from './updates/routing/codexPolicy';
import { readPendingUpdate } from './updates/pendingUpdate';
import { SkillReviewService } from './improvement/maintenance/SkillReviewService';
import { RoutingAuditService } from './improvement/routingAudit/RoutingAuditService';
import { sessionRoots } from './improvement/routingAudit/sessions';
import { replayAuto } from './improvement/routingAudit/replay';
import { AUTO_BRAIN_SYSTEM_PROMPT, BRAIN_SYSTEM_PROMPT } from './updates/routing/brain';
import { AUTO_PROFILES_FILE, DEFAULT_AUTO_PROFILES, loadAutoProfiles } from './updates/routing/autoProfiles';
import { structuredCli } from './improvement/patches';
import os from 'node:os';
import { object } from './memory/io';
import { spawn } from 'node:child_process';
import path from 'node:path';
import {
  DEFAULT_CODEX_MODEL,
  type CliEngine,
  type ImprovementInfo,
  type PlatformAction,
  type RevertPreview,
  type PlatformState,
  type UpdateSettings,
} from '@/common/platformTypes';
import { StateStore } from './stateStore';
import { IntelligenceService } from './intelligence';
import { fleetController } from './fleet/controller';
import type { Sealer } from './fleet/keystore';
import type { RequestOpArgs } from '@/common/fleet/ipcTypes';

/** Start the fleet stack (TLS listener) with a safeStorage-sealed signing key.
 *  Failures (e.g. port in use) are logged, not fatal: the UI still works via
 *  the controller's in-memory fallback. */
async function startFleet(dataDir: string): Promise<void> {
  // Never open a real listener under the test runner: unit tests construct the
  // service repeatedly and must not bind a shared port.
  if (process.env.VITEST || process.env.NODE_ENV === 'test') {
    return;
  }
  let sealer: Sealer | undefined;
  try {
    const { safeStorage } = await import('electron');
    if (safeStorage.isEncryptionAvailable()) {
      sealer = {
        seal: (b: Buffer) => safeStorage.encryptString(b.toString('base64')),
        unseal: (enc: Buffer) => Buffer.from(safeStorage.decryptString(enc), 'base64'),
      };
    }
  } catch {
    // Non-Electron context: fall back to the controller's default sealer.
  }
  try {
    await fleetController.start({ dataDir, sealer });
  } catch (e) {
    console.error('[fleet] failed to start:', e instanceof Error ? e.message : e);
  }
}
import { checkUpstreams } from './updates/UpstreamService';
import { decideDiscovery, discoverProjects } from './updates/DiscoveryService';
import { IntegrationService } from './IntegrationService';
import { readOpenUiSettings, writeOpenUiSettings } from './memory/context';
import { nextWeeklyRun, validateSettings } from './updatePolicy';
import { installSchedule } from './updates/scheduler';
import { cliDefaults, CliUpdateService, cliPath } from './updates/CliUpdateService';
import { UsageService } from './updates/UsageService';
import { backendConnectionAdmin } from './updates/inbox/mailAccounts';
import { backendMailConnections, callMcpTool, connectionLogin, MailInboxService } from './updates/MailInboxService';
import { InboxInsights } from './updates/inbox/InboxInsights';
import { mailCompressor } from './updates/inbox/mailEngine';
import type {
  AutoDecision,
  AutoRouteRequest,
  AutoSignal,
  InboxAccountKind,
  InboxAction,
  InboxInsightsState,
  InboxMessage,
  InboxReminder,
} from '@/common/platformTypes';
import { ACCOUNT_ENV, CliAccountService } from './updates/CliAccountService';
import { TaskRouter } from './updates/routing/TaskRouter';
import { BrandLogins } from './updates/routing/brandLogins';
import { httpBackend } from './auto/workerSession';
import { TurnSettingsStore } from './updates/routing/turnSettings';
import { SessionRouter } from './updates/routing/targets';
import { LocalSpeechService } from '../speech/LocalSpeechService';
import { nativeSessions, readWorkspaceFile, workspaceView } from './workspace';
import { cliEnvironment, runCommand, inside } from './processTools';
import { upgradeConversations, type UpgradeReport } from './workspace/conversationUpgrade';
import { HANDOFF_CATEGORY, openImprovement, queueHandoff, takeHandoffs } from './improvement/handoffs';
import { sweepExplainImages } from './improvement/maintenance/explainImages';

const NEWLINE = '\n';
const INBOX_ACTIONS = new Set<InboxAction>(['read', 'unread', 'star', 'unstar', 'flag', 'unflag', 'archive', 'delete']);
function inboxAction(value: unknown): InboxAction {
  if (INBOX_ACTIONS.has(value as InboxAction)) return value as InboxAction;
  throw new Error('Unknown message action: ' + String(value));
}

/** Renderer payloads name a CLI as a string; only the two CLIs with account support pass. */
function cliEngine(value: unknown): CliEngine {
  if (value === 'claude' || value === 'codex') return value;
  throw new Error('Unknown CLI: ' + String(value));
}

/** File types a WhatsApp file may be opened as with a click (everything else is shown in its folder instead). */
const SAFE_TO_OPEN =
  /\.(pdf|docx?|xlsx?|pptx?|csv|txt|rtf|odt|ods|odp|jpe?g|png|gif|webp|heic|bmp|mp4|mov|m4v|webm|mp3|m4a|ogg|opus|wav|aac)$/i;

/** Application-owned modules share one state store and never replace the running release in-place. */
export class WorkbarnService {
  readonly apps: AppsService;
  readonly store: StateStore;
  readonly knowledge: KnowledgeService;
  readonly improvement: SelfImprovement;
  /** Improvement workbench: its directory categories, source checkpoints and weekly maintenance. */
  readonly categories: CategoryStore;
  readonly library: LibraryCatalogService;
  readonly checkpoints: CheckpointService;
  readonly maintenance: MaintenanceService;
  /** Daily model-allocation audit, rolled up in the weekly maintenance (temporary, about six months). */
  readonly routingAudit: RoutingAuditService;
  /** Monthly review of all skills, on a day with quota to spare. */
  readonly skillReview: SkillReviewService;
  readonly integration: IntegrationService;
  readonly cli: CliUpdateService;
  readonly usage: UsageService;
  /** Which login of Claude Code / Codex takes Auto's work. */
  readonly logins: BrandLogins;
  readonly inbox: MailInboxService;
  /** Compresses mail the user or an agent read into shared memory. */
  readonly mailMemory: MailMemory;
  /** Topics, reply reminders and the first half-year scan of the Messages module. */
  readonly insights: InboxInsights;
  /** Set by the desktop bridge to show a system notification for new mail. */
  onNewMail: ((count: number, first: InboxMessage) => void) | null = null;
  readonly accounts: CliAccountService;
  readonly router: TaskRouter;
  readonly turns: TurnSettingsStore;
  readonly sessions: SessionRouter;
  readonly speech: LocalSpeechService;
  /** 情报: the resident collector's data and its Windows task. */
  readonly intelligence: IntelligenceService;
  readonly allowedWorkspaces = new Set<string>();
  constructor(readonly root: string) {
    this.store = new StateStore(
      process.env.WORKBARN_E2E_TEST === '1' && process.env.WORKBARN_TEST_STATE_ROOT
        ? process.env.WORKBARN_TEST_STATE_ROOT
        : path.join(root, 'data', 'platform')
    );
    const desktop = process.env.WORKBARN_APP_DATA_DIR || path.join(root, 'data/desktop');
    this.knowledge = new KnowledgeService(
      root,
      desktop,
      process.env.WORKBARN_E2E_TEST === '1' ? path.join(desktop, 'storage') : undefined
    );
    this.apps = new AppsService(this.knowledge.store);
    this.cli = new CliUpdateService(this.store.root);
    this.usage = new UsageService(this.store.root);
    const backendPort = (): number | undefined =>
      (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort;
    const mailConnections = () => backendMailConnections(backendPort());
    this.inbox = new MailInboxService(this.store.root, {
      connections: mailConnections,
      callTool: callMcpTool,
      notify: (count, first) => this.onNewMail?.(count, first),
      login: connectionLogin,
      admin: backendConnectionAdmin(backendPort, root, mailConnections),
      now: () => new Date(),
      // `insights` is created below; these run only after construction.
      annotate: (rows) => this.insights.annotate(rows),
      onFresh: (rows) => this.insights.fresh(rows),
      onLeft: (keys) => this.insights.left(keys),
      // Opening a message shows it at once when it was read ahead after the last check.
      prefetch: true,
    });
    const embeddings = this.knowledge.intelligence.embeddings;
    this.mailMemory = new MailMemory(this.knowledge.store, {
      read: (key) => this.inbox.memorySource(key),
      // Claude unless WORKBARN_MAIL_ENGINE=codex; WORKBARN_MAIL_MODEL replaces the chosen channel's model.
      compress: mailCompressor({
        claude: cliPath('claude'),
        codex: cliPath('codex'),
        scratch: path.join(this.store.root, 'mail-compress'),
      }),
      embed: (texts) =>
        embeddings.available() ? embeddings.embed(texts) : Promise.reject(new Error('No local model.')),
      seal: async (data) => {
        const { safeStorage } = await import('electron');
        return safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(data.toString('base64')) : null;
      },
      now: () => new Date(),
      random: Math.random,
    });
    this.insights = new InboxInsights({
      inbox: this.inbox,
      mail: this.mailMemory,
      stateRoot: this.store.root,
      now: () => new Date(),
    });
    this.accounts = new CliAccountService(this.store.root, undefined, root);
    this.logins = new BrandLogins({
      agents: () => httpBackend('GET', '/api/agents/management'),
      usage: () => this.usage.read(),
    });
    this.router = new TaskRouter(this.store.root, { claudeDir: () => this.logins.claudeDir() });
    this.turns = new TurnSettingsStore(path.join(this.store.root, 'turns'));
    this.sessions = new SessionRouter(this.router);
    this.speech = new LocalSpeechService(root);
    this.intelligence = new IntelligenceService(root, this.store.root);
    this.integration = new IntegrationService(root, this.store, this.knowledge.store.dataRoot);
    this.improvement = new SelfImprovement(root, this.knowledge.store, this.store);
    this.categories = new CategoryStore(this.improvement.directory);
    this.library = new LibraryCatalogService({
      home: os.homedir(),
      root,
      knowledge: this.knowledge.store.base,
      desktop,
      backups: path.join(this.knowledge.store.base, 'library-backups'),
    });
    this.checkpoints = new CheckpointService(this.improvement.directory);
    this.routingAudit = new RoutingAuditService({
      dataRoot: this.knowledge.store.dataRoot,
      directory: this.improvement.directory,
      database: path.join(desktop, 'workbarn', 'workbarn-backend.db'),
      sessionRoots: () => sessionRoots(this.knowledge.store.dataRoot, os.homedir()),
      rules: () => {
        const targets = this.cli.read().targets;
        return {
          rules: [
            'Auto agent (per message):',
            AUTO_BRAIN_SYSTEM_PROMPT,
            'Allocation brain (team members, background jobs):',
            BRAIN_SYSTEM_PROMPT,
            CODEX_POLICY_TEXT,
            // Read without creating auto-profiles.json: Auto creates it on first use, and it then overrides defaults.
            'Brand profiles: ' +
              JSON.stringify(
                fs.existsSync(path.join(this.store.root, 'routing', AUTO_PROFILES_FILE))
                  ? (({ brands, scenarios }) => ({ brands, scenarios }))(
                      loadAutoProfiles(path.join(this.store.root, 'routing'))
                    )
                  : { brands: DEFAULT_AUTO_PROFILES.brands, scenarios: DEFAULT_AUTO_PROFILES.scenarios }
              ),
          ].join(NEWLINE),
          catalogs: Object.values(targets)
            .map((target) => `${target.engine}: ${target.models.map((model) => model.id).join(', ')}`)
            .join(NEWLINE),
        };
      },
      review: (reviewer, prompt, schema, workspace, output) =>
        structuredCli(
          reviewer.engine,
          prompt,
          schema,
          workspace,
          output,
          path.join(root, '.updates/cache'),
          reviewer.model,
          reviewer.effort
        ),
      replay: (text, current) => replayAuto(this.store.root, text, current),
      now: () => new Date(),
    });
    this.skillReview = new SkillReviewService({
      root,
      directory: this.improvement.directory,
      usageFile: path.join(this.store.root, 'usage-cache.json'),
      codexModel: () => loadAutoProfiles(path.join(this.store.root, 'routing')).brands.codex.tiers.strong[0],
      settings: () => this.store.read().settings,
      queue: (handoff) => void queueHandoff(this.store.root, handoff),
      now: () => new Date(),
    });
    const scope: ScopeDeps = {
      root,
      desktopData: desktop,
      projects: () => this.knowledge.store.projects(),
      resolveWorkspace: (project) => this.knowledge.store.resolveWorkspace(project),
      notesFile: (id) => path.join(root, 'data', 'knowledge', 'projects', id, 'notes.md'),
      apps: () => this.apps.list(),
      backend: backendRequest,
      run: runCommand,
      now: () => new Date(),
    };
    const review = (prompt: string, schema: unknown, workspace: string, output: string, timeout?: number) => {
      const settings = this.store.read().settings;
      return structuredCli(
        settings.engine,
        prompt,
        schema,
        workspace,
        output,
        path.join(root, '.updates/cache'),
        settings.engine === 'codex' ? settings.codexModel : undefined,
        undefined,
        timeout
      );
    };
    this.maintenance = new MaintenanceService({
      root,
      directory: this.improvement.directory,
      source: () => this.improvement.sourceRoot(),
      desktopData: desktop,
      notes: this.platformNotes(),
      cli: this.cli,
      backend: backendRequest,
      run: runCommand,
      review,
      settings: () => this.store.read().settings,
      now: () => new Date(),
      home: os.homedir(),
      // Set when Workbarn points the CLIs at its own folders (cliHomes.ts).
      cliHome: (engine) => process.env[ACCOUNT_ENV[engine]] || path.join(os.homedir(), '.' + engine),
      bun: bunPath(),
      routing: this.routingAudit,
      skillReview: this.skillReview,
      cleanup: new ProjectCleanup({
        trash: path.join(root, 'data', 'trash', 'project-cleanup'),
        stateFile: path.join(this.improvement.directory, 'maintenance', 'cleanup-kept.json'),
        places: () => cleanupPlaces(scope),
        references: () => cleanupReferences(scope),
        review: (prompt, schema, output) => review(prompt, schema, root, output, BATCH_TIMEOUT),
        now: () => new Date(),
      }),
    });
    this.knowledge.platformCheckpoint = () => ({
      currentRelease: this.store.read().currentRelease,
      activeSourceWorkspace: this.improvement.sourceRoot(),
      // Superseded tasks were replaced by a later one; they are not checkpoints of anything current.
      tasks: this.improvement
        .list()
        .filter((task) => (task.buildStatus || task.status) !== 'superseded')
        .slice(0, 12)
        .map((task) => ({
          id: task.id,
          title: task.title,
          phase: task.buildStatus || task.status,
          requestId: task.featureId,
          handoff: path.join(this.improvement.directory, task.id, 'handoff.json'),
        })),
    });
    for (const project of this.knowledge.store.projects()) {
      const workspace = this.knowledge.store.resolveWorkspace(project);
      if (fs.existsSync(workspace)) this.allowedWorkspaces.add(fs.realpathSync(workspace));
    }
    this.allowedWorkspaces.add(fs.realpathSync(root));
    void startFleet(path.join(desktop, 'fleet'));
  }
  private platformNotes(): string {
    return path.join(this.knowledge.store.directory('platform'), 'notes.md');
  }
  /** The release `current-release.json` points at (what is running now, or what starts next). */
  private pointedRelease(): string | null {
    try {
      const pointer = JSON.parse(fs.readFileSync(path.join(this.root, 'current-release.json'), 'utf8')) as {
        path?: unknown;
      };
      return typeof pointer.path === 'string' ? pointer.path : null;
    } catch {
      return null;
    }
  }
  private improvementInfo(): ImprovementInfo {
    let source: string | null = null;
    try {
      source = this.improvement.sourceRoot();
    } catch {
      /* The active checkout is missing; the workbench says so instead of guessing. */
    }
    return { root: this.root, directory: this.improvement.directory, source, notes: this.platformNotes() };
  }
  /** Workbench revert actions: files back to the checkpoint, or the release recorded with it. */
  private async improvementRevert(payload: Record<string, unknown>): Promise<unknown> {
    const conversationId = String(payload.conversationId ?? '');
    if (payload.mode !== 'release') return this.checkpoints.revert(conversationId, payload.expected);
    const checkpoint = this.checkpoints.get(conversationId);
    await this.reconcileRelease();
    const state = this.store.read();
    // The existing rollback can only select the previous release, so it is offered only when that is the recorded one.
    if (!this.checkpointRelease(checkpoint).canSwitch)
      throw new Error(
        'The release recorded with this checkpoint is not the previous release; switch it in the Update Center.'
      );
    await this.job('Selecting prior release', () => this.integration.rollback());
    return { currentRelease: this.store.read().currentRelease, previousRelease: state.currentRelease };
  }
  private checkpointRelease(checkpoint: ReturnType<CheckpointService['get']>): RevertPreview['release'] {
    const state = this.store.read();
    return releaseChoice(checkpoint, state.currentRelease, state.previousRelease);
  }
  allowWorkspace(workspace: string): string {
    const actual = fs.realpathSync(workspace);
    this.allowedWorkspaces.add(actual);
    return actual;
  }
  private workspace(payload: Record<string, unknown>): string {
    const selected = String(payload.root || this.root);
    const actual = fs.realpathSync(selected);
    if (!this.allowedWorkspaces.has(actual) && this.knowledge.store.find(actual)) this.allowedWorkspaces.add(actual);
    if (!this.allowedWorkspaces.has(actual)) throw new Error('Choose this workspace through the folder picker first.');
    return actual;
  }
  async reconcileRelease(): Promise<void> {
    const pointerFile = path.join(this.root, 'current-release.json');
    if (!fs.existsSync(pointerFile)) return;
    const pointer = JSON.parse(fs.readFileSync(pointerFile, 'utf8')) as {
      path: string;
      previous?: string;
      backup?: string;
      rolledBack?: boolean;
    };
    inside(path.join(this.root, 'releases'), pointer.path);
    if (this.store.read().currentRelease === pointer.path) return;
    await this.store.mutate((state) => {
      const active = state.runs.find((run) => run.release === pointer.path);
      const applied = new Set([...(active?.featureIds || []), ...(active?.inheritedFeatureIds || [])]);
      state.currentRelease = pointer.path;
      state.previousRelease = pointer.rolledBack ? null : pointer.previous || null;
      for (const run of state.runs) {
        if (run === active) {
          run.status = 'active';
          run.backup ||= pointer.backup;
        } else if (run.status === 'active') run.status = 'superseded';
      }
      for (const feature of state.features) {
        if (applied.has(feature.id)) feature.appliedIn = active!.id;
        else delete feature.appliedIn;
      }
    });
  }
  async recoverJob(): Promise<void> {
    const state = this.store.read();
    if (!state.busy) return;
    const lock = path.join(this.store.root, 'job.lock');
    let alive = false;
    if (fs.existsSync(lock)) {
      const pid = Number(fs.readFileSync(lock, 'utf8'));
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        /* Interrupted worker. */
      }
    } else if (Date.now() - (state.busySince || 0) < 30000) return;
    if (alive) return;
    if (fs.existsSync(lock)) fs.unlinkSync(lock);
    await this.store.mutate((next) => {
      next.busy = null;
      next.progress = 'Previous update job was interrupted; current release preserved. You can retry.';
      for (const run of next.runs)
        if (run.status === 'preparing' || run.status === 'validating') {
          run.status = 'failed';
          run.error = next.progress;
        }
    });
  }
  async job(name: string, work: () => Promise<unknown>): Promise<void> {
    await this.reconcileRelease();
    const lock = path.join(this.store.root, 'job.lock');
    let descriptor: number;
    try {
      descriptor = fs.openSync(lock, 'wx');
    } catch {
      try {
        const pid = Number(fs.readFileSync(lock, 'utf8'));
        try {
          process.kill(pid, 0);
        } catch {
          fs.unlinkSync(lock);
          return this.job(name, work);
        }
      } catch {
        /* Busy job. */
      }
      throw new Error('An update operation is already running.');
    }
    fs.writeSync(descriptor, String(process.pid));
    await this.store.mutate((state) => {
      state.busy = name;
      state.busySince = Date.now();
      state.progress = name;
    });
    try {
      await work();
    } catch (error) {
      await this.store.mutate((state) => {
        state.progress = (error as Error).message;
      });
      throw error;
    } finally {
      await this.store.mutate((state) => {
        state.busy = null;
      });
      fs.closeSync(descriptor);
      fs.unlinkSync(lock);
    }
  }
  async check(): Promise<PlatformState> {
    await this.job('Checking upstreams', async () => {
      await checkUpstreams(this.store);
      await discoverProjects(this.store);
      if (this.store.read().settings.analyseAutomatically) {
        // Best effort: a failed summary never blocks the upstream review. Batches of 12 until all are done.
        try {
          for (let batch = 0; batch < 5; batch++) {
            const before = (this.store.read().discoveries || []).filter((item) => !item.summary).length;
            await this.integration.summarizeDiscoveries();
            const after = (this.store.read().discoveries || []).filter((item) => !item.summary).length;
            if (!after || after >= before) break;
          }
        } catch (error) {
          await this.store.mutate((state) => {
            state.discovery = {
              lastCheck: state.discovery?.lastCheck ?? null,
              error: (error as Error).message.slice(0, 500),
            };
          });
        }
        for (let batch = 0; batch < 20; batch++) {
          const pending = this.store
            .read()
            .features.filter((item) => !item.analysed && item.decision !== 'reject').length;
          if (!pending) break;
          await this.integration.analyse();
          if (
            this.store.read().features.filter((item) => !item.analysed && item.decision !== 'reject').length >= pending
          )
            break;
        }
      }
    });
    return this.store.read();
  }
  private async background(operation: string, ids?: string[]): Promise<PlatformState> {
    const worker = path.join(this.root, 'runtime/update-worker.cjs');
    const node = path.join(this.root, 'runtime/node.exe');
    if (!fs.existsSync(worker) || !fs.existsSync(node)) throw new Error('The update worker has not been built.');
    await this.recoverJob();
    await this.store.mutate((state) => {
      if (state.busy) throw new Error('An update operation is already running.');
      state.busy = operation;
      state.busySince = Date.now();
      state.progress = operation;
    });
    const args = [worker, '--root', this.root, '--' + operation];
    if (ids) args.push('--ids', Buffer.from(JSON.stringify(ids)).toString('base64'));
    const child = spawn(node, args, {
      cwd: this.root,
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
      env: cliEnvironment(path.join(this.root, '.updates/cache')),
    });
    child.on('error', (error) => {
      void this.store.mutate((state) => {
        state.busy = null;
        state.progress = error.message;
      });
    });
    child.unref();
    return this.store.read();
  }
  async request(action: PlatformAction, payload: Record<string, unknown> = {}): Promise<unknown> {
    switch (action) {
      case 'intelligence':
        return this.intelligence.request(payload);
      case 'appsList':
        return this.apps.list();
      case 'appInstall':
        return this.apps.install(payload, (root) => this.workspace({ root }));
      case 'appRemove':
        return this.apps.remove(String(payload.id));
      case 'appHealth':
        return this.apps.health(String(payload.id));
      case 'appStart':
        return this.apps.start(String(payload.id));
      case 'appImportMemory':
        return this.apps.importMemory(String(payload.id));
      case 'appChatContext':
        return this.apps.chatContext(String(payload.id));
      case 'appChatHandovers':
        return this.apps.chatHandovers(String(payload.id));
      case 'appChatHandoverDone':
        this.apps.chatHandoverDone(String(payload.id), String(payload.key));
        return null;
      case 'routePrepare':
        return this.routed(this.sessions.prepare(String(payload.method), String(payload.path), payload.body));
      case 'routeTeamEvent':
        return this.routed(this.sessions.teamEvent(String(payload.name), payload.payload));
      case 'routingStatus':
        return this.router.status();
      case 'routingSettings':
        return this.router.configure(object(payload.settings));
      case 'autoRoute': {
        const autoRequest = {
          rootId: String(payload.rootId || ''),
          backend: String(payload.backend || 'claude'),
          agentId: typeof payload.agentId === 'string' && payload.agentId ? payload.agentId : undefined,
          model: typeof payload.model === 'string' && payload.model ? payload.model : undefined,
          effort: typeof payload.effort === 'string' && payload.effort ? payload.effort : undefined,
          text: typeof payload.text === 'string' ? payload.text : '',
          hasImage: payload.hasImage === true,
          hasMedia: payload.hasMedia === true,
        };
        // `prepare`: the draft is still being typed; only warm the decision, the real send routes and records it.
        return payload.prepare === true
          ? this.router.autoPrepare(autoRequest, () => this.logins.usage())
          : this.autoRoute(autoRequest);
      }
      case 'autoSignal':
        return this.router.autoSignal(String(payload.rootId || ''), String(payload.signal) as AutoSignal);
      case 'autoAdopt':
        return this.router.autoAdopt(String(payload.from || ''), String(payload.to || ''));
      case 'turnSettings':
        return this.turns.read(String(payload.conversationId || ''));
      case 'turnSettingsNote':
        return this.turns.note(String(payload.conversationId || ''), payload.entry);
      case 'knowledgePrepare':
        return this.knowledge.prepare(String(payload.method), String(payload.path), payload.body);
      case 'knowledgeObserve':
        this.knowledge.observe(String(payload.method), String(payload.path), payload.body, payload.response);
        return null;
      case 'knowledgeStatus':
        return {
          root: this.knowledge.store.dataRoot,
          projects: this.knowledge.store.projects().map((project) => this.knowledge.store.project(project.id)),
          database: this.knowledge.database,
        };
      case 'memoryEngineStatus':
        return this.knowledge.intelligence.status(String(payload.scope));
      case 'memorySettings':
        return this.knowledge.intelligence.configure(object(payload.settings));
      case 'memoryProcess': {
        const scope = String(payload.scope);
        this.knowledge.intelligence.retry(scope);
        this.knowledge.startArchiveWorker();
        return this.knowledge.intelligence.status(scope);
      }
      case 'memoryDetails':
        return this.knowledge.store.details(String(payload.scope), String(payload.id));
      case 'memoryView': {
        const project = await this.knowledge.store.register(this.workspace(payload));
        await this.knowledge.capture();
        const query = String(payload.query || '');
        if (query.trim()) await this.knowledge.intelligence.search(project.id, query);
        return this.knowledge.store.view(
          project.id,
          query,
          Number(payload.offset || 0),
          String(payload.status || 'all')
        );
      }
      case 'memorySave':
        return this.knowledge.store.saveNotes(
          String(payload.scope),
          String(payload.notes || ''),
          String(payload.expectedHash)
        );
      case 'memoryPreferences':
        await this.knowledge.store.savePreferences(String(payload.text || ''), String(payload.expectedHash));
        return null;
      case 'memoryEdit':
        return this.knowledge.store.edit(
          String(payload.scope),
          String(payload.id),
          Number(payload.revision),
          object(payload.patch),
          true
        );
      case 'memoryRecords':
        return this.knowledge.store.records(String(payload.scope));
      case 'memoryRecord':
        return this.knowledge.store.record(String(payload.scope), String(payload.id));
      case 'projectCreate': {
        const project = await createProject(this.knowledge.store, path.dirname(this.root), payload, (root) =>
          this.workspace({ root })
        );
        this.allowWorkspace(project.workspace);
        return project;
      }
      case 'projectHide':
        return this.knowledge.store.register(this.workspace(payload), { sidebar: false });
      case 'projectMembers':
        return this.knowledge.store.register(this.workspace(payload), {
          sidebar: true,
          members: validateMembers(payload.members),
        });
      case 'projectCode':
        // Turn the Code rules (rules with every message, coding skill, lesson review) on or off for one project.
        return this.knowledge.store.register(this.workspace(payload), { sidebar: true, code: payload.value === true });
      case 'projectPrivate': {
        const project = await this.knowledge.store.register(this.workspace(payload));
        return this.knowledge.store.setPrivate(project.id, payload.value === true);
      }
      case 'improvementInfo':
        return this.improvementInfo();
      case 'improvementCategories':
        return this.categories.list();
      case 'improvementCategoryAdd':
        return this.categories.add(payload.name);
      case 'improvementCheckpoint': {
        const categoryId = String(payload.categoryId ?? '');
        if (!this.categories.get(categoryId)) throw new Error('Unknown improvement category.');
        return this.checkpoints.create({
          conversationId: String(payload.conversationId ?? ''),
          categoryId,
          workspace: this.improvement.sourceRoot(),
          release: this.pointedRelease(),
        });
      }
      case 'improvementRevertPreview': {
        const conversationId = String(payload.conversationId ?? '');
        await this.reconcileRelease();
        const state = this.store.read();
        return this.checkpoints.preview(conversationId, {
          current: state.currentRelease,
          previous: state.previousRelease,
        });
      }
      case 'improvementRevert':
        return this.improvementRevert(payload);
      case 'maintenanceStatus':
        return this.maintenance.status();
      case 'maintenanceRun':
        return this.maintenance.start('manual');
      case 'maintenanceLink':
        return this.maintenance.link(String(payload?.findingId ?? ''), String(payload?.conversationId ?? ''));
      case 'maintenanceRecheck':
        return this.maintenance.recheck('refresh');
      case 'improvementList':
        return this.improvement.list();
      case 'improvementCreate':
        return this.improvement.create(
          String(payload.request || ''),
          payload.engine === 'claude' ? 'claude' : 'codex',
          typeof payload.conversationId === 'string' ? payload.conversationId : undefined,
          {
            model: typeof payload.model === 'string' ? payload.model : undefined,
            effort: typeof payload.effort === 'string' ? payload.effort : undefined,
          }
        );
      case 'improvementResume':
        return this.improvement.start(String(payload.id), payload.engine === 'claude' ? 'claude' : 'codex', {
          model: typeof payload.model === 'string' ? payload.model : undefined,
          effort: typeof payload.effort === 'string' ? payload.effort : undefined,
        });
      case 'nativeSetup': {
        const command = path.join(this.root, 'runtime/codex-memory.exe');
        if (!fs.existsSync(command)) throw new Error('Native compatibility launcher is missing.');
        return {
          command,
          legacyCommand: path.join(this.root, 'runtime/codex.exe'),
          original: process.env.WORKBARN_CODEX_CLI || cliPath('codex'),
          model:
            this.store.read().settings.codexModel ||
            codexMainModel(this.cli.read().targets.codex.models.map((row) => row.id)) ||
            DEFAULT_CODEX_MODEL,
        };
      }
      case 'pendingUpdate':
        return readPendingUpdate(this.root);
      case 'status':
        await this.reconcileRelease();
        await this.recoverJob();
        return this.store.read();
      case 'check':
        return this.background('check');
      case 'analyse':
        return this.background('analyse');
      case 'prepare': {
        if (!Array.isArray(payload.ids) || !payload.ids.every((id) => typeof id === 'string'))
          throw new Error('Invalid feature selection.');
        // Validate synchronously at the IPC boundary as well as in the worker.
        const ids = payload.ids as string[];
        const { validateSelection } = await import('./updatePolicy');
        validateSelection(this.store.read().features, ids);
        return this.background('prepare', ids);
      }
      case 'decide':
        return this.store.mutate((state) => {
          const feature = state.features.find((item) => item.id === payload.id);
          if (!feature || !['accept', 'reject', 'defer', 'pending'].includes(String(payload.decision)))
            throw new Error('Invalid decision.');
          if (
            payload.decision === 'accept' &&
            (!feature.analysed || feature.kind === 'unknown' || !feature.plan.trim() || !feature.tests.length)
          )
            throw new Error('Analyse this feature before approval.');
          if (
            payload.decision === 'accept' &&
            (feature.kind === 'replacement' || feature.replaces.length) &&
            (!Array.isArray(payload.approvedReplacements) ||
              feature.replaces.some((name) => !(payload.approvedReplacements as unknown[]).includes(name)) ||
              feature.replaces.length === 0)
          )
            throw new Error('Confirm each listed replacement before accepting it.');
          feature.decision = payload.decision as typeof feature.decision;
          feature.replacementApproved =
            payload.decision === 'accept' &&
            Array.isArray(payload.approvedReplacements) &&
            feature.replaces.every((name) => (payload.approvedReplacements as unknown[]).includes(name));
        });
      case 'settings': {
        const settings = validateSettings(payload as unknown as UpdateSettings);
        await installSchedule(this.root, settings);
        return this.store.mutate((state) => {
          state.settings = settings;
          state.scheduler = { installed: settings.enabled, error: null };
          state.nextCheck = nextWeeklyRun(new Date(), settings);
        });
      }
      case 'fleetSnapshot':
        return fleetController.snapshot();
      case 'fleetRequestOp':
        return fleetController.requestOpAsync(payload as unknown as RequestOpArgs);
      case 'fleetApprove':
        return fleetController.approve(String(payload.opId), {
          deviceName: typeof payload.confirmDeviceName === 'string' ? payload.confirmDeviceName : undefined,
        });
      case 'fleetReject':
        return fleetController.reject(String(payload.opId));
      case 'fleetDisconnectAll':
        return fleetController.disconnectAll();
      case 'libraryScan':
        return this.library.scan();
      case 'libraryRead':
        return this.library.read(payload.id);
      case 'librarySave':
        return this.library.save(payload.id, payload.text, payload.hash);
      case 'libraryReveal': {
        const { shell } = await import('electron');
        shell.showItemInFolder(this.library.pathOf(payload.id));
        return { ok: true };
      }
      case 'fleetOpenInstaller': {
        const folder = fleetController.installerDir();
        if (!folder) {
          return { ok: false };
        }
        const { shell } = await import('electron');
        // Show the folder of dated zips with the newest one already selected.
        const zip = fleetController.lastInstallerZip();
        if (zip) {
          shell.showItemInFolder(zip);
        } else {
          fs.mkdirSync(folder, { recursive: true });
          await shell.openPath(folder);
        }
        return { ok: true };
      }
      case 'fleetRenameDevice':
        return fleetController.renameDevice(String(payload.id), String(payload.name));
      case 'fleetSetDeviceEmail':
        return fleetController.setDeviceEmail(String(payload.id), String(payload.email));
      case 'fleetRemoveDevice':
        return fleetController.removeDevice(String(payload.id));
      case 'fleetSetPaused':
        return fleetController.setPaused(String(payload.id), payload.paused === true);
      case 'fleetDeviceOps':
        return fleetController.deviceOps(String(payload.deviceId));
      case 'fleetEndMaintWindow':
        return fleetController.endMaintWindow(String(payload.deviceId));
      case 'fleetOpImage':
        return fleetController.opImage(String(payload.opId));
      case 'fleetGetSettings':
        return fleetController.getSettings();
      case 'fleetSetSettings':
        return fleetController.setSettings({
          protectedPaths: payload.protectedPaths,
          aiAccess: payload.aiAccess,
          autoUpdateAgents: payload.autoUpdateAgents,
        });
      case 'fleetResumeAutoUpdate':
        return fleetController.resumeAutoUpdate();
      case 'fleetResetSettings':
        return fleetController.resetSettings();
      case 'fleetAgentUpdateInfo':
        return fleetController.agentUpdateInfo();
      case 'fleetUpdateAgent':
        return fleetController.updateAgent(
          String(payload.deviceId),
          typeof payload.confirmDeviceName === 'string' ? payload.confirmDeviceName : ''
        );
      case 'fleetGenerateInstaller':
        return fleetController.generateInstaller({
          tailscaleAuthkey: typeof payload.tailscaleAuthkey === 'string' ? payload.tailscaleAuthkey : undefined,
          useTailscale: payload.useTailscale !== false,
        });
      case 'cliDefaults':
        return cliDefaults();
      case 'cliStatus':
        return this.cli.read();
      case 'cliCheck':
        return this.cli.check('manual');
      case 'inboxStatus':
        return this.inbox.read();
      case 'inboxRefresh':
        return this.inbox.check();
      case 'inboxSeen':
        return this.inbox.markSeen();
      case 'inboxReconnect':
        return this.inbox.reconnect(String(payload.accountId));
      case 'openUiSettings':
        return readOpenUiSettings(this.knowledge.store.dataRoot);
      case 'openUiSettingsSet':
        return writeOpenUiSettings(this.knowledge.store.dataRoot, { enabled: payload.enabled !== false });
      case 'inboxAddAccount':
        return this.inbox.addAccount(String(payload.kind) as InboxAccountKind, String(payload.email ?? ''));
      case 'inboxAction':
        return this.inbox.applyAction(String(payload.key), inboxAction(payload.action));
      case 'inboxAdRule':
        return this.inbox.setAdRule(String(payload.key), payload.ad === true);
      case 'inboxRead': {
        const detail = await this.inbox.readMessage(String(payload.key), { html: true });
        this.mailMemory.enqueue(String(payload.key));
        return detail;
      }
      case 'inboxWhatsAppFile': {
        // Opens a file someone sent on WhatsApp: documents, pictures, audio and video open in their app; anything else
        // (programs, scripts, unknown types) is only shown in its folder, so a sent program never runs by a click.
        const file = await this.inbox.whatsappFile(String(payload.key), String(payload.messageId));
        const { shell } = await import('electron');
        if (SAFE_TO_OPEN.test(file)) {
          const failed = await shell.openPath(file);
          if (!failed) return { path: file, opened: 'file' };
        }
        shell.showItemInFolder(file);
        return { path: file, opened: 'folder' };
      }
      case 'inboxDraft':
        return this.inbox.saveReplyDraft(String(payload.key), String(payload.body ?? ''));
      case 'inboxSend': {
        const result = await this.inbox.sendDraft(String(payload.key), String(payload.draftId), {
          byUser: payload.byUser === true,
        });
        // Answered from here: the reply reminder for this message is done.
        if (result.sent) this.insights.replied(String(payload.key));
        return result;
      }
      case 'inboxInsights':
        return this.inboxInsights();
      case 'inboxTopic':
        return this.insights.topic(String(payload.id));
      case 'inboxReminderDismiss':
        return this.insights.dismiss(String(payload.id));
      case 'inboxBackfill':
        return this.insights.backfillOp(payload.op);
      case 'usageStatus':
        return this.usage.read(payload.force === true);
      case 'accountPrepare':
        return this.accounts.prepare(cliEngine(payload.engine), payload.shareInstructions === true);
      case 'accountLogin': {
        const engine = cliEngine(payload.engine);
        if (payload.main === true) {
          this.accounts.loginMain(engine);
          return { ok: true };
        }
        const dir = this.accounts.owned(String(payload.dir));
        this.accounts.refreshInstructions(engine, dir);
        this.accounts.login(engine, dir);
        this.usage.forget(dir);
        return { ok: true };
      }
      case 'accountRemove': {
        const dir = this.accounts.owned(String(payload.dir));
        this.accounts.remove(dir);
        this.usage.forget(dir);
        return { ok: true };
      }
      case 'accountUsage': {
        const engine = cliEngine(payload.engine);
        return this.usage.readAccount(
          engine,
          ACCOUNT_ENV[engine],
          this.accounts.owned(String(payload.dir)),
          payload.force === true
        );
      }
      case 'cliSettings':
        return this.cli.setAutoUpdate(payload.autoUpdate as boolean);
      case 'discoveryDecide':
        return decideDiscovery(this.store, payload);
      case 'speechStatus':
        return this.speech.status();
      case 'speechSettings':
        return this.speech.settings(payload);
      case 'speechInstall':
        return this.speech.install();
      case 'speechTranscribe':
        return this.speech.transcribe(payload);
      case 'speechWarmup':
        return this.speech.warmup();
      case 'speechMicHold':
        return this.speech.mic.hold();
      case 'speechMicKeep':
        return this.speech.mic.keep(String(payload.lease ?? ''));
      case 'speechMicRelease':
        return this.speech.mic.release(String(payload.lease ?? ''));
      case 'activate':
        await this.job('Verifying and activating candidate', () => this.integration.activate(String(payload.id)));
        return this.store.read();
      case 'rollback':
        await this.job('Selecting prior release', () => this.integration.rollback());
        return this.store.read();
      case 'workspace':
        return { ...(await workspaceView(this.workspace(payload))), native: nativeSessions() };
      case 'readFile':
        return readWorkspaceFile(this.workspace(payload), String(payload.relative));
      case 'resume': {
        const session = nativeSessions().find((item) => item.id === payload.id && item.engine === payload.engine);
        if (!session) throw new Error('Native session was not found.');
        const size = fs.statSync(session.path).size;
        const descriptor = fs.openSync(session.path, 'r');
        const buffer = Buffer.alloc(Math.min(size, 128000));
        try {
          fs.readSync(descriptor, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
        } finally {
          fs.closeSync(descriptor);
        }
        return buffer.toString('utf8');
      }
      case 'command': {
        const command = String(payload.command ?? '').trim();
        if (!command || command.length > 4000) throw new Error('Enter a workspace command.');
        const workspace = this.workspace(payload);
        const record = async (output: string, failed: boolean): Promise<void> => {
          try {
            const project = await this.knowledge.store.register(workspace);
            await this.knowledge.store.operation(project.id, command, output, failed);
          } catch (error) {
            try {
              this.knowledge.store.audit({ action: 'workspace-record-error', error: (error as Error).message });
            } catch {
              /* Preserve the command's original outcome. */
            }
          }
        };
        let output: string;
        try {
          output = await runCommand(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', command],
            workspace,
            { timeout: 120000, env: cliEnvironment(path.join(this.root, '.updates/cache')) }
          );
        } catch (error) {
          await record((error as Error).message, true);
          throw error;
        }
        await record(output, false);
        return output;
      }
      default:
        throw new Error('Unknown platform action.');
    }
  }
  /** Allocation is advisory: a routing failure is audited and the task proceeds unchanged. */
  private async routed<T>(work: Promise<T>): Promise<T | null> {
    try {
      return await work;
    } catch (error) {
      this.knowledge.store.audit({ action: 'route-error', error: (error as Error).message });
      return null;
    }
  }
  /**
   * Brings old conversations up to today's setup (connections, memory, skills, model, full auto). Desktop start-up
   * only, before WorkbarnCore starts (it reads the rows on every runtime start but refuses API changes to them).
   */
  upgradeConversations(): UpgradeReport {
    return upgradeConversations({
      database: this.knowledge.database,
      undoDir: path.join(this.store.root, 'conversation-upgrade'),
      memoryServer: (scope, engine, model, effort, caller) =>
        this.knowledge.memoryServer(scope, engine, model, effort, caller),
      scopeOf: (extra) => this.knowledge.conversationScope(extra),
      browser: this.knowledge.browserAttachment?.(),
    });
  }
  startCatchUp(): () => void {
    const check = (): void => {
      const state = this.store.read();
      if (state.settings.enabled && !state.busy && new Date(state.nextCheck).getTime() <= Date.now())
        void this.background('check').catch(() => {});
      // Weekly maintenance shares the upstream check's schedule and this timer.
      if (process.env.WORKBARN_E2E_TEST !== '1') this.maintenance.tick();
      // The daily model-allocation audit (yesterday's conversations, after 04:00) shares it as well.
      if (process.env.WORKBARN_E2E_TEST !== '1') this.routingAudit.tick();
      // The monthly skill review: queued as a conversation when a month has passed and quota is plentiful.
      if (process.env.WORKBARN_E2E_TEST !== '1') this.skillReview.tick();
      // Reply reminders, topics and the first mail scan share this minute timer too.
      if (process.env.WORKBARN_E2E_TEST !== '1') void this.insights.tick().catch(() => {});
    };
    const timer = setInterval(check, 60000);
    timer.unref();
    check();
    // Explanation images are tidied from here too, on their own daily timer; never while validating.
    const stopSweep = process.env.WORKBARN_E2E_TEST !== '1' ? this.startExplainImageSweep() : null;
    return () => {
      clearInterval(timer);
      stopSweep?.();
    };
  }

  /**
   * Images that agents draw to explain something are deleted 15 days after they were made; the ones the user asked
   * to keep sit in the folder's `keep` folder and stay. Runs shortly after start-up, then once a day.
   *
   * The folder is `explain-images` in Workbarn's temporary folder (`data/desktop/temporary`): the backend shows a
   * local image in a conversation only from the conversation's own folder, its temporary folder or the user's home,
   * and these images must show in every project's conversations.
   */
  startExplainImageSweep(): () => void {
    const dir = path.join(os.tmpdir(), 'explain-images');
    const tick = (): void =>
      void sweepExplainImages(dir, new Date())
        .then((removed) => {
          if (removed.length) console.log('[explain-images] Deleted', removed.length, 'old image(s).');
        })
        .catch(() => {});
    const timer = setInterval(tick, 24 * 60 * 60_000);
    timer.unref();
    const first = setTimeout(tick, 120_000);
    first.unref();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }

  /**
   * Starts the requests that agents in other modules hand over to 「改进 Workbarn」 (memory tool
   * `platform_open_improvement`), each as a new conversation there that begins working right away.
   */
  startImprovementHandoffs(locale: string, notify: (conversationId: string, title: string) => void): () => void {
    const stateDir = process.env.WORKBARN_TEST_STATE_ROOT || path.join(this.root, 'data/platform');
    const backend = async (method: 'GET' | 'POST', relative: string, body?: unknown): Promise<unknown> => {
      const port = (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort;
      if (!port) throw new Error('The conversation backend is not ready.');
      const response = await fetch(`http://127.0.0.1:${port}${relative}`, {
        method,
        ...(method === 'POST'
          ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }
          : {}),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`The conversation backend refused ${relative} (${response.status}).`);
      return response.json().catch(() => ({}));
    };
    let busy = false;
    const tick = async (): Promise<void> => {
      if (busy || !(globalThis as typeof globalThis & { __backendPort?: number }).__backendPort) return;
      busy = true;
      try {
        for (const handoff of takeHandoffs(stateDir)) {
          try {
            const id = await openImprovement(
              {
                backend: async (method, relative, body) => {
                  const response = await backend(method, relative, body);
                  // Created here, not by the interface: link its browser key the way `knowledge.observe` does.
                  if (method === 'POST' && relative === '/api/conversations')
                    this.knowledge.linkBrowserCaller(body, response);
                  return response;
                },
                prepare: (method, endpoint, body) => this.knowledge.prepare(method, endpoint, body),
                checkpoint: (conversationId) =>
                  this.checkpoints.create({
                    conversationId,
                    categoryId: HANDOFF_CATEGORY,
                    workspace: this.improvement.sourceRoot(),
                    release: this.pointedRelease(),
                  }),
                notify,
                root: this.root,
                locale,
              },
              handoff
            );
            console.log('[ImprovementHandoff] Started', id, 'from', handoff.from || 'another module');
          } catch (error) {
            console.warn('[ImprovementHandoff] Could not start a handed-over request:', error);
          }
        }
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => void tick(), 3000);
    timer.unref();
    return () => clearInterval(timer);
  }

  /** Reply reminders, topics (newest first) and the progress of the first mail scan, as the Messages page shows them. */
  inboxInsights(): InboxInsightsState {
    // Someone is looking: reminders of mail answered elsewhere are asked about now and leave the list by a push.
    void this.insights.recheck().catch(() => {});
    return this.insights.state();
  }

  /** Calls `listener` whenever reminders, topics or the scan's progress change; returns the unsubscribe function. */
  onInboxInsights(listener: (state: InboxInsightsState) => void): () => void {
    return this.insights.onChange(listener);
  }

  /**
   * Calls `listener` with the reminders that are due to be announced again (every four hours while unanswered);
   * returns the unsubscribe function. Showing the notification is the listener's job.
   */
  onInboxReminderDue(listener: (due: InboxReminder[]) => void): () => void {
    return this.insights.onDue(listener);
  }

  /** Auto's decision for one message, with the login that has room for it. */
  async autoRoute(request: AutoRouteRequest): Promise<AutoDecision> {
    return this.logins.place(request, await this.router.autoRoute(request, () => this.logins.usage()));
  }

  /** Keeps the usage of every CLI login up to date, so the usage page and the desk assistant show it at once. */
  startUsage(): () => void {
    return this.usage.start(() => this.accounts.list());
  }

  /** Every few minutes, files emails that agents read in any conversation into shared memory. */
  startMailMemory(): () => void {
    const scan = async (): Promise<void> => {
      const keys = this.mailMemory.scanAgentReads(this.knowledge.database, await this.inbox.mailboxIds());
      for (const key of keys) this.mailMemory.enqueue(key);
    };
    const tick = (): void => void scan().catch(() => {});
    const timer = setInterval(tick, 5 * 60_000);
    timer.unref();
    const first = setTimeout(tick, 120_000);
    first.unref();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }
}
