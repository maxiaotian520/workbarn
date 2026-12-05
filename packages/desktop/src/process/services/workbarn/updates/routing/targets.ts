import type { AcpConfigOptionDto } from '@/common/types/platform/acpTypes';
import type { CliEngine, RoutedSend, RoutingKind } from '@/common/platformTypes';
import { object } from '../../memory/io';
import type { BrainChoice } from './brain';
import type { TaskRouter } from './TaskRouter';

type Deps = {
  fetch: typeof globalThis.fetch;
  backendPort: () => number | undefined;
  sleep: (ms: number) => Promise<void>;
};
/** A brand-new CLI session lists its models only after the first handshake; wait briefly for it. */
const OPTION_RETRIES = 4;
const OPTION_RETRY_MS = 1500;
type Target = {
  conversationId: string;
  /** Present for team members; their options live under the team routes. */
  teamId?: string;
  kind: RoutingKind;
  engine: string;
  role?: string;
};

const EFFORT_OPTION_IDS = new Set(['thought_level', 'reasoning_effort', 'effort']);
const selectable = (option: AcpConfigOptionDto | undefined): option is AcpConfigOptionDto =>
  Boolean(option && option.options?.length && (option.option_type ?? option.type ?? 'select') === 'select');

export function sessionOptions(options: AcpConfigOptionDto[]): {
  model?: AcpConfigOptionDto;
  effort?: AcpConfigOptionDto;
} {
  const model = options.find((row) => row.category === 'model') || options.find((row) => row.id === 'model');
  const effort =
    options.find((row) => row.category === 'thought_level') || options.find((row) => EFFORT_OPTION_IDS.has(row.id));
  return { model: selectable(model) ? model : undefined, effort: selectable(effort) ? effort : undefined };
}

export function engineOf(value: unknown): string {
  const text = String(value || '').toLowerCase();
  return text.includes('claude') ? 'claude' : text.includes('codex') ? 'codex' : text || 'unknown';
}

/**
 * Applies the brain's choice to sub-agents only: teammates the lead spawns, tasks it assigns and
 * messages the user sends directly to a teammate. The main agent the user talks to (an ordinary
 * chat or the team lead) keeps the model and effort the user picked. Everything is best effort:
 * a failed lookup or brain call leaves the session unchanged.
 */
