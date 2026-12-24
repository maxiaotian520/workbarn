import React from 'react';
import { Popover, Tag, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { autoBrandLabel } from '@/common/platformTypes';
import { autoNoteOf, useLatestAutoDecision, type AutoNote, type LatestAutoDecision } from './autoAgent';

/** One part of a conversation as the Auto tag lists it. */
type TaggedPart = { id: string; name: string; conversation: { extra?: unknown } };

/** The reason shown for a part: the rule in the user's language, or the brain's own words. */
export function autoReasonText(note: AutoNote, t: TFunction): string {
  const rule = note.workbarn_auto_rule;
  if (rule === 'image' || rule === 'quota' || rule === 'progress' || rule === 'followUp' || rule === 'short')
    return t(`conversation.auto.rule.${rule}`);
  return note.workbarn_auto_reason || t('conversation.auto.rule.brain');
}

/** What Auto did with the latest message: what it chose and why, or that it could not choose (and why not). */
export function latestDecisionText(decision: LatestAutoDecision, t: TFunction): string {
  if (decision.ruleHit === 'fallback') {
    const why = !decision.reason ? 'noAnswer' : /timed? ?out/i.test(decision.reason) ? 'timeout' : 'error';
    return t('conversation.auto.latest.fallback', { why: t(`conversation.auto.why.${why}`) });
  }
  const choice = [autoBrandLabel(decision.backend), decision.model, decision.effort].filter(Boolean).join(' · ');
  const reason = autoReasonText({ workbarn_auto_reason: decision.reason, workbarn_auto_rule: decision.ruleHit }, t);
  return t('conversation.auto.latest.chose', { choice, reason });
}

/**
 * A small "Auto" tag beside the agent switcher while Auto answers the conversation; its popover says, for every
 * part Auto chose, which agent answers and why. Switched back to a fixed agent, the tag goes away.
 */
export default function AutoReasonTag({
  parts,
  active,
  testId = 'auto-reason-tag',
}: {
  parts: TaggedPart[];
  /** Auto answers this conversation now. */
  active: boolean;
  testId?: string;
}): React.ReactElement | null {
  const { t } = useTranslation();
  // Parts are listed root first; Auto decisions are kept per root.
  const latest = useLatestAutoDecision(parts[0]?.id);
  const failed = latest?.ruleHit === 'fallback';
  const chosen = parts.flatMap((part) => {
    const note = autoNoteOf(part.conversation);
    return note ? [{ id: part.id, name: part.name, reason: autoReasonText(note, t) }] : [];
  });
  if (!active) return null;
  const content = (
    <div className='flex flex-col gap-4px max-w-320px' data-testid={`${testId}-reasons`}>
      {latest && (
        <>
          <Typography.Text bold className='text-12px'>
            {t('conversation.auto.latest.title')}
          </Typography.Text>
          <Typography.Text className='text-12px' type={failed ? 'warning' : undefined} data-testid={`${testId}-latest`}>
            {latestDecisionText(latest, t)}
          </Typography.Text>
        </>
      )}
      <Typography.Text bold className='text-12px'>
        {t('conversation.auto.reasonTitle')}
      </Typography.Text>
      {chosen.length ? (
        chosen.map((row) => (
          <Typography.Text key={row.id} className='text-12px'>
            {t('conversation.auto.partReason', { name: row.name, reason: row.reason })}
          </Typography.Text>
        ))
      ) : (
        <Typography.Text type='secondary' className='text-12px'>
          {t('conversation.auto.noReason')}
        </Typography.Text>
      )}
    </div>
  );
  return (
    <Popover content={content} trigger='hover' position='bottom'>
      <Tag
        size='small'
        color={failed ? 'orange' : 'arcoblue'}
        className='shrink-0 cursor-default'
        data-testid={testId}
        data-failed={failed ? 'true' : undefined}
      >
        {t('conversation.auto.label')}
      </Tag>
    </Popover>
  );
}
