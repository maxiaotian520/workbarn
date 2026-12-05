import React, { useRef } from 'react';
import { Input } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { CommandStatus } from '../hooks/useDeskCommands';
import type { DeskCompose } from '../hooks/useDeskCompose';
import { Dot, keepDoubleClick, PanelButton, Status } from './parts';
import { isFailedCommand, type DotTone, type StatusLine } from './statusText';
import styles from '../DeskAssistant.module.css';

export type DeskRowProps = {
  /** The row's test id. */
  testId: string;
  title: string;
  /** Draws the title in the secondary colour (a switched-off task). */
  muted?: boolean;
  /** At the right of the first line: how long ago, or how long it has been running. */
  time?: string;
  /** Controls at the right of the first line (a switch, a main button). They never move the title. */
  headActions?: React.ReactNode;
  /** State dot before the second line. */
  dot?: DotTone;
  /** Second line: where it is from, or what state it is in. */
  sub?: string;
  /** Controls at the right of the second line. */
  actions?: React.ReactNode;
  /** Third line: a summary or the reason. */
  detail?: string;
  /** Below the lines: the input box when it is open, and status lines. */
  children?: React.ReactNode;
  /** Double-click, or Enter while the row has the keyboard: open it in the main window. */
  onOpen?: () => void;
  /**
   * A single click on the row itself (not on its controls or in its input): show it in the conversation window.
   * It is acted on at once. A double-click therefore opens that window first and the main window right after it;
   * the conversation then moves to the main window and its small window closes.
   */
  onSelect?: () => void;
  /** The row is the one shown in the conversation window. */
  selected?: boolean;
};

/** A click on a button, a switch or in the input box is for that control, not for the row. */
const onControl = (event: React.MouseEvent): boolean =>
  event.target instanceof Element && event.target.closest('[data-desk-control]') !== null;

/**
 * One flat row of a list: a bold title, up to two quieter lines, and its controls at the right. Rows are told apart
 * by a hairline, not by boxes. Double-clicking the row opens it in the main window; double-clicks on its controls
 * and inside its input box do not.
 */
const DeskRow: React.FC<DeskRowProps> = ({
  testId,
  title,
  muted,
  time,
  headActions,
  dot,
  sub,
  actions,
  detail,
  children,
  onOpen,
  onSelect,
  selected,
}) => {
  return (
    <div
      className={`${styles.row} ${selected ? styles.rowSelected : ''}`}
      role='listitem'
      tabIndex={onOpen ? 0 : undefined}
      aria-current={selected ? 'true' : undefined}
      data-selected={selected ? 'true' : undefined}
      data-testid={testId}
      onClick={(event) => {
        // The second click of a double-click is not another choice: that one opens the main window.
        if (!onSelect || onControl(event) || event.detail > 1) return;
        onSelect();
      }}
      onDoubleClick={(event) => {
        if (onControl(event)) return;
        onOpen?.();
      }}
      onKeyDown={(event) => {
        // Enter on the row itself, not on a button or in the input inside it.
        if (event.key === 'Enter' && event.target === event.currentTarget) onOpen?.();
      }}
    >
      <div className={styles.line}>
        <span className={`${styles.title} ${muted ? styles.titleMuted : ''}`} title={title}>
          {title}
        </span>
        {time ? <span className={styles.time}>{time}</span> : null}
        {headActions ? (
          <span className={styles.controls} data-desk-control onDoubleClick={keepDoubleClick}>
            {headActions}
          </span>
        ) : null}
      </div>
      {sub !== undefined || actions ? (
        <div className={styles.line}>
          {dot ? <Dot tone={dot} /> : null}
          <span className={styles.sub} title={sub}>
            {sub}
          </span>
          {actions ? (
            <span className={styles.controls} data-desk-control onDoubleClick={keepDoubleClick}>
              {actions}
            </span>
          ) : null}
        </div>
      ) : null}
      {detail ? (
        <div className={styles.line}>
          <span className={styles.sub} title={detail}>
            {detail}
          </span>
        </div>
      ) : null}
      {/* The input box and the status lines: clicks there are theirs. */}
      {children ? <div data-desk-control>{children}</div> : null}
    </div>
  );
};

