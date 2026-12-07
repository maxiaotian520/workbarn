import React from 'react';
import { Popover, Tag, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { autoNoteOf, type AutoNote } from './autoAgent';

/** One part of a conversation as the Auto tag lists it. */
type TaggedPart = { id: string; name: string; conversation: { extra?: unknown } };

/** The reason shown for a part: the rule in the user's language, or the brain's own words. */
export function autoReasonText(note: AutoNote, t: TFunction): string {
  const rule = note.workbarn_auto_rule;
  if (rule === 'image' || rule === 'quota' || rule === 'progress') return t(`conversation.auto.rule.${rule}`);
  return note.workbarn_auto_reason || t('conversation.auto.rule.brain');
}

/**
 * A small "Auto" tag beside the agent switcher of an Auto conversation (or one with parts Auto chose); its popover
 * says, for every part Auto chose, which agent answers and why.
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
  const chosen = parts.flatMap((part) => {
    const note = autoNoteOf(part.conversation);
    return note ? [{ id: part.id, name: part.name, reason: autoReasonText(note, t) }] : [];
  });
  if (!active && !chosen.length) return null;
  const content = (
    <div className='flex flex-col gap-4px max-w-320px' data-testid={`${testId}-reasons`}>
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
      <Tag size='small' color={active ? 'arcoblue' : 'gray'} className='shrink-0 cursor-default' data-testid={testId}>
        {t('conversation.auto.label')}
      </Tag>
    </Popover>
  );
}
