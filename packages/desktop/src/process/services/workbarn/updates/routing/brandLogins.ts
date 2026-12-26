/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import type { AutoDecision, AutoRouteRequest, CliEngine, CliUsage, CliUsageState } from '@/common/platformTypes';
import { cliAccounts, type CliAccount } from '@/common/types/agent/cliAccounts';
import { accountKey } from '../UsageService';
import { AUTO_QUOTA_PERCENT, loginUsedPercent } from './autoRules';

/** The agent list changes only when the user adds, removes or switches off a login. */
const AGENTS_KEPT_MS = 30_000;
/** A message never waits longer than this for the choice of its login. */
const PLACE_WAIT_MS = 500;

type Deps = {
  /** `GET /api/agents/management` of the conversation backend. */
  agents: () => Promise<unknown>;
  usage: () => Promise<CliUsageState>;
  now?: () => number;
};

const rows = (value: unknown): unknown[] => {
  const data = value && typeof value === 'object' && 'data' in value ? (value as { data: unknown }).data : value;
  return Array.isArray(data) ? data : [];
};

/**
 * The logins Auto can put work on. Two Claude Code accounts are one brand to Auto: work stays on a login while it has
 * room and moves to the brand's next login when it is used up; only when all are used up does another brand take over
 * (user decision 2026-12-24).
 */
export class BrandLogins {
  private known: CliAccount[] = [];
  private knownAt = Number.NEGATIVE_INFINITY;
  private state: CliUsageState | null = null;

  constructor(private readonly deps: Deps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private async list(): Promise<CliAccount[]> {
    if (this.now() - this.knownAt < AGENTS_KEPT_MS) return this.known;
    try {
      this.known = cliAccounts(rows(await this.deps.agents()) as Parameters<typeof cliAccounts>[0]);
      this.knownAt = this.now();
    } catch {
      // The backend did not answer: the logins known before still hold.
    }
    return this.known;
  }

  /** What the usage service last read, with only those extra logins that have an agent to work with. */
  async usage(): Promise<CliUsageState> {
    const [state, logins] = await Promise.all([this.deps.usage(), this.list()]);
    const { accounts, ...own } = state;
    const usable = (accounts ?? []).filter((row) =>
      logins.some((login) => login.dir !== null && accountKey(login.dir) === accountKey(row.dir))
    );
    this.state = usable.length ? { ...own, accounts: usable } : own;
    return this.state;
  }

  private card(login: CliAccount): CliUsage | undefined {
    if (login.dir === null) return this.state?.[login.engine];
    const key = accountKey(login.dir);
    return this.state?.accounts?.find((row) => accountKey(row.dir) === key)?.usage;
  }

  /** Signed in and below the limit; a normal login whose usage is unknown counts as having room. */
  private hasRoom(login: CliAccount): boolean {
    const card = this.card(login);
    if (login.dir !== null ? card?.loggedIn !== true : card?.loggedIn === false) return false;
    return (loginUsedPercent(card) ?? 0) < AUTO_QUOTA_PERCENT;
  }

  /**
   * The login of `engine` that takes work now, from what `usage()` last read: the `current` one while it has room,
   * then the CLI's normal login, then the extra ones; never one that was `tried`. Undefined when none has room.
   */
  pick(engine: CliEngine, current?: string, tried: readonly string[] = []): CliAccount | undefined {
    const pool = this.known.filter((login) => login.engine === engine && !tried.includes(login.agentId));
    const usable = pool.filter((login) => this.hasRoom(login));
    return usable.find((login) => login.agentId === current) ?? usable[0];
  }

  /** The config folder Workbarn's own small Claude calls use; null for the normal login. */
  claudeDir(): string | null {
    return this.pick('claude')?.dir ?? null;
  }

  /** Adds to an Auto decision which login of the chosen CLI answers, when that is not the one answering now. */
  async place(request: AutoRouteRequest, decision: AutoDecision): Promise<AutoDecision> {
    const engine = decision.backend;
    if (engine !== 'claude' && engine !== 'codex') return decision;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), PLACE_WAIT_MS);
    });
    const read = await Promise.race([this.usage().catch((): null => null), late]).finally(() => clearTimeout(timer));
    if (!read) return decision;
    const pool = this.known.filter((login) => login.engine === engine);
    const stays = request.backend === engine;
    const current = request.agentId
      ? pool.find((login) => login.agentId === request.agentId)
      : pool.find((login) => login.dir === null);
    // An agent the user built on this CLI is not one of its logins: it stays.
    if (stays && !current) return decision;
    const login = this.pick(engine, stays ? current?.agentId : undefined);
    if (!login) return decision;
    if (!stays) return login.dir === null ? decision : { ...decision, agentId: login.agentId };
    if (!current || login.agentId === current.agentId) return decision;
    const used = Math.round(loginUsedPercent(this.card(current)) ?? 100);
    return {
      ...decision,
      agentId: login.agentId,
      reason: `${current.name} usage at ${used}% → ${login.name}`,
      ruleHit: 'quota',
    };
  }
}