export default DeskRow;

type InstructionProps = {
  /** The row's item id (see `taskItemId`, `reminderItemId`). */
  id: string;
  compose: DeskCompose;
  /** The state of the row's last instruction. */
  status: CommandStatus | undefined;
  /** That state in words (see `commandStatusLine`). */
  line: StatusLine | undefined;
  /** Sends the text; resolves to whether it was delivered. */
  onSend: (text: string) => Promise<boolean>;
  placeholder: string;
  sendLabel: string;
};

/**
 * What goes under a row that takes instructions: its input box while it is the open one, and how its last
 * instruction went. A delivered instruction closes the box and clears its text; a failed one stays, with the reason
 * and a way to try again.
 */
export const Instruction: React.FC<InstructionProps> = ({
  id,
  compose,
  status,
  line,
  onSend,
  placeholder,
  sendLabel,
}) => {
  const open = compose.openId === id;
  const failed = isFailedCommand(status);
  const send = (): void => {
    const text = compose.draft(id).trim();
    if (!text || status?.phase === 'sending') return;
    void onSend(text).then((delivered) => {
      if (!delivered) return;
      compose.clearDraft(id);
      compose.close(id);
    });
  };
  if (!open) return <Status line={line} testId={`desk-status-${id}`} />;
  return (
    <>
      <ComposeBox
        id={id}
        value={compose.draft(id)}
        onChange={(text) => compose.setDraft(id, text)}
        onSend={send}
        sending={status?.phase === 'sending'}
        placeholder={placeholder}
        sendLabel={sendLabel}
        failure={failed ? line : undefined}
      />
      {failed ? null : <Status line={line} testId={`desk-status-${id}`} />}
    </>
  );
};

type ComposeBoxProps = {
  /** Names the input, the send button and the status line in tests (the row's item id). */
  id: string;
  value: string;
  onChange: (text: string) => void;
  /** Sends what is typed. */
  onSend: () => void;
  /** This row's instruction is on its way: only this box is locked meanwhile. */
  sending: boolean;
  placeholder: string;
  sendLabel: string;
  /** The instruction did not go through: shown here with a way to try again; the text stays. */
  failure?: StatusLine;
};

/**
 * The input box that opens under a row on demand: one line and a send button. Enter sends, except while an input
 * method is choosing a word (the Enter that confirms the candidate must not send half a sentence).
 */
export const ComposeBox: React.FC<ComposeBoxProps> = ({
  id,
  value,
  onChange,
  onSend,
  sending,
  placeholder,
  sendLabel,
  failure,
}) => {
  const { t } = useTranslation();
  const composing = useRef(false);
  const ready = value.trim().length > 0 && !sending;

  return (
    <div onDoubleClick={keepDoubleClick}>
      <div
        className={styles.compose}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
        }}
      >
        <Input
          className={styles.composeInput}
          autoFocus
          value={value}
          placeholder={placeholder}
          disabled={sending}
          aria-label={placeholder}
          onChange={onChange}
          onPressEnter={(event) => {
            const native = event.nativeEvent as KeyboardEvent;
            if (composing.current || native.isComposing || event.keyCode === 229) return;
            if (ready) onSend();
          }}
          data-testid={`desk-input-${id}`}
        />
        <PanelButton
          variant='main'
          tall
          loading={sending}
          disabled={!ready && !sending}
          onClick={onSend}
          data-testid={`desk-send-${id}`}
        >
          {sendLabel}
        </PanelButton>
      </div>
      <Status
        line={failure}
        testId={`desk-status-${id}`}
        action={
          <PanelButton variant='ghost' disabled={!ready} onClick={onSend} data-testid={`desk-retry-${id}`}>
            {t('desk.retry')}
          </PanelButton>
        }
      />
    </div>
  );
};
