import { Spin } from '@arco-design/web-react';
import { Attention, CheckOne, Forbid, Right } from '@icon-park/react';
import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { normalizeToolMessages } from '@/common/chat/normalizeToolCall';
import type { TurnSetting } from '@/common/platformTypes';
import { ToolItemDetail, TurnSettingTag, formatSeconds } from '../components/MessageToolGroupSummary';
import '../components/MessageToolGroupSummary.css';
import {
  describeSubagent,
  inheritsParentModel,
  subagentStatus,
  type SubagentInfo,
  type SubagentRun,
  type SubagentStatus,
} from './subagentRuns';

const StatusIcon: React.FC<{ status: SubagentStatus }> = ({ status }) => {
  if (status === 'running') return <Spin size={12} />;
  if (status === 'error') return <Attention theme='outline' size='14' style={{ color: 'rgb(var(--danger-6))' }} />;
  if (status === 'canceled') return <Forbid theme='outline' size='14' />;
  return <CheckOne theme='outline' size='14' style={{ color: 'rgb(var(--success-6))' }} />;
};

/**
 * The model and effort a sub-agent runs with: what its launch named, the rest from its parent's turn (a type with
 * settings of its own, such as Explore, is marked as using its type's default model).
 */
function useSubagentSetting(info: SubagentInfo, parent: TurnSetting | undefined): { text: string; note?: string } {
  const { t } = useTranslation();
  return useMemo(() => {
    const parentModel = parent?.modelLabel || parent?.model;
    const parentEffort = parent?.effortLabel || parent?.effort;
    const model =
      info.model || (inheritsParentModel(info.agentType) ? parentModel : t('conversation.turnSetting.typeDefault'));
    const effort = info.effort || parentEffort;
    const inherited = (!info.model && inheritsParentModel(info.agentType) && parentModel) || (!info.effort && effort);
    const text = [model, effort].filter(Boolean).join(' · ');
    if (!text) return { text: '' };
    return {
      text: inherited ? `${text} · ${t('conversation.turnSetting.inherited')}` : text,
      note: inherited ? t('conversation.turnSetting.inheritedNote') : undefined,
    };
  }, [info.agentType, info.effort, info.model, parent, t]);
}

/**
 * One sub-agent as one quiet line, in the style of the thinking/steps line: what it is
 * doing right now while it runs, a short summary once it ends. Click to see the task it
 * was given, every step it took and, when the launch returned one, its answer.
 */
const SubagentRow: React.FC<{ run: SubagentRun; stoppedAt: number; parent?: TurnSetting }> = ({
  run,
  stoppedAt,
  parent,
}) => {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const status = subagentStatus(run, stoppedAt);
  const running = status === 'running';
  const info = useMemo(() => describeSubagent(run), [run]);
  const steps = useMemo(() => normalizeToolMessages(run.steps), [run]);
  const setting = useSubagentSetting(info, parent);
  const startedAt = run.launch.created_at ?? 0;
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  useEffect(() => {
    if (!running || !startedAt) return;
    const tick = () => setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [running, startedAt]);

  const secondUnit = t('common.unit.second_short', { defaultValue: 's' });
  const minuteUnit = t('common.unit.minute_short', { defaultValue: 'm' });

  const detail = useMemo(() => {
    if (running) {
      const latest = steps.at(-1);
      const latestText = latest
        ? [latest.name, latest.description !== latest.name ? latest.description : ''].filter(Boolean).join(' ')
        : t('conversation.subagent.starting');
      return [latestText, startedAt ? formatSeconds(elapsedSeconds, secondUnit, minuteUnit) : ''];
    }
    return [
      status === 'error' ? t('conversation.subagent.failed') : '',
      status === 'canceled' ? t('conversation.subagent.stopped') : '',
      steps.length > 0 ? t('conversation.activity.steps', { num: steps.length, defaultValue: '{{num}} steps' }) : '',
      info.durationSeconds === undefined ? '' : formatSeconds(info.durationSeconds, secondUnit, minuteUnit),
    ];
  }, [elapsedSeconds, info.durationSeconds, minuteUnit, running, secondUnit, startedAt, status, steps, t]);

  const label = [t('conversation.subagent.label'), info.name, ...detail].filter(Boolean).join(' · ');
  const meta = [info.agentType, setting.text].filter(Boolean).join(' · ');

  return (
    <div className='tool-group-summary' data-testid='subagent-row' data-status={status}>
      <div
        className='tool-group-summary__header'
        data-testid='subagent-row-header'
        title={label}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className='tool-group-summary__icon'>
          <StatusIcon status={status} />
        </span>
        <span className='tool-group-summary__label'>{label}</span>
        <TurnSettingTag text={setting.text} note={setting.note} />
        <span className={`tool-group-summary__arrow${expanded ? ' tool-group-summary__arrow--open' : ''}`}>
          <Right theme='outline' size='12' />
        </span>
      </div>
      {expanded && (
        <div className='tool-group-summary__body' data-testid='subagent-row-body'>
          {meta && <div className='tool-detail-label'>{meta}</div>}
          {info.prompt && (
            <div className='tool-detail-section'>
              <div className='tool-detail-label'>{t('conversation.subagent.task')}</div>
              <pre className='tool-detail-content'>{info.prompt}</pre>
            </div>
          )}
          <div className='tool-detail-section'>
            <div className='tool-detail-label'>{t('conversation.subagent.stepsTitle')}</div>
            {steps.length > 0 ? (
              <div className='flex flex-col gap-8px max-h-320px overflow-y-auto'>
                {steps.map((item) => (
                  <ToolItemDetail key={item.key} item={item} />
                ))}
              </div>
            ) : (
              <div className='text-12px text-t-secondary'>{t('conversation.subagent.noSteps')}</div>
            )}
          </div>
          {info.result && (
            <div className='tool-detail-section'>
              <div className='tool-detail-label'>{t('conversation.subagent.result')}</div>
              <pre className='tool-detail-content'>{info.result}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

/** The sub-agents an agent started side by side: one line each. `parent`: the settings of the turn that started them. */
const MessageSubagentGroup: React.FC<{ runs: SubagentRun[]; stoppedAt: number; parent?: TurnSetting }> = ({
  runs,
  stoppedAt,
  parent,
}) => (
  <div className='flex flex-col' data-testid='subagent-group'>
    {runs.map((run) => (
      <SubagentRow key={run.key} run={run} stoppedAt={stoppedAt} parent={parent} />
    ))}
  </div>
);

export default React.memo(MessageSubagentGroup);
