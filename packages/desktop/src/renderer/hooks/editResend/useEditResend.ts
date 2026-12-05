import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { ipcBridge } from '@/common';
import type { IMessageText, TMessage } from '@/common/chat/chatLib';
import type { TChatConversation } from '@/common/config/storage';
import { stripWorkbarnContext } from '@/common/platformTypes';
import { localFileRef } from '@/common/types/chatFile';
import { uuid } from '@/common/utils';
import { parseFileMarker } from '@/renderer/pages/conversation/Messages/components/fileMarker';
import { useMessageList } from '@/renderer/pages/conversation/Messages/hooks';
import { getConversationOrNull } from '@/renderer/pages/conversation/utils/conversationCache';
import { useConversationOpener } from '@/renderer/hooks/context/ConversationOpenContext';
import { emitter } from '@/renderer/utils/emitter';
import { useThreadRerun } from '@/renderer/components/agentThread/ThreadRerunContext';
import {
  addEditedTurn,
  buildEditedInput,
  buildTranscriptHint,
  GROUP_EDIT_HINT,
  REPLACE_LATEST_HINT,
} from './editedTurns';
import { useGroupEdit } from './GroupEditContext';

export type EditResendRequest = {
  message: IMessageText;
  /** The edited prompt as the user typed it. */
  text: string;
  /** Absolute paths of the files attached to the original message (kept on re-run). */
  files: string[];
  /** The latest user message: replace it in place; otherwise re-run in a new conversation. */
  isLatest: boolean;
};

/** The visible text of a chat message (no memory block or file marker), or null for non-text rows. */
export const messageText = (message: TMessage): string | null => {
  if (message.type !== 'text' || message.hidden) return null;
  const raw = typeof message.content.content === 'string' ? message.content.content : '';
  const text = parseFileMarker(stripWorkbarnContext(raw), message.position === 'right').text.trim();
  return text || null;
};

/** A member of a team: the backend takes its messages only through the Team API (`extra.teamId`). */
export const isTeamConversation = (conversation: TChatConversation): boolean => {
  const teamId = (conversation.extra as { teamId?: unknown } | undefined)?.teamId;
  return typeof teamId === 'string' && teamId.trim() !== '';
};

/**
 * "Edit and re-run" for a user message.
 * - In a team's group chat (GroupEditContext): re-run in place through the Team API, latest or earlier alike. Members
 *   are team-owned conversations; the backend refuses an ordinary send to a copy of one ("Forbidden").
 * - Latest message: hide the old turn and let the send box stop (if needed) and re-send.
 * - Earlier message of a team member's own conversation (team side-by-side view): the same, in place; its send box
 *   sends through the Team API. A copy of a team conversation cannot be sent to at all.
 * - Earlier message, in a view that shows the conversation as a thread (ThreadRerunContext): re-run in place, the
 *   message and everything after it are replaced and the conversation stays one (useAgentThread.rerunFrom).
 * - Earlier message elsewhere: clone the conversation's settings into a fresh one (no CLI session),
 *   send the edited prompt with the earlier turns as hidden context; the original stays.
 */
export function useEditResend(conversationId: string | undefined): (request: EditResendRequest) => Promise<void> {
  const navigate = useNavigate();
  const opener = useConversationOpener();
  const list = useMessageList();
  const rerun = useThreadRerun();
  const groupEdit = useGroupEdit();
  return useCallback(
    async ({ message, text, files, isLatest }: EditResendRequest) => {
      if (groupEdit) {
        await groupEdit({ message, text, files: files.map(localFileRef) });
        return;
      }
      if (!conversationId) throw new Error('Conversation is not ready.');
      // An earlier message, in a conversation shown as a thread: re-run in place, the conversation stays one.
      if (!isLatest && rerun && message.created_at) {
        await rerun({
          partId: conversationId,
          cutoff: message.created_at,
          text,
          files: files.map(localFileRef),
        });
        return;
      }
      if (isLatest) {
        addEditedTurn(conversationId, { from: message.created_at ?? 0, until: Date.now() });
        emitter.emit('acp.edit.resend', {
          conversation_id: conversationId,
          input: buildEditedInput(text, REPLACE_LATEST_HINT),
          files: files.map(localFileRef),
        });
        return;
      }
      const source = await getConversationOrNull(conversationId);
      if (!source) throw new Error('Conversation not found.');
      if (isTeamConversation(source)) {
        addEditedTurn(conversationId, { from: message.created_at ?? 0, until: Date.now() });
        emitter.emit('acp.edit.resend', {
          conversation_id: conversationId,
          input: buildEditedInput(text, GROUP_EDIT_HINT),
          files: files.map(localFileRef),
        });
        return;
      }
      const cutoff = message.created_at ?? 0;
      const history = list
        .filter((row) => (row.created_at ?? 0) < cutoff && row.id !== message.id)
        .flatMap((row) => {
          const value = messageText(row);
          return value
            ? [{ role: row.position === 'right' ? ('user' as const) : ('assistant' as const), text: value }]
            : [];
        });
      const id = uuid();
      const now = Date.now();
      // The backend may assign its own id; always continue with the id it returns.
      const created = await ipcBridge.conversation.createWithConversation.invoke({
        conversation: {
          ...source,
          id,
          name: text.split('\n')[0].slice(0, 60) || source.name,
          created_at: now,
          modified_at: now,
          // A fresh CLI session: the re-run must not resume the original conversation's context.
          // A new conversation of its own: not a later part of the source's agent-switch chain.
          extra:
            source.type === 'acp' || source.type === 'antigravity'
              ? {
                  ...source.extra,
                  acp_session_id: undefined,
                  acp_session_updated_at: undefined,
                  workbarn_thread: undefined,
                }
              : { ...source.extra, workbarn_thread: undefined },
        } as unknown as TChatConversation,
      });
      const targetId = created?.id || id;
      sessionStorage.setItem(
        `acp_initial_message_${targetId}`,
        JSON.stringify({ input: buildEditedInput(text, buildTranscriptHint(history)), files: files.map(localFileRef) })
      );
      emitter.emit('chat.history.refresh');
      // In the Messages page, an app's dock or the workbench, the new conversation opens in the same panel.
      if (opener) opener(targetId);
      else await navigate(`/conversation/${targetId}`);
    },
    [conversationId, groupEdit, list, navigate, opener, rerun]
  );
}
