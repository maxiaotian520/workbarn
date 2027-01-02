/** Fixed upstreams plus `watch-*` third-party projects the user chose to follow from discoveries. */
export type UpstreamId = 'workbarn' | 'workbarncore' | 'cloudcli' | `watch-${string}`;
export type FeatureDecision = 'pending' | 'accept' | 'reject' | 'defer';
export type FeatureKind = 'addition' | 'performance' | 'fix' | 'replacement' | 'unknown';
export type UpdateFeature = {
  origin?: 'self';
  requestId?: string;
  implementationEngine?: 'claude' | 'codex';
  implementationModel?: string;
  implementationEffort?: string;
  id: string;
  source: UpstreamId;
  commit: string;
  title: string;
  url: string;
  detail: string;
  kind: FeatureKind;
  decision: FeatureDecision;
  replaces: string[];
  risks: string[];
  plan: string;
  tests: string[];
  analysed: boolean;
  replacementApproved: boolean;
  appliedIn?: string;
};
export type UpstreamState = {
  id: UpstreamId;
  repository: string;
  baseline: string;
  observed: string;
  latest: string;
  ahead: number;
  error: string | null;
  release: string | null;
  /** Followed third-party project: ideas are reimplemented independently, never copied. */
  reference?: boolean;
  license?: string | null;
};
export type DiscoveryCategory = 'desktop' | 'multi-agent' | 'memory';
/** A related open-source project found by the weekly discovery scan. Text fields are untrusted. */
export type Discovery = {
  repository: string;
  url: string;
  description: string;
  stars: number;
  previousStars: number | null;
  language: string | null;
  license: string | null;
  topics: string[];
  categories: DiscoveryCategory[];
  pushedAt: string;
  firstSeen: string;
  lastSeen: string;
  status: 'new' | 'followed' | 'ignored';
  summary?: string;
  relevance?: 'high' | 'medium' | 'low';
  reason?: string;
};
/** Official Claude Code / Codex CLI release notes collected weekly. */
export type OfficialRelease = {
  repository: string;
  tag: string;
  name: string;
  url: string;
  publishedAt: string;
  notes: string;
  summary?: string;
};
export type UpdateSettings = {
  enabled: boolean;
  weekday: number;
  time: string;
  timezone: string;
  engine: 'codex' | 'claude';
  analyseAutomatically: boolean;
  codexModel?: string;
};
export type UpdateRun = {
  id: string;
  status: 'preparing' | 'validating' | 'ready' | 'failed' | 'active' | 'rolledBack' | 'superseded';
  featureIds: string[];
  inheritedFeatureIds?: string[];
  approvedReplacements: string[];
  workspace: string;
  release: string | null;
  report: string;
  createdAt: string;
  error: string | null;
  changedFiles: string[];
  approvalDigest?: string;
  seal?: string;
  backup?: string;
};
export type PlatformState = {
  revision: number;
  settings: UpdateSettings;
  sources: UpstreamState[];
  features: UpdateFeature[];
  runs: UpdateRun[];
  lastCheck: string | null;
  nextCheck: string;
  busy: string | null;
  busySince?: number;
  progress: string;
  scheduler: { installed: boolean; error: string | null };
  currentRelease: string | null;
  previousRelease: string | null;
  discoveries?: Discovery[];
  officialReleases?: OfficialRelease[];
  discovery?: { lastCheck: string | null; error: string | null };
};
export type NativeSession = {
  id: string;
  engine: 'claude' | 'codex';
  workspace: string;
  title: string;
  date: string;
  path: string;
};
export type WorkspaceView = {
  root: string;
  files: { name: string; directory: boolean }[];
  git: string;
  sessions: NativeSession[];
};
/** An update that waits for the next start of Workbarn, or the last one that could not be finished. */
export type PendingUpdate = { state: 'ready' | 'failed'; runId: string; title: string; error?: string };
export type PlatformAction =
  | 'fleetSnapshot'
  | 'fleetRequestOp'
  | 'fleetApprove'
  | 'fleetReject'
  | 'fleetDisconnectAll'
  | 'fleetGenerateInstaller'
  | 'fleetOpenInstaller'
  | 'fleetRenameDevice'
  | 'fleetSetDeviceEmail'
  | 'fleetRemoveDevice'
  | 'fleetSetPaused'
  | 'fleetDeviceOps'
  | 'fleetGetSettings'
  | 'fleetSetSettings'
  | 'fleetResetSettings'
  | 'fleetAgentUpdateInfo'
  | 'fleetUpdateAgent'
  | 'fleetResumeAutoUpdate'
  | 'fleetEndMaintWindow'
  | 'fleetOpImage'
  | 'appsList'
  | 'appInstall'
  | 'appRemove'
  | 'appHealth'
  | 'appStart'
  | 'appImportMemory'
  | 'appChatContext'
  | 'appChatHandovers'
  | 'appChatHandoverDone'
  | 'appShow'
  /** Workbarn's in-app browser: `{ op, … }`, see `process/services/workbarn/workspace/browser`. */
  | 'browser'
  | 'appBounds'
  | 'appHide'
  | 'appReload'
  | 'appExternal'
  | 'status'
  | 'pendingUpdate'
  | 'nativeSetup'
  | 'check'
  | 'analyse'
  | 'decide'
  | 'settings'
  | 'prepare'
  | 'activate'
  | 'rollback'
  | 'restart'
  | 'workspace'
  | 'readFile'
  | 'command'
  | 'resume'
  | 'chooseWorkspace'
  | 'saveFileAs'
  | 'projectCreate'
  | 'projectHide'
  | 'projectMembers'
  | 'projectPrivate'
  | 'projectCode'
  | 'knowledgePrepare'
  | 'knowledgeObserve'
  | 'knowledgeStatus'
  | 'memoryEngineStatus'
  | 'memorySettings'
  | 'memoryProcess'
  | 'memoryDetails'
  | 'memoryView'
  | 'memorySave'
  | 'memoryEdit'
  | 'memoryPreferences'
  | 'memoryRecords'
  | 'memoryRecord'
  | 'improvementList'
  | 'improvementCreate'
  | 'improvementResume'
  | 'improvementInfo'
  | 'improvementCategories'
  | 'improvementCategoryAdd'
  | 'improvementCheckpoint'
  | 'improvementRevertPreview'
  | 'improvementRevert'
  | 'maintenanceStatus'
  | 'maintenanceRun'
  | 'maintenanceLink'
  | 'maintenanceRecheck'
  | 'cliStatus'
  | 'cliDefaults'
  | 'cliCheck'
  | 'cliSettings'
  | 'usageStatus'
  | 'inboxStatus'
  | 'inboxRefresh'
  | 'inboxSeen'
  | 'inboxAdRule'
  | 'inboxAction'
  | 'inboxReconnect'
  | 'inboxAddAccount'
  | 'openUiSettings'
  | 'openUiSettingsSet'
  | 'inboxRead'
  | 'inboxWhatsAppFile'
  | 'inboxDraft'
  | 'inboxSend'
  | 'inboxInsights'
  | 'inboxTopic'
  | 'inboxReminderDismiss'
  | 'inboxBackfill'
  | 'deskAssistantState'
  | 'deskAssistantOpen'
  | 'deskAssistantWindow'
  | 'deskAssistantSend'
  | 'phoneRemote'
  /** The Intelligence module: `{ op, … }`, see `common/types/intelligence`. */
  | 'intelligence'
  | 'screenAskStart'
  | 'screenAskShot'
  | 'screenAskReady'
  | 'screenAskCancel'
  | 'screenAskSubmit'
  | 'screenAskCopy'
  | 'screenAskSave'
  | 'screenAskTicket'
  | 'screenAskAnswerWindow'
  | 'screenAskSettings'
  | 'screenAskSettingsSet'
  | 'accountPrepare'
  | 'accountLogin'
  | 'accountRemove'
  | 'accountUsage'
  | 'speechStatus'
  | 'speechSettings'
  | 'speechInstall'
  | 'speechTranscribe'
  | 'speechWarmup'
  | 'speechMicHold'
  | 'speechMicKeep'
  | 'speechMicRelease'
  | 'discoveryDecide'
  | 'routePrepare'
  | 'routeTeamEvent'
  | 'routingStatus'
  | 'routingSettings'
  | 'autoRoute'
  | 'autoSignal'
  | 'autoAdopt'
  /** The recorded turn settings of one conversation (`{ conversationId }` → `TurnSetting[]`, oldest first). */
  | 'turnSettings'
  /** Records the settings a turn started with (`{ conversationId, entry: TurnSetting }`). */
  | 'turnSettingsNote'
  | 'busySend'
  | 'backgroundSurvivors'
  | 'backgroundStopSurvivors'
  | 'autoStopAll'
  | 'libraryScan'
  | 'libraryRead'
  | 'librarySave'
  | 'libraryReveal'
  | 'taskStatus'
  | 'taskStop'
  /** Auto agent phase 2: the background worker tasks of one conversation (`{ rootId }` → `AutoTasksView`). */
  | 'autoTasks'
  /**
   * Auto agent phase 2: the user's answer to a task waiting for them (`{ id, decision: 'allow' | 'decline' }` →
   * the merge result for `allow`, the task view for `decline`).
   */
  | 'autoTaskDecision';

