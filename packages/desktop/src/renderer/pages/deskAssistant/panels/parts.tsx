import React, { useEffect, useRef, useState } from 'react';
import { Button, type ButtonProps } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { DotTone, StatusLine } from './statusText';
import styles from '../DeskAssistant.module.css';

/** The small pieces the panels are built from. They only draw; what they show comes from the hooks. */

const cx = (...names: Array<string | string[] | false | undefined>): string => names.flat().filter(Boolean).join(' ');

/** A double-click on a control is for that control: it must not open the row in the main window. */
export const keepDoubleClick = (event: React.MouseEvent): void => event.stopPropagation();

type PanelButtonProps = Omit<ButtonProps, 'type' | 'size'> & {
  /** `main`: the one action that matters in its row; `ghost`: a quiet text action; default: an outlined button. */
  variant?: 'default' | 'main' | 'ghost';
  /** As tall as the input beside it. */
  tall?: boolean;
  'data-testid'?: string;
};

/** A button of the panel, drawn the panel's way whatever Arco's own button styles say. */
export const PanelButton: React.FC<PanelButtonProps> = ({ variant = 'default', tall, className, ...rest }) => (
  <Button
    {...rest}
    size='mini'
    className={cx(
      styles.btn,
      variant === 'main' && styles.btnMain,
      variant === 'ghost' && styles.btnGhost,
      tall && styles.btnTall,
      className
    )}
    onDoubleClick={keepDoubleClick}
  />
);

/** A panel button for an action that takes a moment: it shows as busy until the promise `onRun` returns settles. */
export const AsyncPanelButton: React.FC<Omit<PanelButtonProps, 'onClick' | 'loading'> & { onRun: () => unknown }> = ({
  onRun,
  ...rest
}) => {
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const run = (): void => {
    if (busy) return;
    const done = onRun();
    if (!(done instanceof Promise)) return;
    setBusy(true);
    void done
      .catch((): undefined => undefined)
      .finally(() => {
        // The row may be gone by now (the action removed it).
        if (mounted.current) setBusy(false);
      });
  };
  return <PanelButton {...rest} loading={busy} onClick={run} />;
};

/** The title of a group of rows ("waiting for you", "usage"), with an optional quiet action at its right. */
export const Group: React.FC<{ title: string; action?: React.ReactNode }> = ({ title, action }) => (
  <div className={styles.group} role='heading' aria-level={3}>
    <span>{title}</span>
    {action}
  </div>
);

/** The line of numbers on top of a panel ("to reply 3 … unread 12"). */
export const Summary: React.FC<{ left: string; right?: string; onOpen?: () => void }> = ({ left, right, onOpen }) => (
  <div className={styles.summary} data-testid='desk-summary' onDoubleClick={onOpen}>
    <span data-testid='desk-summary-left'>{left}</span>
    {right ? <span data-testid='desk-summary-right'>{right}</span> : null}
  </div>
);

const DOT_CLASS: Record<DotTone, string | undefined> = {
  ok: styles.dotOk,
  warn: styles.dotWarn,
  danger: styles.dotDanger,
  idle: undefined,
};

/** The state dot before a status text; the text beside it always says the same in words. */
export const Dot: React.FC<{ tone: DotTone }> = ({ tone }) => (
  <span className={cx(styles.dot, DOT_CLASS[tone])} data-tone={tone} aria-hidden='true' />
);

/** A thin progress bar. `label` names it for screen readers. */
export const Bar: React.FC<{
  percent: number;
  label: string;
  tone?: 'normal' | 'warning' | 'danger';
  testId?: string;
}> = ({ percent, label, tone = 'normal', testId }) => {
  const value = Math.min(100, Math.max(0, Math.round(percent)));
  return (
    <span
      className={styles.bar}
      role='progressbar'
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      data-tone={tone}
      data-testid={testId}
    >
      <span
        className={cx(styles.barFill, tone === 'warning' && styles.barWarn, tone === 'danger' && styles.barDanger)}
        style={{ width: `${value}%` }}
      />
    </span>
  );
};

/** Three rows of the same height while a list is read for the first time. */
export const Skeleton: React.FC = () => {
  const { t } = useTranslation();
  return (
    <div className={styles.skeleton} role='status' aria-label={t('desk.loading')} data-testid='desk-skeleton'>
      {[0, 1, 2].map((row) => (
        <div key={row} className={styles.skeletonRow} data-testid='desk-skeleton-row'>
          <span className={cx(styles.skeletonLine, styles.skeletonTitle)} />
          <span className={styles.skeletonLine} />
        </div>
      ))}
    </div>
  );
};

/** What a list says when it has nothing to show, in words about that list. */
export const Empty: React.FC<{ text: string }> = ({ text }) => (
  <div className={styles.empty} data-testid='desk-empty'>
    {text}
  </div>
);

/** Why a list could not be read, with a way to try again. What was read before stays on screen below it. */
export const LoadError: React.FC<{ id: string; reason: string; onRetry: () => void }> = ({ id, reason, onRetry }) => {
  const { t } = useTranslation();
  return (
    <div className={cx(styles.status, styles.statusError)} role='alert' data-testid={`desk-${id}-error`}>
      <span className={styles.statusText}>{t('desk.loadFailed', { reason })}</span>
      <PanelButton variant='ghost' onClick={onRetry} data-testid={`desk-${id}-retry`}>
        {t('desk.retry')}
      </PanelButton>
    </div>
  );
};

const TONE_CLASS: Record<StatusLine['tone'], string> = {
  normal: styles.statusNormal,
  success: styles.statusSuccess,
  error: styles.statusError,
};

/** One line under a row: how its last instruction or operation went, with an optional action (try again). */
export const Status: React.FC<{ line?: StatusLine; testId: string; action?: React.ReactNode }> = ({
  line,
  testId,
  action,
}) =>
  line ? (
    <div className={cx(styles.status, TONE_CLASS[line.tone])} role={line.tone === 'error' ? 'alert' : undefined}>
      <span className={styles.statusText} data-testid={testId} title={line.text}>
        {line.text}
      </span>
      {action}
    </div>
  ) : null;
