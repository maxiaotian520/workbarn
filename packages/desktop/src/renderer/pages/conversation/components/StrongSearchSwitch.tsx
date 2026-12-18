import React, { createContext, useContext, useState } from 'react';
import { Message, Switch, Tooltip, Typography } from '@arco-design/web-react';
import { Search } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { ipcBridge } from '@/common';
import { refreshConversationCache } from '@renderer/pages/conversation/utils/conversationCache';

/** Root `extra` key of 「强力搜索」; the main process attaches the strong search rules to every message while it is on. */
export const STRONG_SEARCH_KEY = 'workbarn_strong_search';

/** Root conversation whose 「强力搜索」 the send box under it shows; pages without it (team chats) show no switch. */
export const StrongSearchRootContext = createContext<{
  root: { id: string; extra?: unknown };
  testId?: string;
} | null>(null);

/** Whether 「强力搜索」 is on for a conversation (read from its root). */
export const isStrongSearch = (row: { extra?: unknown } | null | undefined): boolean =>
  ((row?.extra ?? {}) as Record<string, unknown>)[STRONG_SEARCH_KEY] === true;

/** Stores 「强力搜索」 on the root conversation, so it survives restarts and covers every later part. */
export async function setStrongSearch(rootId: string, on: boolean): Promise<void> {
  await ipcBridge.conversation.update.invoke({
    id: rootId,
    updates: { extra: { [STRONG_SEARCH_KEY]: on } },
    merge_extra: true,
  } as Parameters<typeof ipcBridge.conversation.update.invoke>[0]);
}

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
}: {
  root: { id: string; extra?: unknown };
  testId?: string;
}): React.ReactElement {
  const { t } = useTranslation();
  const [choice, setChoice] = useState<{ root: string; on: boolean } | null>(null);
  const on = choice?.root === root.id ? choice.on : isStrongSearch(root);
  const change = (value: boolean): void => {
    const rootId = root.id;
    setChoice({ root: rootId, on: value });
    // One retry; if it still fails the switch goes back to what is stored and says so.
    void setStrongSearch(rootId, value)
      .catch(() => setStrongSearch(rootId, value))
      .then(
        () => refreshConversationCache(rootId),
        () => {
          setChoice(null);
          Message.error(t('conversation.strongSearch.saveFailed'));
        }
      )
      .catch((): undefined => undefined);
  };
  return <StrongSearchControl on={on} onChange={change} testId={testId} />;
}

/** The switch for the conversation the surrounding page provides, or nothing (team chats, mobile, read-only). */
export function StrongSearchSendBoxSwitch(): React.ReactElement | null {
  const slot = useContext(StrongSearchRootContext);
  return slot ? <StrongSearchSwitch root={slot.root} testId={slot.testId} /> : null;
}