/**
 * The agents Auto shares work between: a message, or a background worker task. `antigravity` is Google's CLI that
 * serves Gemini; its id is the backend id, so a decision can name the agent directly.
 */
export type AutoMainBrand = 'claude' | 'codex' | 'antigravity';
/**
 * `cursor` is Grok, run by Cursor's CLI. It only takes small background chores another agent hands out
 * (user decision 2026-12-24): it never answers the user's own messages and never writes project code.
 */
export type AutoBrand = AutoMainBrand | 'cursor';
export const AUTO_MAIN_BRANDS: readonly AutoMainBrand[] = ['claude', 'codex', 'antigravity'];
export const AUTO_BRANDS: readonly AutoBrand[] = [...AUTO_MAIN_BRANDS, 'cursor'];
const AUTO_BRAND_LABELS: Record<string, string> = { antigravity: 'Gemini', cursor: 'Grok' };
/** The name the user knows a brand by. */
export const autoBrandLabel = (brand: string): string => AUTO_BRAND_LABELS[brand] ?? brand;
/**
 * State of one background worker task: waiting to start, working, its answer is in, it failed or was stopped,
 * its changes wait for the user's confirmation before merging, its changes were merged into the project, or the
 * user decided not to merge them.
 */
export type AutoTaskState =
  | 'queued'
  | 'running'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'waiting_user'
  | 'merged'
  | 'declined';
/**
 * Why a change of a code task is not merged on its own: business data, ERP, database migrations, deleted folders
 * (the user decides), security, permissions, concurrency, a large change, or no test or check could run (another
 * brand reviews it first).
 */
export type AutoRiskReason =
  | 'business_data'
  | 'erp'
  | 'database_migration'
  | 'folder_deleted'
  | 'security'
  | 'permissions'
  | 'concurrency'
  | 'large_change'
  | 'untested';
/**
 * What a `waiting_user` task waits for: the user's OK for a change that is never merged on its own (`needs_user`),
 * or for a change the cross-brand review asked to change (`review_changes`, with the review's findings).
 */
export type AutoPendingView = {
  kind: 'needs_user' | 'review_changes';
  reasons: AutoRiskReason[];
  findings?: string;
};
/** Why a queued task has not started: a dependency, free memory, the brand's usage quota, or all workers busy. */
export type AutoWaitReason = 'dependency' | 'memory' | 'quota' | 'capacity';
/** One worker task as the progress card in the dispatcher's conversation shows it. */
export type AutoTaskView = {
  id: string;
  title: string;
  brand: AutoBrand;
  /** Empty after a switch to the fallback brand (it runs on that brand's default model). */
  model: string;
  effort?: string;
  /** The brand the task was dispatched to before it ran out of usage. */
  switchedFrom?: AutoBrand;
  /** Started for a message the user sent while the agent was busy (run in parallel). */
  startedBy?: 'user';
  kind: 'code' | 'other';
  state: AutoTaskState;
  waitReason?: AutoWaitReason;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  /** The worker's final answer (shortened). */
  result?: string;
  error?: string;
  /** Only while `waiting_user`: what the user's "Allow merge" / "Don't merge" decides. */
  pending?: AutoPendingView;
  /** The last merge attempt. */
  merge?: { status: string; message: string };
  /** A cross-brand review task: the task whose change it reviews. */
  reviewOf?: string;
};
/** The worker tasks dispatched from one conversation (its root id when the agent was switched). */
export type AutoTasksView = { rootId: string; tasks: AutoTaskView[] };

/** A conversation's task as the follow-up (任务管家) sees it; shown beside the send box. */
export type TaskStatus = {
  state: 'running' | 'waiting_user' | 'waiting_restart' | 'waiting_later' | 'done' | 'closed' | 'stopped';
  autoContinues: number;
  maxAutoContinues: number;
  resumeAt?: number;
  closing?: boolean;
} | null;

