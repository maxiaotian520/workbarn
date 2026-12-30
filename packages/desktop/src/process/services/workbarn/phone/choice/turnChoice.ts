/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { AUTO_DISPATCH_NOTE } from '@/common/chat/agentHandOff';
import type { AutoDecision, AutoRouteRequest } from '@/common/platformTypes';
import { AUTO_CHOICE, agentSettings, phoneAgents, type AgentSettings, type PhoneAgent } from './agents';

/** What the user picked for the next message; what is absent stays as it is. */
export type PhoneChoice = AgentSettings & {
  /** An agent's id, or `AUTO_CHOICE`. */
  agent?: string;
  /** 「强力搜索」. */
  search?: boolean;
};

export type AutoRouting = {
  route: (request: AutoRouteRequest) => Promise<AutoDecision>;
  /** Moves a decision made before the conversation existed to it. */
  adopt: (from: string, to: string) => void;
};

/** Who answers the next message, and how. */
export type TurnPlan = {
  /** Undefined: the agent answering now. */
  agent?: PhoneAgent;
  settings: AgentSettings;
  /** Why Auto chose it, stored on the part that answers. */
  extra: Record<string, unknown>;
  /** Hidden text for the agent. */
  note?: string;
};

type Backend = (method: 'GET', endpoint: string) => Promise<unknown>;
/** The agent answering now, as Auto needs to know it. */
export type Answering = { backend: string; agentId: string; model: string; effort: string };

const AGENTS_KEPT_MS = 30_000;
/** Rules that only keep the current agent: nothing was chosen, so no reason is stored (as in the chat). */
const KEEPING = new Set<AutoDecision['ruleHit']>(['followUp', 'short', 'fallback']);

/** The agent switcher of the chat, for messages that come from the phone. */
export class TurnChooser {
  private kept: { at: number; agents: Promise<PhoneAgent[]> } | null = null;

  constructor(
    private readonly backend: Backend,
    private readonly auto?: AutoRouting
  ) {}

  agents(): Promise<PhoneAgent[]> {
    if (this.kept && Date.now() - this.kept.at < AGENTS_KEPT_MS) return this.kept.agents;
    const agents = Promise.all([
      this.backend('GET', '/api/assistants'),
      this.backend('GET', '/api/agents/management'),
    ]).then(([assistants, managed]) => phoneAgents(assistants, managed));
    this.kept = { at: Date.now(), agents };
    agents.catch(() => {
      this.kept = null;
    });
    return agents;
  }

  /** An agent by its id, or the first one of a brand (`claude`). */
  async find(name: string): Promise<PhoneAgent | undefined> {
    const agents = await this.agents();
    return agents.find((row) => row.id === name) ?? agents.find((row) => row.backend === name);
  }

  /** The user's own pick. */
  async picked(choice: PhoneChoice, now?: Answering): Promise<TurnPlan | null> {
    const agent = await this.find(choice.agent ?? now?.agentId ?? 'claude');
    if (!agent) return null;
    return { ...(agent.id === now?.agentId ? {} : { agent }), settings: agentSettings(agent, choice), extra: {} };
  }

  /** Auto's pick for one message; without an answer from it the agent answering now goes on. */
  async routed(rootId: string, text: string, hasImage: boolean, now?: Answering): Promise<TurnPlan> {
    const agents = await this.agents().catch((): PhoneAgent[] => []);
    const login = agents.find((row) => row.id === now?.agentId)?.login;
    const decision = await this.auto
      ?.route({
        rootId,
        backend: now?.backend ?? 'claude',
        ...(login ? { agentId: login } : {}),
        ...(now?.model ? { model: now.model } : {}),
        ...(now?.effort ? { effort: now.effort } : {}),
        text,
        hasImage,
      })
      .catch((error: unknown): undefined => void console.warn('[PhoneRemote] Auto did not decide:', error));
    // A used-up login of the same CLI hands the conversation to its next one.
    const other = decision?.agentId && decision.agentId !== login ? decision.agentId : undefined;
    const next = other ? agents.find((row) => row.login === other) : undefined;
    const stay = decision && decision.backend === now?.backend && !next;
    const agent = stay ? undefined : (next ?? (await this.find(decision?.backend ?? 'claude')));
    if (!decision || (!stay && !agent)) return { ...(now ? {} : { agent }), settings: {}, extra: {} };
    const keeps = KEEPING.has(decision.ruleHit) && stay;
    return {
      ...(agent ? { agent } : {}),
      // The next login of the same CLI goes on with the settings of the one before it.
      settings:
        next && decision.backend === now?.backend
          ? { model: decision.model ?? now.model, effort: decision.effort ?? now.effort }
          : { model: decision.model, effort: decision.effort },
      extra: keeps ? {} : { workbarn_auto_reason: decision.reason, workbarn_auto_rule: decision.ruleHit },
      ...(decision.parallel ? { note: AUTO_DISPATCH_NOTE } : {}),
    };
  }

  adopt(from: string, to: string): void {
    this.auto?.adopt(from, to);
  }
}

/** The choice of a request body; anything else in it is refused by leaving it out. */
export function readChoice(body: Record<string, unknown>): PhoneChoice {
  const word = (key: string): Record<string, string> => {
    const value = body[key];
    return typeof value === 'string' && value && value.length <= 200 ? { [key]: value } : {};
  };
  return {
    ...word('agent'),
    ...word('model'),
    ...word('effort'),
    ...(typeof body.search === 'boolean' ? { search: body.search } : {}),
  };
}

export const isAuto = (choice: PhoneChoice): boolean => choice.agent === AUTO_CHOICE;
