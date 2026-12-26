import { CLI_ACCOUNT_ENV, type CliEngine } from '@/common/platformTypes';

/** What a row of the agent catalog says about the login it runs on. */
type AgentRow = {
  id: string;
  name: string;
  backend?: string;
  agent_source?: string;
  enabled?: boolean;
  env?: Array<{ name: string; value: string }>;
};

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
export function cliAccounts(agents: AgentRow[]): CliAccount[] {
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