/** What a library entry is: an instruction file, a remembered note, or a skill. */
export type LibraryKind = 'rule' | 'memory' | 'skill';
/** Which tool reads the entry. */
export type LibraryOwner = 'claude' | 'codex' | 'workbarn';
/**
 * How the entry came to exist: written by the user as configuration, accumulated inside a project, imported from a
 * plugin or another source, learned automatically by an agent, or shipped with the tool.
 */
export type LibraryOrigin = 'configured' | 'project' | 'imported' | 'learned' | 'builtin';
/** One rule, memory or skill file found on this computer (see the library page in Settings). */
export type LibraryItem = {
  /** Stable id derived from the file path; read and save requests name entries by it. */
  id: string;
  kind: LibraryKind;
  name: string;
  description?: string;
  owner: LibraryOwner;
  origin: LibraryOrigin;
  /** Project name the entry applies to; absent for global entries. */
  project?: string;
  /** Finer grouping inside its origin, e.g. the plugin that ships a skill. */
  group?: string;
  path: string;
  size: number;
  modifiedAt: string;
  editable: boolean;
  /** A plugin skill whose plugin is turned off in the CLI. */
  disabled?: boolean;
};
export type LibraryCatalog = { items: LibraryItem[]; scannedAt: string };
export type LibraryFile = { item: LibraryItem; text: string; hash: string; truncated: boolean };

/** Settings of the central allocator ("brain") that picks model and effort for every task. */
export type RoutingSettings = {
  enabled: boolean;
  /** The brain itself runs on Claude Code CLI; `opus` is the CLI alias of the newest Opus (Opus 5.5). */
  model: string;
  effort: 'low' | 'medium' | 'high';
  timeoutSeconds: number;
};
export const DEFAULT_ROUTING_SETTINGS: RoutingSettings = {
  enabled: true,
  model: 'opus',
  effort: 'medium',
  timeoutSeconds: 45,
};
export type RoutingComplexity = 'trivial' | 'simple' | 'moderate' | 'complex' | 'critical';
/** Where a task comes from; the brain weighs coordination, implementation and routine work differently. */
export type RoutingKind = 'chat' | 'team-lead' | 'team-member' | 'improvement' | 'upgrade' | 'routine' | 'auto';
export type RoutingDecision = {
  at: string;
  kind: RoutingKind;
  engine: string;
  /** Short task label (first characters of the request or the routine job name). */
  task: string;
  model?: string;
  effort?: string;
  previousModel?: string;
  previousEffort?: string;
  complexity?: RoutingComplexity;
  reason: string;
  /**
   * `brain` = live decision, `cache` = reused routine decision, `fallback` = brain unavailable, nothing changed,
   * `rule` = an Auto agent rule decided without the brain.
   */
  source: 'brain' | 'cache' | 'fallback' | 'rule';
  durationMs: number;
  /** Auto agent only: the conversation (thread root) the message belongs to. */
  rootId?: string;
  /** Auto agent only: the backend chosen for the message. */
  backend?: string;
  /** Auto agent only: the rule that decided without the brain (null: the brain decided). */
  ruleHit?: AutoRuleHit | null;
  /** Auto agent only: how long the decision kept the message waiting. */
  latencyMs?: number;
  /** Auto agent only: what the user did after the answer (re-asked, edited and re-ran, stopped). */
  signals?: AutoSignal[];
  /** Auto agent `progress` rule only: the model and effort the next ordinary message switches back to. */
  returnTo?: { model?: string; effort?: string };
};
/**
 * Why the Auto agent decided without asking the brain: `image` (attachment or drawing request → Codex), `followUp`
 * (short follow-up, keep the agent), `quota` (the current CLI used ≥ 90% of its usage), `short` (short message, keep),
 * `fallback` (the brain timed out or failed, keep), `progress` (a short "is it done?" question: standard model, low
 * effort; the next ordinary message switches back).
 */
export type AutoRuleHit = 'image' | 'followUp' | 'quota' | 'short' | 'fallback' | 'progress';
/** Outcome signals the renderer reports for the latest Auto decision of a conversation. */
export type AutoSignal = 'reask' | 'edit' | 'stop';
export const AUTO_SIGNALS: readonly AutoSignal[] = ['reask', 'edit', 'stop'];
/** What the renderer asks before a message of an Auto conversation is sent. */
export type AutoRouteRequest = {
  rootId: string;
  /** The backend answering now (`claude`, `codex`, or another ACP agent). */
  backend: string;
  /** The agent (CLI login) answering now, when known: Claude Code and Codex may have several logins. */
  agentId?: string;
  model?: string;
  effort?: string;
  text: string;
  hasImage: boolean;
  /** A video or audio file is attached (Gemini watches and listens; the other brands cannot hear it). */
  hasMedia?: boolean;
};
/** The Auto agent's choice for one message. `backend` is the current one when nothing changes. */
export type AutoDecision = {
  backend: string;
  /** Which login of that CLI answers; undefined: the one answering now, or the CLI's normal login. */
  agentId?: string;
  /** Undefined: keep the current (or the agent's default) model. */
  model?: string;
  effort?: string;
  reason: string;
  ruleHit: AutoRuleHit | null;
  latencyMs: number;
  /** A big job: the chosen agent acts as dispatcher and splits it into parallel workers (auto_dispatch). */
  parallel?: boolean;
};
/**
 * The model and effort one turn of a conversation started with, recorded when the turn starts so the activity and
 * sub-agent rows can show them later (the conversation's stored `current_model_id` is not kept up to date by manual
 * switches). `source`: `agent` = the values the running agent itself reported, `stored` = the conversation's stored
 * settings (used when the agent's own values were not loaded).
 */
export type TurnSetting = {
  /** Turn start, ms since epoch. */
  at: number;
  backend?: string;
  model?: string;
  modelLabel?: string;
  effort?: string;
  effortLabel?: string;
  source: 'agent' | 'stored';
  /** What Auto chose for this turn, when it did; compared with the values the turn actually started with. */
  auto?: { backend: string; model?: string; effort?: string; reason: string };
};
export type RoutingState = { settings: RoutingSettings; decisions: RoutingDecision[] };
/** What the renderer may show after a session was routed. */
export type RoutedSend = { model?: string; modelLabel?: string; effort?: string; reason: string } | null;