export class SessionRouter {
  private readonly deps: Deps;
  /** task id -> owner already routed, so repeated task updates do not re-run the brain. */
  private readonly routedTasks = new Map<string, string>();
  constructor(
    readonly router: TaskRouter,
    deps: Partial<Deps> = {}
  ) {
    this.deps = {
      fetch: (...args) => globalThis.fetch(...args),
      backendPort: () => (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ...deps,
    };
  }
  /** Route a message the user sends directly to a teammate (never to a chat or the lead). */
  async prepare(method: string, endpoint: string, input: unknown): Promise<RoutedSend> {
    if (method !== 'POST' || !this.router.settings().enabled) return null;
    const body = object(input);
    const text = typeof body.content === 'string' ? body.content : '';
    if (!text.trim() || text.trimStart().startsWith('/')) return null;
    const team = endpoint.match(/^\/api\/teams\/([a-zA-Z0-9_-]+)\/agents\/([a-zA-Z0-9_-]+)\/messages$/);
    if (!team) return null;
    const member = await this.member(team[1], (row) => row.slot_id === team[2]);
    return member && member.kind === 'team-member' ? this.route(member, text) : null;
  }
  /** Route teammates the lead spawns and tasks it assigns (Core WebSocket events relayed by the renderer). */
  async teamEvent(name: string, input: unknown): Promise<RoutedSend> {
    if (!this.router.settings().enabled) return null;
    const payload = object(input);
    const teamId = String(payload.team_id || '');
    if (!teamId) return null;
    if (name === 'team.agentSpawned') {
      const spawned = object(payload.assistant || payload.agent);
      const slot = String(spawned.slot_id || '');
      if (isLead(spawned) || !slot) return null;
      const member = await this.member(teamId, (row) => row.slot_id === slot);
      if (!member) return null;
      return this.route(
        member,
        `A new teammate "${member.role}" joined the team. Pick a starting allocation for its responsibility.`
      );
    }
    if (name !== 'team.taskChanged') return null;
    const task = object(payload.task);
    const owner = String(task.owner || '');
    const id = String(task.id || '');
    if (!owner || !id || ['completed', 'deleted', 'cancelled'].includes(String(task.status))) return null;
    if (this.routedTasks.get(id) === owner) return null;
    this.routedTasks.set(id, owner);
    if (this.routedTasks.size > 500) this.routedTasks.delete(this.routedTasks.keys().next().value!);
    const member = await this.member(
      teamId,
      (row) => row.slot_id === owner || row.name === owner || row.assistant_name === owner
    );
    if (!member || member.kind === 'team-lead') return null;
    return this.route(member, [task.subject, task.description].filter(Boolean).join('\n\n'));
  }
  private async member(teamId: string, match: (row: Record<string, unknown>) => boolean): Promise<Target | null> {
    const team = await this.backend('GET', '/api/teams/' + encodeURIComponent(teamId));
    const rows = (Array.isArray(team.assistants) ? team.assistants : Array.isArray(team.agents) ? team.agents : []).map(
      object
    );
    const row = rows.find(match);
    if (!row || typeof row.conversation_id !== 'string' || !row.conversation_id) return null;
    return {
      conversationId: row.conversation_id,
      teamId,
      kind: isLead(row) ? 'team-lead' : 'team-member',
      engine: engineOf(row.assistant_backend || row.backend || row.agent_type),
      role: String(row.name || row.assistant_name || row.slot_id || ''),
    };
  }
  private async route(target: Target, task: string): Promise<RoutedSend> {
    const base = target.teamId
      ? `/api/teams/${encodeURIComponent(target.teamId)}/conversations/${encodeURIComponent(target.conversationId)}/config-options`
      : `/api/conversations/${encodeURIComponent(target.conversationId)}`;
    const cli = target.engine === 'claude' || target.engine === 'codex';
    let options: ReturnType<typeof sessionOptions> = {};
    for (let attempt = 0; attempt <= (cli ? OPTION_RETRIES : 0); attempt++) {
      if (attempt) await this.deps.sleep(OPTION_RETRY_MS);
      const loaded = target.teamId
        ? await this.backend('GET', base)
        : await this.backend('POST', base + '/runtime/ensure');
      options = sessionOptions(
        (Array.isArray(loaded.config_options) ? loaded.config_options : []) as AcpConfigOptionDto[]
      );
      if (options.model || options.effort) break;
    }
    if (!options.model && !options.effort) {
      if (cli) this.router.skipped(target, task, 'Session has not reported model or effort options yet.');
      return null;
    }
    const efforts = options.effort?.options.map((choice) => choice.value) || [];
    const catalog =
      target.engine === 'claude' || target.engine === 'codex' ? this.router.catalog(target.engine as CliEngine) : [];
    const models: BrainChoice[] = (options.model?.options || []).map((choice) => {
      const known = catalog.find((row) => row.value === choice.value);
      return {
        value: choice.value,
        label: choice.name || choice.label || known?.label || choice.value,
        efforts: known?.efforts?.filter((effort) => efforts.includes(effort)),
      };
    });
    const current = {
      model: options.model?.current_value || undefined,
      effort: options.effort?.current_value || undefined,
    };
    const result = await this.router.decide({
      kind: target.kind,
      engine: target.engine,
      role: target.role,
      task,
      models,
      efforts,
      current,
    });
    if (!result) return null;
    const setPath = (id: string): string =>
      (target.teamId ? base : base + '/config-options') + '/' + encodeURIComponent(id);
    if (options.model && result.model && result.model !== current.model)
      await this.backend('PUT', setPath(options.model.id), { value: result.model });
    if (options.effort && result.effort && result.effort !== current.effort)
      await this.backend('PUT', setPath(options.effort.id), { value: result.effort });
    return {
      model: result.model,
      modelLabel: models.find((row) => row.value === result.model)?.label,
      effort: result.effort,
      reason: result.reason,
    };
  }
  private async backend(method: string, relative: string, body?: unknown): Promise<Record<string, unknown>> {
    const port = this.deps.backendPort();
    if (!port) throw new Error('The conversation backend is not ready.');
    const response = await this.deps.fetch(`http://127.0.0.1:${port}${relative}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`Core ${method} ${relative.split('?')[0]} failed: ${response.status}`);
    const value = object(await response.json());
    return object(value.data ?? value);
  }
}

function isLead(row: Record<string, unknown>): boolean {
  return ['lead', 'leader'].includes(String(row.role || '').toLowerCase());
}
