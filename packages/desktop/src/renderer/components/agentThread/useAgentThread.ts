import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import useSWR, { mutate as globalMutate } from 'swr';
import { ipcBridge } from '@/common';
import type { TChatConversation } from '@/common/config/storage';
import type { Assistant } from '@/common/types/agent/assistantTypes';
import type { ChatFileRef } from '@/common/types/chatFile';
import { useManagedAgentRuntimeCatalog } from '@/renderer/hooks/agent/useManagedAgents';
import { buildEditedInput, buildTranscriptHint } from '@/renderer/hooks/editResend/editedTurns';
import { emitter } from '@/renderer/utils/emitter';
import { getConversationOrNull, refreshConversationCache } from '@renderer/pages/conversation/utils/conversationCache';
import { linkConversationParts } from '@renderer/pages/conversation/Preview/browser/native/browserApi';
import { saveFirstMessage } from '@renderer/pages/inbox/AssistantStart';
import {
  carriedPermission,
  continuationOf,
  EDIT_RERUN_INTRO,
  HANDOFF_CHARS,
  hideFrom,
  visibleTurns,
  ownerOf,
  partOf,
  switchableAgents,
  threadPages,
  threadPartIds,
  threadTranscript,
  type Part,
} from './agentThread';
import { AUTO_AGENT_ID, sendAutoSignal } from './autoAgent';
import type { HandOffSettings } from './NextAgentSettings';
import useHandOffSettings from './useHandOffSettings';
import useThreadAuto from './useThreadAuto';

export type AgentThread = {
  /** The conversation's parts, root first (one part until the agent is switched). Undefined while loading. */
  parts: Part[] | undefined;
  /** The part new messages go to. */
  last: Part | undefined;
  /** The agents the user can switch to. */
  agents: Assistant[];
  /** The agent answering now (the last part's). */
  current: Assistant | undefined;
  /** The agent the user picked for the next message, when it is not the current one. */
  next: Assistant | undefined;
  /** `AUTO_AGENT_ID` turns Auto on; any agent turns it off and answers from the next message on. */
  choose: (assistantId: string) => void;
  /** Auto picks the agent, model and effort of every message (stored on the root). */
  auto: boolean;
  /**
   * Auto conversations, before each message: switches the model and effort, or hands the message to the other brand.
   * Resolves true when the message was handed off (the send box must not send it itself).
   */
  autoSend: (payload: { input: string; files: ChatFileRef[] }) => Promise<boolean | string>;
  /** Auto conversations: the send box draft changed (prepares the decision in the background, sends nothing). */
  prepareAuto: (draft: string) => void;
  /** The model and effort picked for `next` (undefined: its defaults). */
  nextSettings: HandOffSettings | undefined;
  setNextSettings: (settings: HandOffSettings) => void;
  /** Continues the conversation with `next`: a new part that gets everything said so far, starting with `input`. */
  handOff: (payload: HandOffPayload) => Promise<void>;
  /** The same with a given agent (e.g. another login of the same CLI when this one runs out of usage). */
  handOffTo: (agent: Assistant, payload: HandOffPayload) => Promise<void>;
  /**
   * "Edit and re-run" of an earlier message, in place: the message and everything after it are hidden, and the same
   * agent (same model, effort and permission) answers the edited text in a new part that gets only what came before.
   * The conversation stays one conversation.
   */
  rerunFrom: (request: RerunRequest) => Promise<void>;
};

export type HandOffPayload = {
  input: string;
  files: ChatFileRef[];
  /** Hidden context for the new part instead of the whole conversation so far. */
  context?: string;
  /** Model and effort to start with instead of the agent's defaults. */
  settings?: HandOffSettings;
  /** Extra keys for the new part (e.g. why Auto chose it). */
  extra?: Record<string, unknown>;
};

export type RerunRequest = {
  /** The part (backend conversation) the edited message belongs to. */
  partId: string;
  /** When the edited message was sent: it and everything after it are replaced. */
  cutoff: number;
  text: string;
  files: ChatFileRef[];
};

/** How long a re-run waits for a running reply to stop before it goes on anyway. */
const STOP_WAIT_MS = 15000;

/** Asks the send box of a part to stop its running reply; resolves when it stopped, or after a while. */
function stopRunning(conversationId: string): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, STOP_WAIT_MS);
    emitter.emit('acp.turn.stop', {
      conversation_id: conversationId,
      done: () => {
        clearTimeout(timer);
        resolve();
      },
    });
  });
}

const nonEmpty = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/**
 * Switching the main agent of a conversation. The backend binds a conversation to one agent, so the chosen agent
 * continues in a new backend conversation (a part) that gets the conversation so far as hidden context; Workbarn
 * memory is attached to every message anyway. The root remembers its parts, so the page shows them as one timeline.
 */