/**
 * Offline models offered for local dictation: Qwen3-ASR on speech.cpp (`-q8`, default since 2026-12-21: the same
 * models, about ten times faster), Qwen3-ASR on PyTorch (kept as the fallback) and the faster-whisper names.
 */
export const LOCAL_SPEECH_MODELS = [
  'qwen3-asr-1.7b-q8',
  'qwen3-asr-0.6b-q8',
  'qwen3-asr-0.6b',
  'large-v3-turbo',
  'large-v3',
  'medium',
  'small',
] as const;
/** Models that run on speech.cpp (Vulkan). */
export const FAST_SPEECH_MODELS: readonly string[] = ['qwen3-asr-1.7b-q8', 'qwen3-asr-0.6b-q8'];
/** Models that run on the Qwen3-ASR runtime (PyTorch) instead of faster-whisper. */
export const QWEN_SPEECH_MODELS: readonly string[] = ['qwen3-asr-0.6b'];
export const LOCAL_SPEECH_LANGUAGES = ['zh', 'en', 'auto'] as const;
export type LocalSpeechModel = (typeof LOCAL_SPEECH_MODELS)[number];
export type LocalSpeechLanguage = (typeof LOCAL_SPEECH_LANGUAGES)[number];
/** Workbarn-owned dictation engine state, persisted in data/speech/state.json. */
export type LocalSpeechState = {
  /** `local` = offline recognition on this PC (default); `cloud` = the existing OpenAI/Deepgram settings. */
  engine: 'local' | 'cloud';
  model: LocalSpeechModel;
  language: LocalSpeechLanguage;
  installed: boolean;
  installing: boolean;
  /** Current install step while `installing`; empty otherwise. */
  progress: '' | 'environment' | 'packages' | 'model';
  error: string | null;
  device: 'cuda' | 'cpu' | null;
  /** Words the recognizer should spell as written (product names, people, projects): one per line or comma. */
  vocabulary: string;
};
export type LocalSpeechResult = { text: string; language?: string; model: string; device?: string };

export type CliEngine = 'claude' | 'codex';
/** The variable that moves each CLI's whole config (login, settings, history) into another folder. */
export const CLI_ACCOUNT_ENV: Record<CliEngine, string> = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };
/** How the CLIs word "this account ran out of usage" (e.g. "You've hit your weekly limit · resets …"). */
export const QUOTA_TEXT =
  /usage limit|rate limit|rate_limit|hit your (?:[\w-]+ )?limit|(?:weekly|daily|session|5-hour) limit|limit reached|quota|\b429\b/i;
/**
 * Whether a whole reply is only a CLI's out-of-usage notice. Such notices are one short line; longer replies that
 * merely talk about limits (an API's rate limit, say) are real answers.
 */
export const isQuotaReply = (reply: string): boolean => {
  const text = reply.trim();
  return text.length > 0 && text.length <= 300 && QUOTA_TEXT.test(text);
};
/** How the CLIs word "this account is signed out" (e.g. "OAuth session expired. Please run /login"). */
export const LOGIN_TEXT =
  /oauth (?:session|token)[^.\n]{0,20}expired|session (?:has )?expired|token (?:has )?expired|(?:please )?run \/login|not (?:logged|signed) in|(?:log|sign) ?in again|re-?authenticate|authentication (?:failed|error|required)|invalid (?:api key|x-api-key|credentials|bearer token)|\b401 unauthori[sz]ed|^unauthori[sz]ed|登录(?:已)?(?:过期|失效)|请重新登录|需要重新登录/i;
/** Whether a whole reply is only a CLI's signed-out notice (short, like the quota notice). */
export const isLoginReply = (reply: string): boolean => {
  const text = reply.trim();
  return text.length > 0 && text.length <= 300 && LOGIN_TEXT.test(text);
};
export type CliModel = { id: string; label: string; efforts: string[] };
export type CliUpdateRecord = {
  at: string;
  trigger: 'startup' | 'schedule' | 'manual';
  from: string | null;
  to: string | null;
  ok: boolean;
  error?: string;
};
export type CliTargetState = {
  engine: CliEngine;
  path: string;
  current: string | null;
  latest: string | null;
  models: CliModel[];
  status: 'unknown' | 'current' | 'available' | 'updated' | 'failed';
  error: string | null;
  checkedAt: string | null;
  history: CliUpdateRecord[];
  /** Models the last check that found any had and the check before did not (by name), and when that was. */
  newModels?: CliModel[];
  newModelsAt?: string;
};
/** Workbarn-owned record of the CLIs it launches; persisted in data/platform/cli-updates.json. */
export type CliUpdateState = {
  autoUpdate: boolean;
  running: boolean;
  lastCheck: string | null;
  nextCheck: string | null;
  targets: Record<CliEngine, CliTargetState>;
};
/**
 * One usage-limit window as reported by the CLI itself.
 * `kind` lets the renderer translate known windows; `label` is the CLI's own text for anything else.
 */
export type CliUsageWindow = {
  kind: 'session' | 'week' | 'weekModel' | 'window';
  label: string;
  /** Model family for `weekModel`, e.g. "Fable". */
  model?: string;
  /** Window length in minutes when the CLI reports it (Codex). */
  minutes?: number;
  usedPercent: number;
  /** ISO time when the CLI reports a timestamp, otherwise the CLI's own reset text. */
  resetsAt: string | null;
  resetsText?: string;
};
/** CLIs shown on the usage page; Gemini and Cursor are read-only there (no updates or extra accounts). */
export type UsageEngine = CliEngine | 'gemini' | 'cursor';
/** Account and usage of one logged-in CLI. Never carries tokens or account ids. */
export type CliUsage = {
  engine: UsageEngine;
  loggedIn: boolean;
  email: string | null;
  plan: string | null;
  /** How the CLI is signed in, e.g. "claude.ai" or "chatgpt". */
  method: string | null;
  organization: string | null;
  windows: CliUsageWindow[];
  credits: { balance: string; unlimited: boolean } | null;
  error: string | null;
  checkedAt: string;
  /** The CLI only shows its limits inside its own interactive session (Gemini's `/stats`). */
  limitsInteractiveOnly?: boolean;
  /** The CLI's current default model, when it reports one (Cursor). */
  model?: string | null;
  /** The CLI reports no limits at all; they are only shown on this website (Cursor: `cursor.com`). */
  limitsOnWeb?: string;
};
export type CliUsageState = Record<CliEngine, CliUsage> & {
  gemini?: CliUsage;
  cursor?: CliUsage;
  /** The extra logins of Claude Code and Codex, by their config folder, as last read. */
  accounts?: Array<{ engine: CliEngine; dir: string; usage: CliUsage }>;
};
/** A source Workbarn reads for the Messages page: one of its own Gmail, Outlook (+Teams) or WhatsApp connections. */
export type InboxProvider = 'gmail' | 'outlook' | 'teams' | 'whatsapp';
/** A mailbox the user can add on the Messages page: a work or school Microsoft account, a personal one, or Gmail. */
export type InboxAccountKind = 'outlook-work' | 'outlook-personal' | 'gmail';
/** Transient gateway/service errors that are safe to retry for inbox listing, including nested MCP error text. */
export const isInboxServiceUnavailable = (error: string | null): boolean =>
  /\b(?:502|503|504)\b|Bad Gateway|Service Unavailable|Gateway Timeout/i.test(error ?? '');
