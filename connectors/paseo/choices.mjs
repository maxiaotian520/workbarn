/** What Paseo offers above its input for a Workbarn conversation: who answers, how hard it thinks, and Power Search. */

export const AUTO = 'auto';
/** Each agent's newest models come first in its own list; the phone's picker shows this many of each. */
const MODELS_SHOWN = 6;
const EFFORT_NAMES = { low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' };
const DEFAULT = 'default';
/** Used until Workbarn has told which agents there are. */
export const BASIC_AGENTS = [
  { id: 'claude', name: 'Claude', models: [] },
  { id: 'codex', name: 'Codex', models: [] },
];

export const defaultChoice = (agents) => ({
  agent: agents === BASIC_AGENTS ? 'claude' : AUTO,
  model: '',
  effort: '',
  search: false,
});

const idOf = ({ agent, model }) => (agent === AUTO ? AUTO : `${agent}|${model}`);
const effortName = (effort) => EFFORT_NAMES[effort] ?? effort;

/** The value Paseo has for one of the selectors. */
export const valueOf = (choice, option) =>
  option === 'model'
    ? idOf(choice)
    : option === 'mode'
      ? choice.search
        ? 'search'
        : 'normal'
      : choice.effort || DEFAULT;

/** "Gemini · Neon": the agent is not named twice, and an agent's own "Auto" is not Workbarn's. */
function nameOf(agent, model) {
  const own = model.name === 'Auto' ? '默认模型' : model.name;
  const short = own.startsWith(`${agent.name} `) ? own.slice(agent.name.length + 1) : own;
  return [agent.name, short].filter(Boolean).join(' · ');
}

const levels = (model) => {
  if (!model?.efforts?.length) return [];
  const known = model.efforts.map((effort) => ({ id: effort, label: effortName(effort) }));
  return model.effort ? known : [{ id: DEFAULT, label: '默认' }, ...known];
};

function modelsOf(agent, choice) {
  const own = agent.models.filter((model) => model.id !== DEFAULT);
  const shown = own.slice(0, MODELS_SHOWN);
  if (agent.id !== choice.agent) return shown.length ? shown : [{ id: '', name: '' }];
  // The one in use is always listed, also when it is an older one or the agent's default.
  if (shown.some((model) => model.id === choice.model)) return shown;
  const used = agent.models.find((model) => model.id === choice.model) ?? {
    id: choice.model,
    name: choice.model || (shown.length ? '默认' : ''),
    efforts: shown[0]?.efforts,
  };
  return [used, ...shown];
}

const modelIn = (agents, choice) => {
  const agent = agents.find((row) => row.id === choice.agent);
  return agent && modelsOf(agent, choice).find((model) => model.id === choice.model);
};

/** ACP `configOptions` for a choice; `auto`: whether Workbarn can choose who answers. */
export function configOptions(agents, choice, auto = agents !== BASIC_AGENTS) {
  const models = [
    ...(!auto
      ? []
      : [
          {
            value: AUTO,
            name: 'Auto（自动选 AI）',
            description: '每条消息由 Workbarn 挑最合适的 AI、模型和强度',
            _meta: { reasoningEfforts: [] },
          },
        ]),
    ...agents.flatMap((agent) =>
      modelsOf(agent, choice).map((model) => ({
        value: idOf({ agent: agent.id, model: model.id }),
        name: nameOf(agent, model),
        _meta: {
          reasoningEfforts: levels(model).map((row) => ({ ...row, default: row.id === (model.effort ?? DEFAULT) })),
        },
      }))
    ),
  ];
  const known = levels(modelIn(agents, choice));
  const effort = valueOf(choice, 'thought_level');
  return [
    { id: 'model', name: 'AI', category: 'model', type: 'select', currentValue: idOf(choice), options: models },
    ...(known.length
      ? [
          {
            id: 'thought_level',
            name: '思考强度',
            category: 'thought_level',
            type: 'select',
            currentValue: effort,
            options: [
              ...known.map((row) => ({ value: row.id, name: row.label })),
              ...(known.some((row) => row.id === effort) ? [] : [{ value: effort, name: effortName(effort) }]),
            ],
          },
        ]
      : []),
    {
      id: 'mode',
      name: '搜索',
      category: 'mode',
      type: 'select',
      currentValue: valueOf(choice, 'mode'),
      options: [
        { value: 'normal', name: '普通', description: '平常的回答方式' },
        { value: 'search', name: 'Power Search（强力搜索）', description: '多语言、多来源地查，逐条核对出处' },
      ],
    },
  ];
}

/** The choice after the user changed one selector, or null for a value that is not offered. */
export function pick(agents, choice, option, value) {
  if (option === 'mode') return ['normal', 'search'].includes(value) ? { ...choice, search: value === 'search' } : null;
  if (option === 'thought_level') {
    if (value === DEFAULT) return { ...choice, effort: '' };
    return modelIn(agents, choice)?.efforts?.includes(value) ? { ...choice, effort: value } : null;
  }
  if (option !== 'model') return null;
  if (value === AUTO) return { ...choice, agent: AUTO, model: '', effort: '' };
  const split = value.indexOf('|');
  const next = { ...choice, agent: value.slice(0, split), model: value.slice(split + 1) };
  if (split < 0 || !agents.some((agent) => agent.id === next.agent)) return null;
  const model = modelIn(agents, next);
  return { ...next, effort: model?.efforts?.includes(choice.effort) ? choice.effort : (model?.effort ?? '') };
}
