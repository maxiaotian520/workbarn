import { useCallback, useEffect, useRef, useState } from 'react';
import { Message } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { Assistant } from '@/common/types/agent/assistantTypes';
import type { ChatFileRef } from '@/common/types/chatFile';
import { refreshConversationCache } from '@renderer/pages/conversation/utils/conversationCache';
import type { Part } from './agentThread';
import {
  autoRequestOf,
  createAutoPreparer,
  isAutoThread,
  runAutoTurn,
  setThreadAuto,
  trackAutoParts,
  type AutoNote,
  type AutoPreparer,
} from './autoAgent';
import type { HandOffSettings } from './NextAgentSettings';
import useHandOffSettings from './useHandOffSettings';

/** What Auto asks the page to do when another brand answers: a new part starting with the message. */
export type AutoHandOff = (
  target: Assistant,
  payload: { input: string; files: ChatFileRef[]; settings: HandOffSettings; extra: AutoNote }
) => Promise<void>;

export type ThreadAuto = {
  /** Auto picks the agent, model and effort of every message of this conversation. */
  auto: boolean;
  /** Turns Auto on or off (stored on the root conversation). */
  setAuto: (on: boolean) => void;
  /**
   * Before each message: switches the model and effort of the current part, or hands the message to the other
   * brand's agent. Resolves true when the message was handed off (the send box must not send it itself), or the text
   * to send instead (a big job carries the hidden dispatcher note).
   */
  autoSend: (payload: { input: string; files: ChatFileRef[] }) => Promise<boolean | string>;
  /**
   * The send box draft changed (Auto conversations only): once it stays unchanged for a moment, the main process
   * prepares its decision in the background so the real send does not wait for the brain. Sends nothing.
   */
  prepareAuto: (draft: string) => void;
};

/**
 * The Auto mode of a conversation shown as a thread of parts (any page: chat, embedded chats, Messages page). The
 * flag lives on the root (`extra.workbarn_auto`); the local choice shows at once, before the root reloads.
 */
export default function useThreadAuto({
  root,
  parts,
  agents,
  handOff,
  onNoted,
}: {
  root: { id: string; extra?: unknown } | undefined;
  parts: Part[] | undefined;
  agents: Assistant[];
  handOff: AutoHandOff;
  /** The current part got a new Auto reason (reload it to show it). */
  onNoted?: (partId: string) => void;
}): ThreadAuto {
  const { t } = useTranslation();
  const handOffSettings = useHandOffSettings();
  const [choice, setChoice] = useState<{ root: string; on: boolean } | null>(null);
  const rootId = root?.id;
  const auto = root ? (choice?.root === root.id ? choice.on : isAutoThread(root)) : false;
  const setAuto = useCallback(
    (on: boolean) => {
      if (!rootId) return;
      setChoice({ root: rootId, on });
      // Stored on the root so it survives restarts. One retry; if it still fails the switch goes back to what is
      // stored and says so, so Auto never stays on (or off) behind the user's back.
      void setThreadAuto(rootId, on)
        .catch(() => setThreadAuto(rootId, on))
        .then(
          () => refreshConversationCache(rootId),
          () => {
            setChoice(null);
            Message.error(t('conversation.auto.saveFailed'));
          }
        )
        .catch((): undefined => undefined);
    },
    [rootId, t]
  );
  // A stop pressed in any part of an Auto conversation is an outcome signal for its latest decision.
  const partKey = (parts ?? []).map((part) => part.id).join(',');
  useEffect(() => {
    if (!rootId || !auto || !partKey) return;
    const partIds = partKey.split(',');
    trackAutoParts(rootId, partIds, true);
    return () => trackAutoParts(rootId, partIds, false);
  }, [rootId, auto, partKey]);

  const last = parts?.[parts.length - 1];
  const autoSend = useCallback(
    async ({ input, files }: { input: string; files: ChatFileRef[] }): Promise<boolean | string> => {
      if (!rootId || !last) return false;
      return runAutoTurn({
        rootId,
        part: last,
        agents,
        input,
        files,
        handOff: async (target, settings, note, sendInput) => {
          const defaults = await handOffSettings(target);
          Message.info(t('conversation.auto.handingOff', { name: target.name }));
          await handOff(target, {
            input: sendInput,
            files,
            settings: {
              model: settings?.model ?? defaults.model,
              thoughtLevel: settings?.thoughtLevel ?? defaults.thoughtLevel,
            },
            extra: note,
          });
        },
        onNoted: () => onNoted?.(last.id),
      });
    },
    [rootId, last, agents, handOffSettings, handOff, onNoted, t]
  );
  // Speculative triage: one preparer per mounted thread, debounced, at most one request in flight.
  // Created on first use: the send box (a child) reports its draft before this hook's own effects run.
  const preparer = useRef<AutoPreparer | null>(null);
  useEffect(
    () => () => {
      preparer.current?.dispose();
      preparer.current = null;
    },
    []
  );
  const prepareAuto = useCallback(
    (draft: string) => {
      preparer.current ??= createAutoPreparer();
      preparer.current.draft(auto && rootId && last && draft.trim() ? autoRequestOf(rootId, last, draft, []) : null);
    },
    [auto, rootId, last]
  );
  return { auto, setAuto, autoSend, prepareAuto };
}