/** What the user can do to a row of the Messages list. */
export type InboxAction = 'read' | 'unread' | 'star' | 'unstar' | 'flag' | 'unflag' | 'archive' | 'delete';
export type InboxAccount = {
  /** The MCP connection name, e.g. "gmail-personal". */
  id: string;
  provider: InboxProvider;
  email: string;
  checkedAt: string | null;
  error: string | null;
};
/** Inbox headers only: the body is never fetched or stored. A Teams chat is one row showing its newest message. */
export type InboxMessage = {
  /** `${accountId}:${messageId}` (a Teams chat: `${accountId}:${chatId}`) */
  key: string;
  /** Teams: id of the newest message, so a new message in the same chat counts as new. */
  version?: string;
  accountId: string;
  provider: InboxProvider;
  from: string;
  subject: string;
  preview: string;
  receivedAt: string;
  unread: boolean;
  /** Chats: the newest message is the user's own, so it is never announced or counted as new. */
  fromMe?: boolean;
  /** Advertising or bulk mail: Gmail's Promotions / Social tabs, Outlook's "Other" inbox or a List-Unsubscribe header. */
  isAd: boolean;
  /** Opens the message in the provider's web mail. */
  link: string | null;
  starred?: boolean;
  /** Marked for follow-up. */
  flagged?: boolean;
  /** Rule-based class: advertising, routine notices (orders, bills, system mail) or everything else. Absent = 'main'. */
  category?: InboxCategory;
  /** The topic this mail was filed under, once it has been processed. */
  topicId?: string;
  /** The other side is waiting for the user's reply (an open reminder exists for this row). */
  awaitingReply?: boolean;
};
export type InboxCategory = 'ad' | 'routine' | 'main';
/** A topic: related mails of one mailbox (also across different subjects) with a chronological record. */
export type InboxTopicSummary = {
  id: string;
  accountId: string;
  title: string;
  /** Where things stand, in one line, taken from the newest mail. */
  status: string;
  mailCount: number;
  firstAt: string;
  lastAt: string;
  /** `lastAt` plus one year; the record is deleted after this. */
  expiresAt: string;
  /** Keys of rows of this topic that are still in the Messages list. */
  messageKeys: string[];
};
export type InboxTopicEvent = { at: string; who: string; what: string; sourceId: string };
/** The record of one topic: only what the mails say, oldest first; no inference. */
export type InboxTopicDetail = InboxTopicSummary & {
  timeline: InboxTopicEvent[];
  /** Questions and requests the mails leave open, as written. */
  openItems: string[];
  people: string[];
  updatedAt: string;
};
/** A message the user has not replied to although the other side expects a reply. */
export type InboxReminder = {
  id: string;
  /** `InboxMessage.key` of the row (a chat: the chat row). */
  key: string;
  provider: InboxProvider;
  accountId: string;
  from: string;
  /** Mail subject or chat name. */
  subject: string;
  /** Why a reply is expected, quoted or paraphrased from the message; empty for chats. */
  reason: string;
  topicId?: string;
  /** When the message that awaits a reply arrived. */
  since: string;
  lastRemindedAt: string | null;
  /** Reminders repeat every 4 hours until the user replies or dismisses. */
  nextRemindAt: string;
};
export type InboxBackfillState = {
  running: boolean;
  paused: boolean;
  /** Start of the scanned period (ISO date); the first scan covers the last half year. */
  from: string | null;
  total: number;
  done: number;
  error: string | null;
};
export type InboxInsightsState = {
  reminders: InboxReminder[];
  topics: InboxTopicSummary[];
  backfill: InboxBackfillState;
};
/** One line of the desk assistant's project panel: a conversation that needs attention or is busy. */
export type DeskTaskItem = {
  conversationId: string;
  title: string;
  /** Project (workspace) name, or empty. */
  project: string;
  state: 'running' | 'waiting_user' | 'done';
  /** When it entered this state (ms). */
  since: number;
  /** Last line of the agent's answer, shortened; empty while running. */
  snippet: string;
};
export type DeskAssistantState = {
  tasks: DeskTaskItem[];
  reminders: InboxReminder[];
  /** Unread, non-ad messages. */
  unreadCount: number;
  /**
   * The newest unread messages that matter (not ads, not routine notices), newest first, at most a handful.
   * Messages that already have a reminder are left out: they are in `reminders`.
   */
  unread?: InboxMessage[];
  /** Progress of the first scan of the mailboxes (see `InboxInsightsState.backfill`). */
  backfill?: InboxBackfillState;
  /**
   * The conversation shown in the desk assistant's conversation window (also while that window is hidden together
   * with the panel); absent when none is open.
   */
  openConversationId?: string;
};
/** Where the main window should go when an item of the desk assistant is double-clicked. */
export type DeskOpenTarget =
  | { kind: 'conversation'; conversationId: string }
  | { kind: 'message'; key: string }
  | { kind: 'inbox' }
  | { kind: 'home' }
  /** The detail page of a scheduled task. */
  | { kind: 'cron'; jobId: string }
  /** The page of an application of the application library. */
  | { kind: 'app'; appId: string }
  /** The page that starts a new conversation. */
  | { kind: 'newConversation' };
