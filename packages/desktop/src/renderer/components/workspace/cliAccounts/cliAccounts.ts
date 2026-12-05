import { CLI_ACCOUNT_ENV, QUOTA_TEXT, type CliEngine } from '@/common/platformTypes';
import type { AgentMetadata } from '@/renderer/utils/model/agentTypes';

/** One login of Claude Code or Codex that Workbarn can run conversations on. */
export type CliAccount = {
  agentId: string;
  engine: CliEngine;
  name: string;
  /** The account's config folder; `null` for the CLI's normal login. */
  dir: string | null;
};

const isEngine = (value: unknown): value is CliEngine => value === 'claude' || value === 'codex';

/**
 * Accounts per CLI from the agent catalog: the builtin row is the normal login, and every custom row
 * bound to the same CLI with its own config folder is an extra login. Builtin first, then by name.
 */
export function cliAccounts(
  agents: Array<Pick<AgentMetadata, 'id' | 'name' | 'backend' | 'agent_source' | 'enabled' | 'env'>>
): CliAccount[] {
  const accounts: CliAccount[] = [];
  for (const agent of agents) {
    if (!isEngine(agent.backend) || agent.enabled === false) continue;
    if (agent.agent_source === 'builtin') {
      accounts.push({ agentId: agent.id, engine: agent.backend, name: agent.name, dir: null });
      continue;
    }
    const envName = CLI_ACCOUNT_ENV[agent.backend];
    const dir = agent.env?.find((entry) => entry.name === envName)?.value;
    if (agent.agent_source === 'custom' && dir) {
      accounts.push({ agentId: agent.id, engine: agent.backend, name: agent.name, dir });
    }
  }
  return accounts.toSorted((a, b) =>
    a.engine !== b.engine
      ? a.engine.localeCompare(b.engine)
      : a.dir === null
        ? -1
        : b.dir === null
          ? 1
          : a.name.localeCompare(b.name)
  );
}

/** Default name for a new account: "Claude Code 2", "Claude Code 3", … (1 is the main login). */
export function nextAccountName(accounts: CliAccount[], engine: CliEngine, base: string): string {
  const taken = new Set(accounts.map((account) => account.name));
  let number = Math.max(2, accounts.filter((account) => account.engine === engine).length + 1);
  while (taken.has(`${base} ${number}`)) number++;
  return `${base} ${number}`;
}

/**
 * The next account of the same CLI after `currentAgentId`, skipping accounts already tried in this
 * failover chain. Order wraps around so every account gets a turn.
 */
export function nextAccount(
  accounts: CliAccount[],
  engine: CliEngine,
  currentAgentId: string,
  tried: string[]
): CliAccount | undefined {
  const pool = accounts.filter((account) => account.engine === engine);
  const start = pool.findIndex((account) => account.agentId === currentAgentId);
  for (let step = 1; step <= pool.length; step++) {
    const candidate = pool[(start + step + pool.length) % pool.length];
    if (candidate.agentId !== currentAgentId && !tried.includes(candidate.agentId)) return candidate;
  }
  return undefined;
}

/**
 * Whether an error tip means this account ran out of quota. The backend tags rate limits with
 * `USER_LLM_PROVIDER_RATE_LIMITED`; the text check covers CLIs that only report it in words.
 */
export function isQuotaError(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const tip = data as { type?: unknown; content?: unknown; error?: { code?: unknown; message?: unknown } };
  if (tip.type !== 'error') return false;
  if (tip.error?.code === 'USER_LLM_PROVIDER_RATE_LIMITED') return true;
  return [tip.content, tip.error?.message].some((text) => typeof text === 'string' && QUOTA_TEXT.test(text));
}

/** The words of a stream `error` frame: a plain string or an object with a message. */
const errorText = (data: unknown): string[] => {
  if (typeof data === 'string') return [data];
  if (!data || typeof data !== 'object') return [];
  const row = data as { message?: unknown; content?: unknown; detail?: unknown; error?: { message?: unknown } };
  return [row.message, row.content, row.detail, row.error?.message].filter(
    (text): text is string => typeof text === 'string'
  );
};

/**
 * Whether a live frame of a Claude Code / Codex conversation says its account ran out of usage: an error tip
 * (see `isQuotaError`) or the turn's terminal `error` frame (e.g. "You've hit your weekly limit · resets …").
 */
export function isQuotaFrame(message: { type?: string; data?: unknown }): boolean {
  if (message.type === 'tips') return isQuotaError(message.data);
  if (message.type !== 'error') return false;
  const code = (message.data as { code?: unknown } | null)?.code;
  return code === 'USER_LLM_PROVIDER_RATE_LIMITED' || errorText(message.data).some((text) => QUOTA_TEXT.test(text));
}
