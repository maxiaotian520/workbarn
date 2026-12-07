import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { MemoryStore } from './MemoryStore';
import { MemoryIntelligence } from './intelligence';
import { restoreHidden } from './intelligence/coexist';
import { archiveSnapshot, leaseHolder, processAlive, type WorkerLease } from './archive';
import { CodingLearner } from './coding/learner';
import { atomicWrite, object, readJson, safePath } from './io';
import { StateStore } from '../stateStore';
import { SelfImprovement } from '../improvement/SelfImprovement';
import { queueHandoff } from '../improvement/handoffs';
import fleetRules from '../fleet/tierRules.json';
import { fleetOpContent } from '../fleet/files/mcpImage';
import { AUTO_FINAL_STATES, autoTools, autoWaitMax, waitMet } from '../auto/tools';

const argument = (name: string): string => process.argv[process.argv.indexOf(name) + 1] || '';
const root = argument('--root'),
  data = argument('--data');
if (!path.isAbsolute(root) || !path.isAbsolute(data))
  throw new Error('Absolute platform and storage roots are required.');
const store = new MemoryStore(root, data);
const intelligence = new MemoryIntelligence(store);

async function archive(): Promise<void> {
  const lease = safePath(store.base, 'archive-worker.json');
  const nonce = randomUUID();
  const previous = readJson<WorkerLease>(lease, {});
  const holder = leaseHolder(previous, __filename, processAlive);
  if (holder === 'same') return;
  /** Every lease this worker writes names its file, so a later release can tell it is not the one running. */
  const stamp = (at: 'startedAt' | 'heartbeatAt'): void =>
    atomicWrite(lease, { pid: process.pid, nonce, worker: __filename, [at]: new Date().toISOString() });
  stamp('startedAt');
  if (holder === 'other' && previous.pid) {
    // A worker of another release survived the install (workers are detached). It leaves on its next round once
    // the lease carries another nonce, but it may write its own lease once more first, so ours is put back until
    // it is gone. A lease written by a third worker means that one took over instead.
    const deadline = Date.now() + 300_000;
    while (processAlive(previous.pid)) {
      if (Date.now() > deadline) {
        store.audit({ action: 'archive-takeover-timeout', pid: previous.pid, from: previous.worker || '' });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      const current = readJson<WorkerLease>(lease, {});
      if (current.nonce === nonce) continue;
      if (current.pid !== previous.pid) return;
      stamp('startedAt');
    }
    store.audit({ action: 'archive-takeover', from: previous.worker || 'a release without a named worker' });
  }
  // Code mode rule 2: reviews finished coding work into the `coding` skill (throttled inside to once a minute).
  const learner = new CodingLearner(store, argument('--database'));
  let busy = false;
  const once = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    if (readJson<{ nonce?: string }>(lease, {}).nonce !== nonce) {
      process.exit(0);
    }
    try {
      await archiveSnapshot(store, argument('--database'));
      if (process.env.WORKBARN_E2E_TEST !== '1') await intelligence.runOnce();
    } catch (error) {
      store.audit({ action: 'archive-error', error: (error as Error).message });
    }
    try {
      // Not awaited by the archive: a review takes minutes, and the loop must keep archiving meanwhile.
      if (process.env.WORKBARN_E2E_TEST !== '1')
        void learner
          .runOnce()
          .catch((error: unknown) =>
            store.audit({ action: 'coding-lessons-error', error: (error as Error)?.message || String(error) })
          );
    } finally {
      busy = false;
    }
    // Not when another worker has taken the lease meanwhile: this one leaves on its next round.
    if (readJson<{ nonce?: string }>(lease, {}).nonce === nonce) stamp('heartbeatAt');
  };
  const heartbeat = setInterval(() => {
    if (readJson<{ nonce?: string }>(lease, {}).nonce === nonce) stamp('heartbeatAt');
  }, 5000);
  heartbeat.unref();
  await once();
  if (process.argv.includes('--once')) {
    clearInterval(heartbeat);
    intelligence.close();
    return;
  }
  const timer = setInterval(() => void once(), 3000);
  const stop = (): void => {
    clearInterval(timer);
    clearInterval(heartbeat);
    intelligence.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

/* ---------- Fleet tools (rules.md §15.5): thin clients of the app's local AI API ---------- */

const FLEET_KINDS = Object.keys(fleetRules.kinds);
const FLEET_FINAL = new Set(['done', 'failed', 'rejected', 'blocked']);
const FLEET_OUTPUT_MAX = 200 * 1024;
const FLEET_RULES_TEXT =
  'Rules: read-only kinds (tier 0: info, fs_list, fs_read, fs_search, cmd_readonly, disk_scan, ...) run automatically. ' +
  'Anything that changes the computer (tier >= 1) only waits for the human operator to approve it in Workbarn\u2019s Fleet page; ' +
  'you cannot approve, reject, change protection settings or update agents. Tier 3 (forbidden or protected locations) is refused outright.';

const FLEET_TOOLS = [
  {
    name: 'fleet_devices',
    description:
      'List the computers in the Workbarn IT-support fleet: id, name, hostname, online, agentVersion, ip, account, metrics (cpu/mem/disk % and diskFreeGB), tailscale status, paused. ' +
      FLEET_RULES_TEXT,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'fleet_request',
    description:
      'Request one operation on a fleet computer. Returns {opId, status, tier, rule, blockedReason}; follow up with fleet_op. ' +
      FLEET_RULES_TEXT +
      ' The `reason` is shown to the operator in the approval dialog: say plainly what and why. ' +
      'For disk space: ALWAYS run disk_scan first, then propose disk_cleanup only with categories and files that appeared in that scan ' +
      '(params {categories: [...], files?: [...]}; files only under C:\\Users\\<profile>\\). Never list personal files (names of documents, downloads, etc.) unless the operator asked for it. ' +
      'Do not send protectedPaths: Workbarn fills in the operator\u2019s protection list itself. ' +
      'Agent 0.3+ kinds (the device\u2019s `capabilities` in fleet_devices must list them, else blockedReason agent-too-old): ' +
      'REMOTE DESKTOP: desk_start {minutes 1-30, purpose?} (tier 1; the employee sees a frame and a notice) must be approved and done BEFORE ' +
      'desk_screen {maxWidth?, quality?} (screenshot; fleet_op returns the image) and desk_input {actions: [{type: move|click|drag|scroll|type|key|wait, ...}], screenshot?} ' +
      '(coordinates = pixels of the latest screenshot); desk_stop {} ends the session. ' +
      'user_run {command, timeoutSecs?, visible?}: PowerShell as the signed-in employee (tier 1; elevated commands tier 2). ' +
      'job_start {command, asUser?, timeoutMins?, cwd?} starts a background job (output {jobId}); poll job_status {jobId, offset?, maxBytes?}; stop it with job_cancel {jobId}. ' +
      'file_pull {path, offset?, length? (<= 4 MiB per call), sensitive?}: Workbarn saves the bytes on this host (result savedTo). ' +
      'file_push {source: absolute path of a file on THIS host computer, path: target on the device, overwrite?}: Workbarn hashes and sends the file (max 1 GiB). ' +
      'browser_do {action: navigate|read|eval|click|type|screenshot, url?, selector?, text?, js?} controls the clean browser opened with browser_open. ' +
      'maint_window {minutes 5-60}: asks the operator for a maintenance window; while it is open, tier-1 requests for that device are approved automatically (tier 2 still waits for the operator, tier 3 stays blocked).',
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string', description: 'Device id from fleet_devices.' },
        kind: { type: 'string', enum: FLEET_KINDS },
        params: {
          type: 'object',
          description:
            'Kind parameters, e.g. disk_scan {topFiles?, minFileBytes?}; disk_cleanup {categories, files?}; fs_list {path, limit?}; cmd_readonly/cmd_run {command, backupCommand?, undoCommand?, undoLevel?}; ' +
            'desk_start {minutes}; desk_input {actions, screenshot?}; user_run {command}; job_start {command, asUser?}; job_status {jobId}; ' +
            'file_pull {path, offset?}; file_push {source, path, overwrite?}; browser_do {action, ...}; maint_window {minutes}.',
        },
        reason: { type: 'string', description: 'Shown to the operator; one or two plain sentences.' },
      },
      required: ['deviceId', 'kind', 'reason'],
    },
  },
  {
    name: 'fleet_op',
    description:
      'Read an operation requested with fleet_request: status (awaiting_approval, ready, sent, done, failed, rejected, blocked) and result (ok, output, error). ' +
      'Pass waitSeconds (up to 60) to wait until it finishes. An op awaiting approval waits for the human operator in Workbarn\u2019s Fleet page; do not retry it, tell the user it is waiting. ' +
      'Screenshots (desk_screen, desk_input with screenshot, browser_do screenshot) come back as an image next to the JSON; pulled files report savedTo (a path on this host).',
    inputSchema: {
      type: 'object',
      properties: {
        opId: { type: 'string' },
        waitSeconds: { type: 'number', description: '0-60; poll every 2 s until done/failed/rejected/blocked.' },
      },
      required: ['opId'],
    },
  },
];

