import { useCallback, useState } from 'react';
import { Message } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { isTempChat } from '@/common/chat/agentHandOff';
import { refreshConversationCache } from '@renderer/pages/conversation/utils/conversationCache';
import { setTempChat } from '@renderer/pages/conversation/utils/tempChat';

export type TempChat = { on: boolean; setOn: (on: boolean) => void };

/**
 * 「临时聊天」 of a conversation: the agent answers without the earlier conversation and without Workbarn memory. The
 * local choice counts at once, before the root reloads, so a message sent right after the click already follows it.
 * `save` stores it elsewhere than on the root (a group chat stores it on every member).
 */
export default function useTempChat(
  root: { id: string; extra?: unknown } | null | undefined,
  save: (rootId: string, on: boolean) => Promise<unknown> = setTempChat
): TempChat {
  const { t } = useTranslation();
  const [choice, setChoice] = useState<{ root: string; on: boolean } | null>(null);
  const rootId = root?.id;
  const on = root ? (choice?.root === root.id ? choice.on : isTempChat(root)) : false;
  const setOn = useCallback(
    (value: boolean) => {
      if (!rootId) return;
      setChoice({ root: rootId, on: value });
      // One retry; if it still fails the switch goes back to what is stored and says so.
      void save(rootId, value)
        .catch(() => save(rootId, value))
        .then(
          () => refreshConversationCache(rootId),
          () => {
            setChoice(null);
            Message.error(t('conversation.tempChat.saveFailed'));
          }
        )
        .catch((): undefined => undefined);
    },
    [rootId, save, t]
  );
  return { on, setOn };
}
