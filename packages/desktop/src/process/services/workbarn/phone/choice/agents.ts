/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { CURSOR_DISPLAY_NAME, GEMINI_DISPLAY_NAME } from '@/common/types/agent/assistantTypes';

/** The choice that lets Workbarn pick the agent, model and effort of every message (the chat's "Auto"). */
export const AUTO_CHOICE = 'auto';

export type AgentModel = { id: string; name: string; efforts: string[]; effort?: string };
/** An agent a conversation can be started with or handed to. `id` is its assistant. */
export type AgentChoice = {
  id: string;
  name: string;
  backend: string;
  models: AgentModel[];
  /** The model it starts with when none is picked. */
  model?: string;
};
/** The agent as Workbarn starts it. */
export type PhoneAgent = AgentChoice & {
  /** The CLI login it runs on (Claude Code may have several). */
  login: string;
  /** Its own name for full auto. */
  yolo?: string;
  /** Model ids that hold the effort in their name (Gemini): shown id → effort → real id. */
  joined: Record<string, Record<string, string>>;
};

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(object) : []);

const NAMES: Record<string, string> = { antigravity: GEMINI_DISPLAY_NAME, cursor: CURSOR_DISPLAY_NAME };
const EFFORT_NAME = /^(.*?)\s*\((low|medium|high|xhigh)\)$/i;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh'];

/** One entry per model: Gemini lists every effort of a model as a model of its own. */
function joinEfforts(models: AgentModel[]): Pick<PhoneAgent, 'models' | 'joined'> {
  const joined: PhoneAgent['joined'] = {};
  const shown = new Map<string, AgentModel>();
  for (const model of models) {
    const [, name, level] = EFFORT_NAME.exec(model.name) ?? [];
    const effort = level?.toLowerCase();
    const base = effort && model.id.endsWith(`-${effort}`) ? model.id.slice(0, -effort.length - 1) : '';
    if (!base) {
      shown.set(model.id, model);
      continue;
    }
    joined[base] = { ...joined[base], [effort]: model.id };
    const efforts = EFFORT_ORDER.filter((value) => joined[base][value]);
    shown.set(base, { id: base, name, efforts, effort: efforts.includes('medium') ? 'medium' : efforts[0] });
  }
  return { models: [...shown.values()], joined };
}

/** The agents of the chat's switcher (`switchableAgents` in the renderer), with the models each one reported. */
export function phoneAgents(assistants: unknown, managed: unknown): PhoneAgent[] {
  const agents = list(managed);
  return list(assistants)
    .filter(
      (row) =>
        row.source === 'generated' &&
        row.enabled !== false &&
        text(object(row.agent).acp_backend) &&
        row.agent_status !== 'missing'
    )
    .map((row) => {
      const backend = text(object(row.agent).acp_backend);
      const agent = agents.find((one) => one.id === row.agent_id) ?? {};
      const options = list(
        Array.isArray(agent.config_options) ? agent.config_options : object(agent.config_options).config_options
      );
      const option = (category: string): Json => options.find((one) => one.category === category) ?? {};
      const levels = list(option('thought_level').options).map((one) => text(one.value));
      const detailed = list(object(agent.available_models).available_models);
      const offered = list(option('model').options).map((one): AgentModel => {
        const own = detailed.find((model) => model.id === one.value)?.reasoning_efforts;
        const efforts = Array.isArray(own) ? own.map(text) : levels;
        return { id: text(one.value), name: text(one.name) || text(one.value), efforts: efforts.filter(Boolean) };
      });
      const { models, joined } = joinEfforts(offered);
      const current = text(option('model').currentValue);
      const model = Object.keys(joined).find((base) => Object.values(joined[base]).includes(current)) ?? current;
      return {
        id: text(row.id),
        login: text(row.agent_id),
        name: NAMES[backend] ?? text(row.name).replace(/ (?:Code|CLI)\b/, ''),
        backend,
        models,
        joined,
        ...(model ? { model } : {}),
        ...(text(agent.yolo_id) ? { yolo: text(agent.yolo_id) } : {}),
      };
    });
}

export type AgentSettings = { model?: string; effort?: string };

/** The model and effort as the agent takes them; what it does not offer is left to its own default. */
export function agentSettings(agent: PhoneAgent, { model, effort }: AgentSettings): AgentSettings {
  const levels = model ? agent.joined[model] : undefined;
  if (levels) return { model: levels[effort ?? ''] ?? levels.medium ?? Object.values(levels)[0] };
  const offered = agent.models.find((row) => row.id === model);
  if (!offered) return !model && effort ? { effort } : {};
  return { model, ...(effort && offered.efforts.includes(effort) ? { effort } : {}) };
}

/** The other way round: what a conversation runs with, as the choice shown for it. */
export function shownSettings(agent: PhoneAgent, model: string, effort: string): AgentSettings {
  for (const [base, levels] of Object.entries(agent.joined)) {
    const level = Object.keys(levels).find((value) => levels[value] === model);
    if (level) return { model: base, effort: level };
  }
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}