/** Where the running app wrote its fleet AI API port + token. */
function fleetApiFile(): string | null {
  const candidates = [
    process.env.WORKBARN_APP_DATA_DIR ? path.join(process.env.WORKBARN_APP_DATA_DIR, 'fleet', 'ai-api.json') : '',
    path.join(data, 'desktop', 'fleet', 'ai-api.json'),
    path.join(root, 'data', 'desktop', 'fleet', 'ai-api.json'),
  ].filter(Boolean);
  return candidates.find((file) => fs.existsSync(file)) ?? null;
}

async function fleetCall(endpoint: 'devices' | 'request' | 'op', body: unknown): Promise<unknown> {
  return localApiCall('/' + endpoint, body, 'Fleet');
}

/** POSTs to the running app's local AI API (port + bearer token from ai-api.json). */
async function localApiCall(pathname: string, body: unknown, label: string): Promise<unknown> {
  const file = fleetApiFile();
  if (!file)
    throw new Error(
      'Workbarn fleet is not available: ai-api.json was not found. Open Workbarn on the operator\u2019s computer (the fleet starts with it) and try again.'
    );
  let info: { port?: unknown; token?: unknown };
  try {
    info = JSON.parse(fs.readFileSync(file, 'utf8')) as { port?: unknown; token?: unknown };
  } catch {
    throw new Error(`Workbarn fleet API info is unreadable (${file}).`);
  }
  if (typeof info.port !== 'number' || typeof info.token !== 'string')
    throw new Error('Workbarn fleet API info is incomplete.');
  const payload = JSON.stringify(body ?? {});
  const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: info.port as number,
        path: pathname,
        method: 'POST',
        headers: {
          authorization: `Bearer ${info.token as string}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
        timeout: 15000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (error) =>
      reject(
        new Error(
          `Workbarn fleet API is unreachable at 127.0.0.1:${String(info.port)} (${error.message}). Is Workbarn running?`
        )
      )
    );
    req.end(payload);
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { error: text };
  }
  if (status < 200 || status >= 300) {
    const message = object(parsed).error;
    throw new Error(`${label} (${status}): ${typeof message === 'string' ? message : 'request failed'}`);
  }
  return parsed;
}

/** Read an op, optionally waiting (≤ 60 s, polling every 2 s) until it is final. */
async function fleetOp(opId: string, waitSeconds: number): Promise<unknown> {
  if (!opId) throw new Error('opId is required.');
  const deadline = Date.now() + Math.max(0, Math.min(60, waitSeconds)) * 1000;
  for (;;) {
    const value = object(await fleetCall('op', { opId }));
    const op = object(value.op);
    if (FLEET_FINAL.has(String(op.status)) || Date.now() + 2000 > deadline) {
      const result = object(op.result);
      if (typeof result.output === 'string' && Buffer.byteLength(result.output) > FLEET_OUTPUT_MAX)
        result.output = result.output.slice(0, FLEET_OUTPUT_MAX) + '\n…[truncated]';
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

/* ---------- Auto agent dispatcher tools (design §4.2): thin clients of the same local API (`/auto/*`) ---------- */

/** A flag's value, or '' when the flag is absent. */
const option = (name: string): string => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] || '' : '';
};
const AUTO_WAIT_MAX = autoWaitMax(option('--engine'));
const AUTO_TOOLS = autoTools(AUTO_WAIT_MAX);

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String).filter(Boolean) : []);