/** One message opened for reading: plain-text body, fetched on demand and not stored. */
export type InboxMessageDetail = {
  key: string;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  receivedAt: string;
  body: string;
  /** The connector cut the body short. */
  truncated: boolean;
  /**
   * The formatted (HTML) body for display, with inline images as data URIs; absent for plain-text mail or when it could
   * not be fetched. Untrusted: the reader sanitises it and shows it in a sandbox.
   */
  html?: string;
};
/** A reply saved as a draft in the mailbox (nothing is sent). */
export type InboxDraft = { draftId: string };
/** Result of sending a draft; `sent: false` when the user said No in the confirmation dialog or sending failed. */
export type InboxSendResult = { sent: boolean; message: string };
export type InboxState = {
  accounts: InboxAccount[];
  /** Newest first, all mailboxes merged. */
  messages: InboxMessage[];
  /** Non-ad messages that arrived since the Messages page was last opened. */
  newCount: number;
  /** Unread messages that are neither ads nor routine notices (the sidebar badge; the same number as the inbox tab). */
  unreadCount: number;
  /** When the Messages page was last opened; newer messages are "new". */
  seenAt: string | null;
  checking: boolean;
};
export type PlatformApi = {
  request: (action: PlatformAction, payload?: Record<string, unknown>) => Promise<unknown>;
  /** Events of the in-app browser (tab lists, activity, notices); returns the unsubscribe function. */
  onBrowserEvent?: (listener: (event: unknown) => void) => () => void;
};
declare global {
  interface Window {
    workbarnAPI?: PlatformApi;
  }
}

/** An assistant chosen for a project. One member works alone; two or more form the project's team. */
export type ProjectMember = { assistantId: string; name: string; backend?: string; leader?: boolean };
export type KnowledgeProject = {
  id: string;
  name: string;
  workspace: string;
  relativeWorkspace: string;
  sidebar?: boolean;
  /** The first member (or the leader) is the default assistant for new conversations in the project. */
  members?: ProjectMember[];
  /** Private projects keep their memory to themselves; every other memory is shared across Workbarn. */
  private?: boolean;
  /** Opened in Code mode: every conversation here gets the Code-mode rules and the `coding` skill. */
  code?: boolean;
  createdAt: string;
};
export type MemoryStatus = 'active' | 'superseded' | 'disputed' | 'archived';
export type MemoryCategory = 'fact' | 'decision' | 'preference' | 'procedure' | 'task';
export type MemoryFact = {
  title: string;
  text: string;
  category: MemoryCategory;
  key: string;
  sourceIds: string[];
  supersedes: string[];
};
export type MemorySettings = { enabled: boolean; engine: 'claude' | 'codex'; model: string; maxCallsPerHour: number };
export type ProjectMemoryEntry = {
  id: string;
  title: string;
  text: string;
  kind: 'fact' | 'request' | 'result' | 'task' | 'mail' | 'mail-thread' | 'mail-topic' | 'contact';
  /** Memory scope the entry lives in (a project id or "mail"); set on results that span scopes. */
  scope?: string;
  /** Structured fields of a compressed email (see MailRecord); absent for other kinds. */
  mail?: Record<string, unknown>;
  conversationId?: string;
  messageId?: string;
  provider?: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  pinned: boolean;
  edited?: boolean;
  deleted?: boolean;
  status?: MemoryStatus;
  category?: MemoryCategory;
  semanticKey?: string;
  extracted?: boolean;
  sourceIds?: string[];
  supersedes?: string[];
  supersededBy?: string;
  verification?: 'user' | 'reported';
  sourceAt?: string;
  validFrom?: string;
  relevance?: number;
};
export type ProjectMemoryView = {
  project: KnowledgeProject;
  directory: string;
  revision: number;
  notes: string;
  notesHash: string;
  preferences: string;
  preferencesHash: string;
  entries: ProjectMemoryEntry[];
  total: number;
  offset: number;
  recordsDirectory: string;
  artifactsDirectory: string;
};
export type ExecutionSelection = { model?: string; effort?: string };

/** The model and effort a CLI uses on its own, from its settings file. */
export type CliDefault = { model?: string; effort?: string };
export type CliDefaults = Record<'claude' | 'codex', CliDefault>;

export const CLI_EFFORTS = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
} as const;

/** The efforts a brand takes. Gemini has none: its reasoning strength is part of the model id (`…-high`). */
export const autoEfforts = (brand: AutoBrand): readonly string[] =>
  brand === 'claude' || brand === 'codex' ? CLI_EFFORTS[brand] : [];

