import type { IAskQuestion } from '@/common/chat/chatLib';
import { Button, Card, Checkbox, Radio } from '@arco-design/web-react';
import { CheckOne } from '@icon-park/react';
import React, { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
// The permission panel's stylesheet supplies the shared card chrome; own.* adds
// the question-specific pieces (option rows with secondary description lines),
// built on the same tokens so the two cards read as siblings (user feedback,
// 2026-08-04: same style family, and long text must wrap instead of clipping).
import styles from '../components/MessagePermission/PermissionRequestPanel.module.css';
import { emptyQuestionDraft, isQuestionAnswered, type QuestionDraft } from './askCard';
import own from './QuestionCard.module.css';
import QuestionTextField from './QuestionTextField';

/** No option chosen yet (Arco's Radio.Group stays controlled with a value that matches no option). */
const NO_CHOICE = '__workbarn_no_choice__';

/** A question as the card shows it; `options` may be missing or empty (answered in the user's own words). */
export type CardQuestion = Omit<IAskQuestion, 'options'> & { options?: IAskQuestion['options'] };

type QuestionCardProps = {
  questions: CardQuestion[];
  /**
   * When the answers may be submitted: `all` once every question has an answer, `any` once one of them has
   * (the others are sent as left open).
   */
  require: 'all' | 'any';
  /** The outcome shown in place of the buttons; null while the card can still be answered. */
  status: 'answered' | 'declined' | null;
  /** An answer is on its way: the card cannot be changed or sent again. */
  busy?: boolean;
  dismissLabel: string;
  onSubmit: (drafts: QuestionDraft[]) => void;
  onDismiss: () => void;
};

/**
 * The question card itself: for every question its options (one or several to pick) and a field for the user's
 * own words, typed or dictated. What an answer does (the native `ask` channel, or a message in the chat) is up to
 * the caller; so is whether every question must be answered.
 */
const QuestionCard: React.FC<QuestionCardProps> = ({
  questions,
  require,
  status,
  busy = false,
  dismissLabel,
  onSubmit,
  onDismiss,
}) => {
  const { t } = useTranslation();
  const [drafts, setDrafts] = useState<QuestionDraft[]>(() => questions.map(emptyQuestionDraft));

  const updateDraft = useCallback((index: number, patch: Partial<QuestionDraft>) => {
    setDrafts((previous) => previous.map((draft, i) => (i === index ? { ...draft, ...patch } : draft)));
  }, []);

  if (!questions.length) return null;

  const locked = status !== null || busy;
  const answeredCount = drafts.filter(isQuestionAnswered).length;
  const canSubmit = !locked && (require === 'all' ? answeredCount === questions.length : answeredCount > 0);
  const submit = (): void => {
    if (canSubmit) onSubmit(drafts);
  };

  return (
    <Card className={styles.card} bordered={false} data-testid='message-question'>
      <div className={styles.panel}>
        {questions.map((q, qi) => {
          const d = drafts[qi] ?? emptyQuestionDraft();
          const options = q.options ?? [];
          // Wire spelling is multi_select (the ws relay snake_cases all keys).
          const multi = q.multiSelect === true || q.multi_select === true;
          return (
            <div key={qi} className={own.questionBlock} data-testid={`message-question-item-${qi}`}>
              {q.header ? <div className={own.header}>{q.header}</div> : null}
              <div className={own.question}>{q.question}</div>
              {options.length === 0 ? null : multi ? (
                <Checkbox.Group
                  className={own.optionList}
                  value={d.labels}
                  onChange={(labels) => updateDraft(qi, { labels: labels as string[] })}
                  disabled={locked}
                >
                  {options.map((opt) => (
                    <Checkbox
                      key={opt.label}
                      className={own.optionRow}
                      value={opt.label}
                      data-testid={`message-question-option-${qi}-${opt.label}`}
                    >
                      <span className={own.optionText}>
                        <span className={own.optionLabel}>{opt.label}</span>
                        {opt.description ? <span className={own.optionDesc}>{opt.description}</span> : null}
                      </span>
                    </Checkbox>
                  ))}
                </Checkbox.Group>
              ) : (
                <Radio.Group
                  className={own.optionList}
                  value={d.labels[0] ?? NO_CHOICE}
                  onChange={(value: string) => updateDraft(qi, { labels: [value] })}
                  disabled={locked}
                >
                  {options.map((opt) => (
                    <Radio
                      key={opt.label}
                      className={own.optionRow}
                      value={opt.label}
                      // A second click on the chosen option takes the choice back, so the user's own words can
                      // stand alone (a radio cannot be unchecked otherwise).
                      onClick={(event) => {
                        if (locked || d.labels[0] !== opt.label) return;
                        // Without this the label would click its radio again and pick the option right back.
                        event.preventDefault();
                        updateDraft(qi, { labels: [] });
                      }}
                      data-testid={`message-question-option-${qi}-${opt.label}`}
                    >
                      <span className={own.optionText}>
                        <span className={own.optionLabel}>{opt.label}</span>
                        {opt.description ? <span className={own.optionDesc}>{opt.description}</span> : null}
                      </span>
                    </Radio>
                  ))}
                </Radio.Group>
              )}
              <QuestionTextField
                value={d.text}
                onChange={(text) => updateDraft(qi, { text })}
                disabled={locked}
                placeholder={t('messages.askTextPlaceholder')}
                onEnter={submit}
                testId={`message-question-text-${qi}`}
              />
            </div>
          );
        })}
        {status === null ? (
          // Plain Arco buttons on purpose: styles.optionButton resets the button
          // chrome to a transparent full-width list row (for permission option
          // lists), which turned the primary submit into white-on-white.
          <div className={own.actions}>
            <Button
              type='primary'
              size='small'
              disabled={!canSubmit}
              loading={busy}
              onClick={submit}
              data-testid='message-question-submit'
            >
              {t('messages.askSubmit')}
            </Button>
            <Button size='small' disabled={busy} onClick={onDismiss} data-testid='message-question-decline'>
              {dismissLabel}
            </Button>
          </div>
        ) : (
          <div
            className={`${styles.feedback} ${styles.success}`}
            role='status'
            aria-live='polite'
            data-testid='message-question-status'
          >
            <CheckOne theme='outline' size='16' aria-hidden='true' />
            <span>{status === 'answered' ? t('messages.askAnswered') : t('messages.askDeclined')}</span>
          </div>
        )}
      </div>
    </Card>
  );
};

export default QuestionCard;
