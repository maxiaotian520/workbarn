import { useCallback, useMemo } from 'react';
import useSWR from 'swr';
import { ipcBridge } from '@/common';
import type { TChatConversation } from '@/common/config/storage';
import type { ImprovementCategory, ImprovementInfo } from '@/common/platformTypes';
import { emitter } from '@/renderer/utils/emitter';
import { foldThreads } from '@/renderer/components/agentThread/agentThread';
import { FIX_CATEGORY, improvementCategoryOf, platformConversations, platformRequest } from './workbenchModel';

export const CONVERSATIONS_KEY = 'workbarn.workbench.conversations';

/** Paths, categories and improvement conversations shown by the workbench. */
export function useWorkbenchData(): {
  info: ImprovementInfo | undefined;
  categories: ImprovementCategory[];
  conversations: TChatConversation[];
  /** Platform conversations from the normal sidebar that can be moved into the workbench. */
  importable: TChatConversation[];
  importPlatform: () => Promise<number>;
  addCategory: (name: string) => Promise<ImprovementCategory>;
  reloadConversations: () => Promise<unknown>;
} {
  const { data: info } = useSWR('workbarn.workbench.info', () => platformRequest<ImprovementInfo>('improvementInfo'));
  const { data: categories, mutate: setCategories } = useSWR('workbarn.workbench.categories', () =>
    platformRequest<ImprovementCategory[]>('improvementCategories')
  );
  const { data: all, mutate: reloadConversations } = useSWR(
    CONVERSATIONS_KEY,
    async () => (await ipcBridge.database.getUserConversations.invoke({ limit: 10000 }))?.items ?? [],
    { refreshInterval: 15000 }
  );
  // A conversation continued by another agent is one entry (its root), dated by its newest part.
  const conversations = useMemo(
    () => foldThreads(all ?? []).filter((row) => Boolean(improvementCategoryOf(row))),
    [all]
  );
  const importable = useMemo(() => (info ? platformConversations(all ?? [], info.root) : []), [all, info]);
  const importPlatform = useCallback(async (): Promise<number> => {
    let moved = 0;
    for (const row of importable) {
      // Only the category marker is added; history, agent session and project stay as they are.
      await ipcBridge.conversation.update.invoke({
        id: row.id,
        updates: { extra: { workbarn_improvement: FIX_CATEGORY } } as Partial<TChatConversation>,
        merge_extra: true,
      });
      moved += 1;
    }
    if (moved) {
      await reloadConversations();
      emitter.emit('chat.history.refresh');
    }
    return moved;
  }, [importable, reloadConversations]);
  const addCategory = useCallback(
    async (name: string): Promise<ImprovementCategory> => {
      const result = await platformRequest<{ category: ImprovementCategory; categories: ImprovementCategory[] }>(
        'improvementCategoryAdd',
        { name }
      );
      await setCategories(result.categories, { revalidate: false });
      return result.category;
    },
    [setCategories]
  );
  return {
    info,
    categories: categories ?? [],
    conversations,
    importable,
    importPlatform,
    addCategory,
    reloadConversations: () => reloadConversations(),
  };
}