export default function useAgentThread(root: TChatConversation | undefined): AgentThread {
  const { i18n } = useTranslation();
  const { data: assistants } = useSWR('assistants.list', () => ipcBridge.assistants.list.invoke());
  const agents = useMemo(() => switchableAgents(assistants ?? []), [assistants]);
  const catalogs = useManagedAgentRuntimeCatalog();
  const handOffSettings = useHandOffSettings();
  const ids = root ? threadPartIds(root) : [];
  // All parts of the conversation use one browser tab group (the root's).
  const partKey = ids.join(',');
  useEffect(() => {
    const [first, ...later] = partKey ? partKey.split(',') : [];
    if (first && later.length) linkConversationParts(first, later);
  }, [partKey]);
  const { data: parts, mutate } = useSWR(root ? ['agentThread', ...ids] : null, async () => {
    // The root itself is already loaded; later parts deleted elsewhere are skipped.
    const later = await Promise.all(ids.slice(1).map((id) => getConversationOrNull(id)));
    return [root!, ...later.filter((row): row is TChatConversation => Boolean(row))].map(partOf);
  });
  const last = parts?.[parts.length - 1];
  const current = last ? ownerOf(agents, last) : undefined;
  const [picked, setPicked] = useState<{ root: string; agent: string; settings?: HandOffSettings } | null>(null);
  const chosen = picked && picked.root === root?.id ? agents.find((row) => row.id === picked.agent) : undefined;
  const next = chosen && chosen.id !== current?.id ? chosen : undefined;
  const nextSettings = next ? picked?.settings : undefined;

  const setNextSettings = useCallback(
    (settings: HandOffSettings) => setPicked((previous) => (previous ? { ...previous, settings } : previous)),
    []
  );

  const handOffTo = useCallback(
    async (target: Assistant, { input, files, context, settings, extra: partExtra }: HandOffPayload) => {
      if (!root || !parts?.length || !last) return;
      const pages = context === undefined ? await threadPages(parts) : [];
      const { model, thoughtLevel } = settings ?? (await handOffSettings(target));
      const previous = (last.conversation.extra ?? {}) as Record<string, unknown>;
      const { extra, mcpIds } = continuationOf(previous, root.id, target, model);
      const yolo = (agentId?: string): string | undefined => catalogs.find((row) => row.id === agentId)?.yolo_id;
      const permission = carriedPermission(
        typeof previous.session_mode === 'string' ? previous.session_mode : undefined,
        yolo(current?.agent_id),
        yolo(target.agent_id)
      );
      const created = await ipcBridge.conversation.create.invoke({
        name: root.name,
        assistant: {
          id: target.id,
          locale: i18n?.language,
          conversation_overrides: {
            model,
            thought_level: thoughtLevel,
            ...(mcpIds.length ? { mcp_ids: mcpIds } : {}),
            ...(permission ? { permission } : {}),
          },
        },
        extra: partExtra ? { ...extra, ...partExtra } : extra,
      });
      const hidden =
        context ??
        threadTranscript(
          pages,
          parts.map((part) => part.id)
        );
      saveFirstMessage(created.id, buildEditedInput(input, hidden), files);
      await ipcBridge.conversation.update.invoke({
        id: root.id,
        updates: { extra: { workbarn_thread_parts: [...parts.slice(1).map((part) => part.id), created.id] } },
        merge_extra: true,
      } as Parameters<typeof ipcBridge.conversation.update.invoke>[0]);
      setPicked(null);
      // Shown at once; the root reloads with its new parts list (page and embedded caches), which loads them anew.
      await mutate([...parts, partOf(created)], { revalidate: false });
      void refreshConversationCache(root.id);
      void globalMutate((key) => Array.isArray(key) && key[0] === 'workbarn.embedded.chat' && key[1] === root.id);
      emitter.emit('chat.history.refresh');
    },
    [root, parts, last, current, catalogs, handOffSettings, i18n?.language, mutate]
  );

  const handOff = useCallback(
    async (payload: HandOffPayload) => {
      if (next) await handOffTo(next, { ...payload, settings: payload.settings ?? nextSettings });
    },
    [next, nextSettings, handOffTo]
  );

  const onAutoNoted = useCallback(
    (partId: string) => {
      // The part shows its new reason: the root through the page caches, later parts through this thread.
      if (root && partId === root.id) {
        void refreshConversationCache(root.id);
        void globalMutate((key) => Array.isArray(key) && key[0] === 'workbarn.embedded.chat' && key[1] === root.id);
      } else void mutate();
    },
    [root, mutate]
  );
  const { auto, setAuto, autoSend, prepareAuto } = useThreadAuto({
    root,
    parts,
    agents,
    handOff: handOffTo,
    onNoted: onAutoNoted,
  });

  const choose = useCallback(
    (assistantId: string) => {
      if (!root) return;
      if (assistantId === AUTO_AGENT_ID) {
        setPicked(null);
        if (!auto) setAuto(true);
        return;
      }
      // A concrete agent turns Auto off.
      if (auto) setAuto(false);
      // Another agent: its own model list, so start from its defaults.
      setPicked({ root: root.id, agent: assistantId });
    },
    [root, auto, setAuto]
  );

  const rerunFrom = useCallback(
    async ({ partId, cutoff, text, files }: RerunRequest) => {
      if (!parts?.length || !last) throw new Error('Conversation is not ready.');
      if (auto && root) sendAutoSignal(root.id, 'edit');
      // An agent picked in the switcher answers the re-run (with the model and effort picked for it); else the same one.
      const agent = next ?? ownerOf(agents, last);
      if (!agent) throw new Error('The agent of this conversation is not available.');
      // A reply still running would keep working (and changing files) for a request that no longer exists.
      await stopRunning(last.id);
      const ids = parts.map((part) => part.id);
      const before = visibleTurns(await threadPages(parts), ids, cutoff);
      hideFrom(ids, partId, cutoff);
      const extra = (last.conversation.extra ?? {}) as { current_model_id?: unknown; thought_level?: unknown };
      await handOffTo(agent, {
        input: text,
        files,
        context: buildTranscriptHint(before, HANDOFF_CHARS, EDIT_RERUN_INTRO),
        settings: next
          ? nextSettings
          : { model: nonEmpty(extra.current_model_id), thoughtLevel: nonEmpty(extra.thought_level) },
      });
    },
    [parts, last, agents, next, nextSettings, handOffTo, auto, root]
  );

  return {
    parts,
    last,
    agents,
    current,
    next,
    choose,
    auto,
    autoSend,
    prepareAuto,
    nextSettings,
    setNextSettings,
    handOff,
    handOffTo,
    rerunFrom,
  };
}
