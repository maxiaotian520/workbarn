import i18n from '@process/services/i18n';
import type { Notice } from './rules';
import { showNotification } from '@process/bridge/notificationBridge';

const TITLE: Record<Notice, string> = {
  done: 'conversation.taskLoop.notifyDone',
  waiting_user: 'conversation.taskLoop.notifyWaiting',
  closed: 'conversation.taskLoop.notifyClosed',
};

/** Windows notification for a finished, waiting or closed task; clicking it opens the conversation. */
export function notifyTask(kind: Notice, conversationId: string, name: string, snippet: string): void {
  void showNotification({
    title: i18n.t(TITLE[kind], { name: name || conversationId }),
    body: snippet.replace(/\s+/g, ' ').trim() || name,
    conversation_id: conversationId,
  }).catch((error: unknown) => console.warn('[TaskLoop] notification failed:', error));
}
