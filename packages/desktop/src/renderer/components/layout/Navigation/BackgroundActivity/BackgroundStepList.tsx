import React, { useCallback, useEffect, useState } from 'react';
import { Right } from '@icon-park/react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import type { TurnSetting } from '@/common/platformTypes';
import { useSubagentSetting } from '@/renderer/pages/conversation/Messages/acp/MessageSubagentGroup';
import { useLatestTurnSetting } from '@/renderer/pages/conversation/Messages/acp/useTurnSettings';
import { TurnSettingTag } from '@/renderer/pages/conversation/Messages/components/MessageToolGroupSummary';
import styles from './BackgroundActivity.module.css';
import type { BackgroundStep } from './activityStore';

const REFRESH_MS = 5000;

/** The current time, kept fresh while something that shows elapsed time is on screen. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), REFRESH_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** "for 12 min": how long something has been going on. */
export function useElapsedText(): (since: number, now: number) => string {
  const { t } = useTranslation();
  return useCallback(
    (since, now) => {
      const seconds = Math.max(0, Math.round((now - since) / 1000));
      if (seconds < 60) return t('conversation.backgroundActivity.forSeconds', { n: seconds });
      if (seconds < 3600) return t('conversation.backgroundActivity.forMinutes', { n: Math.floor(seconds / 60) });
      return t('conversation.backgroundActivity.forHours', { n: Math.floor(seconds / 3600) });
    },
    [t]
  );
}

function StepLine({
  step,
  now,
  parent,
}: {
  step: BackgroundStep;
  now: number;
  parent?: TurnSetting;
}): React.ReactElement {
  const { t } = useTranslation();
  const elapsedText = useElapsedText();
  const [expanded, setExpanded] = useState(false);
  const kind =
    step.kind === 'subagent'
      ? t('conversation.subagent.label')
      : step.kind === 'command'
        ? t('conversation.backgroundActivity.command')
        : '';
  const doing = step.kind === 'subagent' ? step.latest || t('conversation.subagent.starting') : '';
  const label = [kind, step.title, doing].filter(Boolean).join(' · ');
  const setting = useSubagentSetting(step, parent);
  const showSetting = step.kind === 'subagent' && Boolean(setting.text);
  const toggle = (): void => setExpanded((value) => !value);
  return (
    <div data-testid='background-step' data-kind={step.kind}>
      <div
        className={styles.step}
        role='button'
        tabIndex={0}
        aria-expanded={expanded}
        title={label}
        data-testid='background-step-header'
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter') toggle();
        }}
      >
        <span className={classNames(styles.stepArrow, expanded && styles.stepArrowOpen)}>
          <Right theme='outline' size='12' />
        </span>
        <span className={styles.stepLabel}>{label}</span>
        {showSetting && <TurnSettingTag text={setting.text} note={setting.note} />}
        {step.startedAt > 0 && <span className={styles.stepTime}>{elapsedText(step.startedAt, now)}</span>}
      </div>
      {expanded && (
        <div className={styles.stepBody} data-testid='background-step-body'>
          {/* The line above may be cut short; here everything is shown in full. */}
          <div>{label}</div>
          {showSetting && <div>{setting.text}</div>}
          {step.text && <pre className={styles.stepText}>{step.text}</pre>}
          {step.notice && <pre className={styles.stepText}>{step.notice}</pre>}
        </div>
      )}
    </div>
  );
}

/**
 * The sub-agents and background commands that still run, one quiet line each; a click shows the whole task or
 * command. Used by the tab bar's activity panel and above the send box of the conversation itself. Given the
 * conversation, a sub-agent line also shows the model and effort it runs with.
 */
export default function BackgroundStepList({
  steps,
  conversationId,
}: {
  steps: BackgroundStep[];
  conversationId?: string;
}): React.ReactElement {
  const now = useNow();
  const parent = useLatestTurnSetting(conversationId);
  return (
    <div>
      {steps.map((step) => (
        <StepLine key={step.key} step={step} now={now} parent={parent} />
      ))}
    </div>
  );
}
