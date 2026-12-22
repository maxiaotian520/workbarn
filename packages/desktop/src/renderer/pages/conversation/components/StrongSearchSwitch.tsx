import React, { createContext, useContext, useState } from 'react';
import { Message, Switch, Tooltip, Typography } from '@arco-design/web-react';
import { Search } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { refreshConversationCache } from '@renderer/pages/conversation/utils/conversationCache';
import { isStrongSearch, setStrongSearch, STRONG_SEARCH_KEY } from '@renderer/pages/conversation/utils/strongSearch';

export { isStrongSearch, setStrongSearch, STRONG_SEARCH_KEY };

type StrongSearchSlot = {
  root: { id: string; extra?: unknown };
  testId?: string;
  /** Conversations that keep the same value: the other members of a team (its Leader's conversation is the root). */
  alsoIds?: string[];
  /** After a change is stored, for pages that load the root under a cache key of their own. */
  onSaved?: () => unknown;
};

/** Root conversation whose 「强力搜索」 the send box under it shows; pages without it show no switch. */
export const StrongSearchRootContext = createContext<StrongSearchSlot | null>(null);

/** The 「强力搜索」 control itself (icon, label, switch); the start page keeps its value until the conversation exists. */
export function StrongSearchControl({
  on,
  onChange,
  testId = 'strong-search-switch',
}: {
  on: boolean;
  onChange: (value: boolean) => void;
  testId?: string;
}): React.ReactElement {
  const { t } = useTranslation();
  return (
    <Tooltip content={t('conversation.strongSearch.tooltip')}>
      <span className='inline-flex items-center gap-6px text-t-secondary' data-testid={testId}>
        <Search theme='outline' size='14' fill='currentColor' />
        <Typography.Text className='text-12px whitespace-nowrap'>
          {t('conversation.strongSearch.label')}
        </Typography.Text>
        <Switch size='small' checked={on} onChange={onChange} aria-label={t('conversation.strongSearch.label')} />
      </span>
    </Tooltip>
  );
}

/**
 * The 「强力搜索」 switch of a conversation, shown in its send box. On: questions that need information from outside the
 * conversation are researched without a token budget (parallel agents, local-language sources worldwide, checked
 * citations). Off: the ordinary budgeted search. The local choice shows at once, before the root reloads.
 */
export default function StrongSearchSwitch({
  root,
  testId = 'strong-search-switch',
  alsoIds = [],
  onSaved,
}: StrongSearchSlot): React.ReactElement {
  const { t } = useTranslation();
  const [choice, setChoice] = useState<{ root: string; on: boolean } | null>(null);
  const on = choice?.root === root.id ? choice.on : isStrongSearch(root);
  const change = (value: boolean): void => {
    const rootId = root.id;
    setChoice({ root: rootId, on: value });
    const save = (): Promise<unknown> => Promise.all([rootId, ...alsoIds].map((id) => setStrongSearch(id, value)));
    // One retry; if it still fails the switch goes back to what is stored and says so.
    void save()
      .catch(save)
      .then(
        () => Promise.all([refreshConversationCache(rootId), onSaved?.()]),
        () => {
          setChoice(null);
          Message.error(t('conversation.strongSearch.saveFailed'));
        }
      )
      .catch((): undefined => undefined);
  };
  return <StrongSearchControl on={on} onChange={change} testId={testId} />;
}

/** The switch for the conversation the surrounding page provides, or nothing (mobile, read-only). */
export function StrongSearchSendBoxSwitch(): React.ReactElement | null {
  const slot = useContext(StrongSearchRootContext);
  return slot ? <StrongSearchSwitch {...slot} /> : null;
}