/** Calls one `/auto/*` endpoint as this conversation (`--caller`) in this memory scope. */
const autoCall = (endpoint: string, body: Record<string, unknown>): Promise<unknown> =>
  localApiCall('/auto/' + endpoint, { ...body, caller: option('--caller'), scope: option('--scope') }, 'Auto');

/** auto_wait: polls auto_status every 3 s until any / all of the tasks are finished or the time is up. */
async function autoWait(args: Record<string, unknown>): Promise<unknown> {
  const seconds = Math.max(1, Math.min(AUTO_WAIT_MAX, Number(args.waitSeconds) || AUTO_WAIT_MAX));
  const deadline = Date.now() + seconds * 1000;
  const mode = args.mode === 'any' ? 'any' : 'all';
  let ids = strings(args.ids);
  for (;;) {
    const status = object(await autoCall('status', {}));
    const tasks = (Array.isArray(status.tasks) ? status.tasks : []).map(object);
    if (!ids.length)
      ids = tasks.filter((task) => !AUTO_FINAL_STATES.has(String(task.state))).map((task) => String(task.id));
    const met = waitMet(tasks, ids, mode);
    if (met || Date.now() + 3000 > deadline) return { ...status, waitedFor: ids, mode, timedOut: !met };
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

async function mcp(): Promise<void> {
  const scope = argument('--scope');
  store.project(scope);
  /** Memory blocks show an entry as `kind/id`; an agent that passes the pair back means the id. */
  const sharedDetails = (id: unknown, at: unknown): ReturnType<typeof store.detailsShared> => {
    const raw = String(id ?? '');
    const from = at ? String(at) : undefined;
    try {
      return store.detailsShared(scope, raw, from);
    } catch (error) {
      const bare = raw.replace(/^[a-z-]+\//, '');
      if (bare === raw) throw error;
      return store.detailsShared(scope, bare, from);
    }
  };
  const tools = [
    ...['memory_get_details', 'memory_timeline'].map((name) => ({
      name,
      description:
        name === 'memory_get_details'
          ? 'Load the complete text and source evidence of one memory by id (from any shared category; pass its scope when known).'
          : 'Read surrounding historical events of one memory; not proof they are current.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          scope: { type: 'string', description: 'Scope shown with the memory, e.g. "mail" or a project id.' },
        },
        required: ['id'],
      },
    })),
    {
      name: 'memory_search',
      description:
        'Search Workbarn’s shared cross-agent memory: every project that is not private and mail (compressed messages, threads, contacts). Returns short excerpts; load full text with memory_get_details. By default only current memories are searched; pass include "conversations" to search what was actually said in archived conversations (then read around a hit with conversation_read), or "all" for both plus memories that are no longer current.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          include: { type: 'string', enum: ['facts', 'conversations', 'all'] },
        },
        required: ['query'],
      },
    },
    {
      name: 'conversation_read',
      description:
        'Read an archived conversation around one message: what was said before and after it. Use the conversationId and messageId of a memory_search hit (include "conversations"). Historical record, not proof that something is still current.',
      inputSchema: {
        type: 'object',
        properties: {
          conversationId: { type: 'string' },
          messageId: { type: 'string', description: 'Message to centre on; the end of the conversation when omitted.' },
          scope: {
            type: 'string',
            description: 'Scope shown with the hit; searched in every shared scope when omitted.',
          },
          before: { type: 'number', description: 'Messages before it (default 3, at most 20).' },
          after: { type: 'number', description: 'Messages after it (default 3, at most 20).' },
        },
        required: ['conversationId'],
      },
    },
    {
      name: 'memory_browse',
      description:
        'Browse shared memory by category: without arguments, list the categories (projects, mail) with counts; with a scope, list its topics (mail threads, contacts, facts) newest first.',
      inputSchema: { type: 'object', properties: { scope: { type: 'string' } } },
    },
    {
      name: 'plan_update',
      description:
        'Show the user a live checklist for the current task. Send the FULL list every time: call it once with all steps before starting, then again after each step changes, keeping exactly one step in_progress. Workbarn renders it as a checklist with checks and a spinner.',
      inputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                content: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              },
              required: ['content', 'status'],
            },
          },
        },
        required: ['items'],
      },
    },
    {
      name: 'memory_remember',
      description:
        'Save useful project facts, decisions, preferences or pending work for future Claude, Codex and other agents. Never save secrets. Saving the same text twice keeps one copy. To update something saved earlier (a rule that changed, a status), pass the same subject key as before: that memory is updated and its earlier text stays in its history.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          text: { type: 'string' },
          key: {
            type: 'string',
            description: 'Optional stable name of the subject, e.g. "rules.intermediateArtifacts".',
          },
        },
        required: ['title', 'text'],
      },
    },
    {
      name: 'map_read',
      description:
        'Read the Workbarn map (地图), the master design of Workbarn: every module, what it holds, where its data and source are, and how to look inside. Without arguments the whole map; with a module name that module’s design section.',
      inputSchema: { type: 'object', properties: { module: { type: 'string' } } },
    },
    {
      name: 'map_update',
      description:
        'Keep the Workbarn map current. Standing user rule: whenever a module or function is added, changed or removed, in any conversation, update the map before closing the task. Adds or replaces one module: `summary` is its single line in the quick section (what it is, what it holds, how to look inside; the quick section rides with every conversation, keep it short), `details` its design section (what it is, where the data and the source are, how to query or use it, rules, latest change), `note` what changed, for the update log. Pass only what changed; `remove: true` takes a module off the map. Never put passwords, tokens or message contents on the map.',
      inputSchema: {
        type: 'object',
        properties: {
          module: {
            type: 'string',
            description: 'Module name exactly as on the map, or a new name (at most 40 characters).',
          },
          summary: { type: 'string', description: 'One line, at most 220 characters.' },
          details: { type: 'string', description: 'Markdown without level 1–3 headings, at most 4000 characters.' },
          note: { type: 'string', description: 'What changed, one sentence.' },
          remove: { type: 'boolean' },
        },
        required: ['module', 'note'],
      },
    },
    ...FLEET_TOOLS,
    // Only a server that knows its conversation can dispatch (older servers get `--caller` at the next start-up).
    ...(option('--caller') ? AUTO_TOOLS : []),
    ...(scope && scope !== 'platform'
      ? [
          {
            name: 'platform_open_improvement',
            description:
              'Hand a request to change Workbarn itself (its pages, chat windows, Messages, apps panel, settings, agents, memory or rules) over to 「改进 Workbarn」: Workbarn opens a new conversation there that works on it. Use it instead of changing Workbarn from this conversation.',
            inputSchema: {
              type: 'object',
              properties: {
                request: {
                  type: 'string',
                  description: "The user's request in their own words, plus the context the new conversation needs.",
                },
                title: { type: 'string', description: 'A short title for the new conversation.' },
                from: { type: 'string', description: 'Where the request came from, e.g. "trading app chat".' },
              },
              required: ['request', 'title'],
            },
          },
        ]
      : []),
    ...(scope === 'platform'
      ? [
          {
            name: 'platform_propose_change',
            description:
              'Submit a concrete Workbarn improvement proposal for user review. This never approves, installs, or executes a code change.',
            inputSchema: {
              type: 'object',
              properties: {
                request: { type: 'string' },
                title: { type: 'string' },
                plan: { type: 'string' },
                risks: { type: 'array', items: { type: 'string' } },
                replaces: { type: 'array', items: { type: 'string' } },
                tests: { type: 'array', items: { type: 'string' } },
              },
              required: ['request', 'title', 'plan', 'risks', 'replaces', 'tests'],
            },
          },
        ]
      : []),
  ];
  const lines = readline.createInterface({ input: process.stdin });
  for await (const line of lines) {
    let request: Record<string, unknown>;
    try {
      request = object(JSON.parse(line));
    } catch {
      continue;
    }
    if (request.id === undefined) continue;
    try {
      let result: unknown;
      if (request.method === 'initialize')
        result = {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'workbarn_project_memory', version: '1.0.0' },
        };
      else if (request.method === 'ping') result = {};
      else if (request.method === 'tools/list') result = { tools };
      else if (request.method === 'tools/call') {
        const params = object(request.params),
          args = object(params.arguments);
        let value: unknown;
        if (params.name === 'plan_update') {
          // The checklist is rendered from this call's arguments; nothing is stored.
          const items = Array.isArray(args.items) ? args.items.map(object) : [];
          if (!items.length || items.length > 30 || items.some((item) => !String(item.content || '').trim()))
            throw new Error('Send 1-30 steps, each with content and status.');
          value = {
            ok: true,
            completed: items.filter((item) => item.status === 'completed').length,
            total: items.length,
          };
        } else if (params.name === 'memory_search') {
          const query = String(args.query || '');
          const include = args.include === 'conversations' || args.include === 'all' ? args.include : 'facts';
          // Caches the query vector under the home scope; the shared search reuses it for every category.
          await intelligence.search(scope, query);
          await intelligence.warm(store.visibleScopes(scope)).catch((): undefined => undefined);
          const said = (entry: { kind: string }): boolean => entry.kind === 'request' || entry.kind === 'result';
          const found =
            include === 'facts'
              ? store.searchShared(scope, query, 20)
              : store
                  .searchShared(scope, query, include === 'all' ? 20 : 120, true)
                  .filter((entry) => include === 'all' || said(entry))
                  .slice(0, 20);
          value = {
            memories: found.map((entry) =>
              Object.assign(
                {
                  id: entry.id,
                  scope: entry.scope,
                  category: store.scopeLabel(entry.scope || scope),
                  kind: entry.kind,
                  title: entry.title,
                  status: entry.status || `active`,
                  excerpt: entry.text.slice(0, 240),
                  at: said(entry) ? entry.createdAt : entry.validFrom || entry.updatedAt,
                },
                said(entry) && entry.conversationId
                  ? {
                      role: entry.kind === `request` ? `user` : `assistant`,
                      conversationId: entry.conversationId,
                      messageId: entry.messageId,
                    }
                  : {}
              )
            ),
            next:
              include === 'facts'
                ? 'Use memory_get_details with id and scope for the full text; memory_browse to explore a category.'
                : 'Conversation hits are historical records of what was said, not current facts. Use conversation_read with conversationId, messageId and scope for the surrounding messages; memory_get_details for one full text.',
          };
        } else if (params.name === 'conversation_read')
          value = store.conversationWindow(scope, String(args.conversationId || ''), {
            scope: args.scope ? String(args.scope) : undefined,
            messageId: args.messageId ? String(args.messageId) : undefined,
            before: args.before === undefined ? undefined : Number(args.before),
            after: args.after === undefined ? undefined : Number(args.after),
          });
        else if (params.name === 'memory_browse')
          value = store.browse(scope, args.scope ? String(args.scope) : undefined);
        else if (params.name === 'memory_get_details') value = sharedDetails(args.id, args.scope);
        else if (params.name === 'memory_timeline') {
          const found = sharedDetails(args.id, args.scope);
          value = store.timeline(found.scope, found.entry.id);
        } else if (params.name === 'memory_remember')
          value = await store.rememberFact(scope, {
            title: String(args.title || ''),
            text: String(args.text || ''),
            key: args.key ? String(args.key) : undefined,
          });
        else if (params.name === 'map_read') value = store.readMap(args.module ? String(args.module) : undefined);
        else if (params.name === 'map_update')
          value = await store.updateMap(scope, {
            module: String(args.module || ''),
            summary: args.summary ? String(args.summary) : undefined,
            details: args.details ? String(args.details) : undefined,
            note: args.note ? String(args.note) : undefined,
            remove: args.remove === true,
          });
        else if (params.name === 'fleet_devices') value = await fleetCall('devices', {});
        else if (params.name === 'fleet_request')
          value = await fleetCall('request', {
            deviceId: String(args.deviceId || ''),
            kind: String(args.kind || ''),
            params: args.params && typeof args.params === 'object' && !Array.isArray(args.params) ? args.params : {},
            reason: String(args.reason || ''),
          });
        else if (params.name === 'fleet_op')
          value = await fleetOp(String(args.opId || ''), Number(args.waitSeconds) || 0);
        else if (params.name === 'auto_dispatch')
          value = await autoCall('dispatch', {
            title: String(args.title || ''),
            brand: String(args.brand || ''),
            model: String(args.model || ''),
            effort: args.effort ? String(args.effort) : undefined,
            prompt: String(args.prompt || ''),
            kind: String(args.kind || ''),
            dependsOn: strings(args.dependsOn),
            fallbackBrand: args.fallbackBrand ? String(args.fallbackBrand) : undefined,
          });
        else if (params.name === 'auto_status') value = await autoCall('status', { ids: strings(args.ids) });
        else if (params.name === 'auto_wait') value = await autoWait(args);
        else if (params.name === 'auto_result') value = await autoCall('result', { id: String(args.id || '') });
        else if (params.name === 'auto_merge')
          // Only the id: reviews are dispatched by Workbarn and only the user's click allows a waiting change.
          value = await autoCall('merge', { id: String(args.id || '') });
        else if (params.name === 'auto_cancel') value = await autoCall('cancel', { id: String(args.id || '') });
        else if (params.name === 'platform_open_improvement' && scope && scope !== 'platform') {
          queueHandoff(argument('--state') || path.join(root, 'data/platform'), {
            request: String(args.request || ''),
            title: String(args.title || ''),
            from: String(args.from || ''),
            engine: argument('--engine') === 'claude' ? 'claude' : 'codex',
            model: argument('--model') || undefined,
            effort: argument('--effort') || undefined,
          });
          value = {
            opened: true,
            reply:
              'Tell the user, in their language and in one sentence: 这个涉及 Workbarn 的改进，我们已经在「改进 Workbarn」里打开了一个新的对话进行。',
          };
        } else if (params.name === 'platform_propose_change' && scope === 'platform')
          value = await new SelfImprovement(
            root,
            store,
            new StateStore(argument('--state') || path.join(root, 'data/platform'))
          ).propose({
            ...args,
            engine: argument('--engine') === 'claude' ? 'claude' : 'codex',
            model: argument('--model') || undefined,
            effort: argument('--effort') || undefined,
          });
        else throw new Error('Tool is not available in this project scope.');
        result = {
          content: params.name === 'fleet_op' ? fleetOpContent(value) : [{ type: 'text', text: JSON.stringify(value) }],
        };
      } else throw new Error('Unsupported method.');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
    } catch (error) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          result: { isError: true, content: [{ type: 'text', text: (error as Error).message }] },
        }) + '\n'
      );
    }
  }
  intelligence.close();
}
process.on('exit', () => intelligence.close());
/** Puts the memories released by the coexist migration back to "disputed" (see intelligence/coexist.ts). */
async function undoCoexist(): Promise<void> {
  const result = restoreHidden(store);
  store.audit({ action: 'memory-migration-undo', name: 'coexist-v1', ...result });
  process.stdout.write(JSON.stringify(result) + '\n');
  intelligence.close();
}
const operation = process.argv.includes('--archive')
  ? archive()
  : process.argv.includes('--mcp')
    ? mcp()
    : process.argv.includes('--undo-coexist')
      ? undoCoexist()
      : Promise.reject(new Error('Choose an archive or MCP operation.'));
void operation.catch((error) => {
  process.stderr.write((error as Error).message + '\n');
  process.exitCode = 1;
});