/** Fallback list for when `codex debug models` has not been read yet; the live runtime catalog takes precedence. */
export const CODEX_CLI_MODELS: ReadonlyArray<{ id: string; label: string; efforts: readonly string[] }> = [
  { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { id: 'gpt-6-astra', label: 'GPT-6-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { id: 'gpt-6-sol', label: 'GPT-6-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { id: 'gpt-6-luna', label: 'GPT-6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { id: 'gpt-5.6-terra', label: 'GPT-5.6-Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
];
/** What Codex runs on wherever the user picked nothing (user decision 2027-01-01). */
export const DEFAULT_CODEX_MODEL = 'gpt-6.3-astra';
export const DEFAULT_CODEX_EFFORT = 'high';

/** Validate explicit per-task CLI overrides without changing user-wide configuration. */
export function executionSelection(engine: 'claude' | 'codex', input: ExecutionSelection): ExecutionSelection {
  const model = input.model?.trim() || undefined;
  const effort = input.effort?.trim() || undefined;
  if (model && (model.length > 200 || model.startsWith('-') || [...model].some((char) => char.charCodeAt(0) < 32)))
    throw new Error('Invalid CLI model.');
  if (effort && !(CLI_EFFORTS[engine] as readonly string[]).includes(effort))
    throw new Error('Unsupported CLI effort.');
  return { model, effort };
}

export type ImprovementTask = ExecutionSelection & {
  id: string;
  request: string;
  engine: 'claude' | 'codex';
  status: 'queued' | 'planning' | 'review' | 'failed' | 'interrupted';
  createdAt: string;
  updatedAt: string;
  conversationId?: string;
  pid?: number;
  featureId?: string;
  title?: string;
  plan?: string;
  tests?: string[];
  replaces?: string[];
  risks?: string[];
  error?: string;
  buildStatus?: UpdateRun['status'];
  runId?: string;
  report?: string;
  candidate?: string;
};
/** Paths the improvement workbench shows and gives to its conversations. */
export type ImprovementInfo = {
  root: string;
  directory: string;
  /** The active source workspace changes go to; null when it cannot be resolved. */
  source: string | null;
  /** Platform long-term notes (scope `platform`). */
  notes: string;
};
/** A directory entry of the improvement workbench; built-in ones are translated by id. */
/** Id of the 「Workbarn 自身改进」 category in data saved before the rename (then 「PersonalAI 自身改进」). */
export const LEGACY_WORKBARN_CATEGORY = 'personalai';
export type ImprovementCategory = { id: string; name: string; builtin?: boolean; createdAt: string };
/** The source state an improvement conversation can be reverted to. */
export type ImprovementCheckpoint = {
  conversationId: string;
  categoryId: string;
  /** Commit under `refs/workbarn/checkpoints/<conversationId>`. */
  commit: string;
  workspace: string;
  /** The release running when the checkpoint was taken (from current-release.json). */
  release: string | null;
  createdAt: string;
  revertedAt?: string;
  /** Commit holding the files as they were just before the last revert. */
  beforeRevert?: string;
};
export type CheckpointChange = { path: string; status: 'added' | 'modified' | 'deleted' };
export type RevertPreview = {
  checkpoint: ImprovementCheckpoint | null;
  /** Changes since the checkpoint; reverting undoes each one. */
  changes: CheckpointChange[];
  /** Tree of the current files; a revert is refused when the files changed after this preview. */
  current: string | null;
  release: {
    current: string | null;
    previous: string | null;
    /** True when the release recorded at checkpoint time is the one `rollback` would select. */
    canSwitch: boolean;
    reason: 'same' | 'previous' | 'unavailable';
  };
};
export type RevertResult = { restored: number; deleted: number; beforeRevert: string };
export type MaintenanceStepId = 'models' | 'rules' | 'routing' | 'cleanup' | 'bugs';
export type MaintenanceStep = {
  id: MaintenanceStepId;
  status: 'pending' | 'running' | 'done' | 'failed';
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  /** Short facts such as "tsc: 3 errors"; never full logs. */
  notes?: string[];
};
export type MaintenanceFinding = {
  id: string;
  /** routing: model-allocation audit (daily reports rolled up weekly). */
  kind: 'models' | 'rules' | 'skills' | 'routing' | 'bug';
  severity: 'high' | 'medium' | 'low';
  title: string;
  detail: string;
  files?: string[];
  /** The conversation started from this finding with 「开对话修复」; it is re-checked when that task is done. */
  fix?: { conversationId: string; linkedAt: string; checkedAt?: string };
  /** The latest re-check that found it still open, and why. */
  check?: { at: string; reason: string };
};
/** A finding a re-check confirmed as fixed; it leaves the open list. */
export type ResolvedFinding = MaintenanceFinding & { resolvedAt: string; reason: string; via: 'fix' | 'refresh' };
export type AddedModel = { agent: string; id: string; label: string };
export type MaintenanceReport = {
  id: string;
  trigger: 'schedule' | 'manual';
  status: 'running' | 'done' | 'failed' | 'interrupted';
  startedAt: string;
  finishedAt?: string;
  steps: MaintenanceStep[];
  findings: MaintenanceFinding[];
  modelsAdded: AddedModel[];
  resolved?: ResolvedFinding[];
};
export type MaintenanceStatus = {
  running: boolean;
  /** Open findings are being re-checked (「刷新」 or a finished fix conversation). */
  rechecking?: boolean;
  last: MaintenanceReport | null;
  nextRun: string | null;
};
/**
 * Task follow-up (任务管家): every agent reply ends with a hidden status line such as `<!--task:done-->`, telling
 * Workbarn whether the task is finished, waits for the user, waits for a restart / a few minutes, or goes on.
 * The line is never shown in the chat.
 */
export type TaskMarker =
  | { state: 'done' }
  | { state: 'waiting_user' }
  | { state: 'waiting_restart' }
  | { state: 'waiting_later'; minutes: number }
  | { state: 'continue' };
const TASK_MARKER = /<!--\s*task:\s*(done|waiting_user|waiting_restart|waiting:\s*(\d{1,4})|continue)\s*-->/gi;

/** The last task status line in an agent reply, or null when the reply has none. */
export function parseTaskMarker(text: string): TaskMarker | null {
  let found: TaskMarker | null = null;
  for (const match of String(text || '').matchAll(TASK_MARKER)) {
    const word = match[1].toLowerCase();
    if (word === 'done' || word === 'waiting_user' || word === 'waiting_restart' || word === 'continue')
      found = { state: word };
    else found = { state: 'waiting_later', minutes: Math.min(Math.max(Number(match[2]) || 1, 1), 180) };
  }
  return found;
}

/**
 * Ask block (提问卡片): any agent can end a reply with a hidden `<!--ask {"questions":[…]} -->` block. Workbarn
 * shows it as a question card under that reply (options to click, a field to type or dictate into) and sends the
 * answer as the user's next message. The block stays in the stored reply, so the card comes back after a reload;
 * like the task status line it is never shown as text.
 */
export type AskBlockOption = { label: string; description?: string };
export type AskBlockQuestion = {
  question: string;
  header?: string;
  /** Empty: a question answered in the user's own words only. */
  options: AskBlockOption[];
  multiSelect: boolean;
};
export type AskBlock = { questions: AskBlockQuestion[] };

export const ASK_BLOCK_MAX_QUESTIONS = 4;
export const ASK_BLOCK_MAX_OPTIONS = 6;
const ASK_BLOCK_OPEN = /<!--\s*ask\b/gi;
/** The start of a comment that may become an ask block, at the very end of a reply still being written. */
const ASK_BLOCK_OPENING_TAIL = /<!--\s*(?:a(?:s)?)?$/i;

/** Where the JSON object starting at `from` ends (the index after its closing brace), or -1 when it is not complete. */
function jsonObjectEnd(text: string, from: number): number {
  let index = from;
  while (index < text.length && /\s/.test(text[index])) index += 1;
  if (text[index] !== '{') return -1;
  let depth = 0;
  let inString = false;
  for (; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === '\\') index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

/**
 * Every ask block in a reply. `json` is set when the block holds one complete JSON object (a label inside it may
 * contain `-->`); otherwise the block runs to the next `-->`, or to the end of a reply that is still being written.
 */
function askBlockSpans(text: string): Array<{ start: number; end: number; json?: string }> {
  const spans: Array<{ start: number; end: number; json?: string }> = [];
  let covered = 0;
  for (const match of text.matchAll(ASK_BLOCK_OPEN)) {
    const start = match.index ?? 0;
    if (start < covered) continue;
    const bodyStart = start + match[0].length;
    const objectEnd = jsonObjectEnd(text, bodyStart);
    const close = objectEnd < 0 ? null : /^\s*-->/.exec(text.slice(objectEnd));
    if (close) {
      covered = objectEnd + close[0].length;
      spans.push({ start, end: covered, json: text.slice(bodyStart, objectEnd) });
      continue;
    }
    const closeAt = text.indexOf('-->', bodyStart);
    covered = closeAt < 0 ? text.length : closeAt + 3;
    spans.push({ start, end: covered });
  }
  return spans;
}

const askText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function readAskOptions(value: unknown): AskBlockOption[] {
  if (!Array.isArray(value)) return [];
  const options: AskBlockOption[] = [];
  for (const item of value) {
    const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : undefined;
    const label = askText(row ? row.label : item);
    if (!label || options.some((option) => option.label === label)) continue;
    const description = askText(row?.description);
    options.push(description ? { label, description } : { label });
    if (options.length === ASK_BLOCK_MAX_OPTIONS) break;
  }
  return options;
}

function readAskQuestions(value: unknown): AskBlockQuestion[] {
  const list = value && typeof value === 'object' ? (value as Record<string, unknown>).questions : undefined;
  if (!Array.isArray(list)) return [];
  const questions: AskBlockQuestion[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const question = askText(row.question);
    if (!question) continue;
    const header = askText(row.header);
    questions.push({
      question,
      ...(header ? { header } : {}),
      options: readAskOptions(row.options),
      multiSelect: row.multiSelect === true || row.multi_select === true,
    });
    if (questions.length === ASK_BLOCK_MAX_QUESTIONS) break;
  }
  return questions;
}

/** The questions of the last well-formed ask block in an agent reply, or null. A malformed block is ignored. */
export function parseAskBlock(text: string): AskBlock | null {
  const source = String(text || '');
  if (!source.includes('<!--')) return null;
  const spans = askBlockSpans(source);
  for (let index = spans.length - 1; index >= 0; index -= 1) {
    const json = spans[index].json;
    if (!json) continue;
    try {
      const questions = readAskQuestions(JSON.parse(json));
      if (questions.length) return { questions };
    } catch {
      // Not JSON: the block is ignored (and still hidden).
    }
  }
  return null;
}

/** Reply text without its ask blocks, well-formed or not, including one that is still being written. */
export function stripAskBlock(text: string): string {
  if (!text.includes('<!--')) return text;
  let result = '';
  let from = 0;
  for (const span of askBlockSpans(text)) {
    result += text.slice(from, span.start);
    from = span.end;
  }
  return (result + text.slice(from)).replace(ASK_BLOCK_OPENING_TAIL, '');
}

/** Reply text without Workbarn's hidden parts: the task status lines and the ask block (not for the reader). */
export const stripTaskMarker = (text: string): string =>
  text.includes('<!--')
    ? stripAskBlock(text)
        .replace(TASK_MARKER, '')
        .replace(/\n{3,}$/, '\n')
        .trimEnd()
    : text;

export const WORKBARN_CONTEXT_START = '<!--workbarn-project-memory:v1-->';
export const WORKBARN_CONTEXT_END = '<!--/workbarn-project-memory:v1-->';
export function stripWorkbarnContext(text: string): string {
  if (text.startsWith(WORKBARN_CONTEXT_START)) {
    const end = text.indexOf(WORKBARN_CONTEXT_END);
    return end < 0 ? text : text.slice(end + WORKBARN_CONTEXT_END.length).replace(/^\n\n/, '');
  }
  // The block is appended as `\n\n<start>\n…\n<end>`, but the backend may add text after it
  // (e.g. `[Attached file: …]`), and recalled memories inside it can quote the markers.
  // Remove from the first appended start marker through the last end marker, keeping any tail.
  const start = text.indexOf('\n\n' + WORKBARN_CONTEXT_START + '\n');
  if (start < 0) return text;
  const end = text.lastIndexOf(WORKBARN_CONTEXT_END);
  return end > start ? text.slice(0, start) + text.slice(end + WORKBARN_CONTEXT_END.length) : text;
}
export function cleanWorkbarnMessages(value: unknown): unknown {
  if (typeof value === 'string') return stripWorkbarnContext(value);
  if (Array.isArray(value)) return value.map(cleanWorkbarnMessages);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cleanWorkbarnMessages(item)]));
  return value;
}

/** Local app registry entries link a project; no credentials or original source are copied. */
export type InstalledApp = {
  id: string;
  name: string;
  url: string;
  workspace: string;
  projectId: string;
  installedAt: string;
  microphone: boolean;
  launch?: AppLaunch;
  /** Start the service (with `launch`) in the background when Workbarn starts. */
  autoStart?: boolean;
  /** How the app's 「项目对话」 dock starts its conversations (optional; older entries have none). */
  chat?: AppChatSettings;
};
export type AppLaunch = { command: string; args: string[] };
/** Per-app chat settings kept in the registry entry. */
export type AppChatSettings = {
  /** Names of Workbarn MCP connections attached to every new conversation of the app. */
  mcp?: string[];
  /** Files under the app workspace whose text goes into the hidden context of the first message. */
  contextFiles?: string[];
  /** Standing instructions for conversations about this app. */
  instructions?: string;
  /** `auto`: the agent's own full-auto mode; `ask` (default): the agent asks before acting. */
  permission?: 'auto' | 'ask';
};
/** What the dock needs to start a conversation: resolved from the registry entry by the main process. */
export type AppChatContext = {
  mcp: string[];
  permission: 'auto' | 'ask';
  /** Hidden first-message context: the app, its instructions and its context files. */
  context: string;
  /** Context files that could not be read (missing, outside the workspace, too large). */
  missing: string[];
};

/**
 * A conversation handed over to an app's 「项目对话」 from somewhere else (e.g. a chat panel the app used to have):
 * the dock starts it as a normal dock conversation the next time it opens.
 */
export type AppChatHandover = {
  /** Names the handover; given back once its conversation exists. */
  key: string;
  /** The first message, shown as the user's own words (e.g. the earlier chat and a request to carry on). */
  request: string;
  /** The agent to continue with; the dock's first agent when it is not available. */
  engine?: 'claude' | 'codex';
  model?: string;
  effort?: string;
};

/** Splits a launch argument line on spaces; double quotes keep spaces inside one argument. */
export function parseLaunchArgs(text: string): string[] {
  const args: string[] = [];
  const pattern = /"([^"]*)"|(\S+)/g;
  for (const match of text.matchAll(pattern)) args.push(match[1] ?? match[2]);
  return args;
}

/** Inverse of parseLaunchArgs for editing: quotes arguments that contain spaces. */
export function formatLaunchArgs(args: string[]): string {
  return args.map((arg) => (arg === '' || /\s/.test(arg) ? `"${arg}"` : arg)).join(' ');
}
