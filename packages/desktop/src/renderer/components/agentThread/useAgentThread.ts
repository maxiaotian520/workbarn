import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import useSWR, { mutate as globalMutate } from 'swr';
import { ipcBridge } from '@/common';
import { isTempPart, partsToHandOver, SWITCH_INTRO, TEMP_ENDED_INTRO, TEMP_PART_KEY } from '@/common/chat/agentHandOff';
import type { TChatConversation } from '@/common/config/storage';
import type { Assistant } from '@/common/types/agent/assistantTypes';
import type { ChatFileRef } from '@/common/types/chatFile';
import { useManagedAgentRuntimeCatalog } from '@/renderer/hooks/agent/useManagedAgents';
import { buildEditedInput, buildTranscriptHint } from '@/renderer/hooks/editResend/editedTurns';
import { emitter } from '@/renderer/utils/emitter';
import { getConversationOrNull, refreshConversationCache } from '@renderer/pages/conversation/utils/conversationCache';
import useTempChat, { type TempChat } from '@renderer/pages/conversation/hooks/useTempChat';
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
import { AUTO_AGENT_ID, autoSendOr, currentSettingsOf, sendAutoSignal } from './autoAgent';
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
  /** 「临时聊天」: the agent answers in a clean session, without the earlier conversation and without memory. */
  temp: TempChat;
  /** The next message begins a new part (`handOff`): another agent was picked, or 「临时聊天」 was switched. */
  handsOff: boolean;
  /**
   * Continues the conversation in a new part, starting with `input`: with `next`, or with the same agent after
   * 「临时聊天」 was switched. The part gets what was said so far (nothing when a temporary chat begins).
   */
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

/** The model and effort a part runs with now, for the same agent going on in a new part. */
const settingsOf = (part: Part): HandOffSettings => {
  const { model, effort } = currentSettingsOf(part);
  return { model, thoughtLevel: effort };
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
  const temp = useTempChat(root);
  const tempOn = temp.on;
  // Switched since the part answering now began: its session still holds (or lacks) the earlier conversation.
  const restarts = Boolean(last && current) && tempOn !== isTempPart(last?.conversation);

  const setNextSettings = useCallback(
    (settings: HandOffSettings) => setPicked((previous) => (previous ? { ...previous, settings } : previous)),
    []
  );

  const handOffTo = useCallback(
    async (target: Assistant, { input, files, context, settings, extra: partExtra }: HandOffPayload) => {
      if (!root || !parts?.length || !last) return;
      const handed = partsToHandOver(parts, tempOn, (part) => part.conversation);
      const pages = context === undefined ? await threadPages(handed) : [];
      const { model, thoughtLevel } = settings ?? (await handOffSettings(target));
      const previous = (last.conversation.extra ?? {}) as Record<string, unknown>;
      const { extra, mcpIds } = continuationOf(previous, root.id, target, model);
      const yolo = (agentId?: string): string | undefined => catalogs.find((row) => row.id === agentId)?.yolo_id;
      const mode = typeof previous.session_mode === 'string' ? previous.session_mode : undefined;
      // The same agent keeps its permission as it is.
      const permission =
        target.id === current?.id ? mode : carriedPermission(mode, yolo(current?.agent_id), yolo(target.agent_id));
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
        extra: { ...extra, ...(tempOn ? { [TEMP_PART_KEY]: true } : {}), ...partExtra },
      });
      const hidden =
        context ??
        (handed.length
          ? threadTranscript(
              pages,
              handed.map((part) => part.id),
              target.id === current?.id && isTempPart(last.conversation) && !tempOn ? TEMP_ENDED_INTRO : SWITCH_INTRO
            )
          : '');
      saveFirstMessage(created.id, hidden ? buildEditedInput(input, hidden) : input, files);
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
    [root, parts, last, current, catalogs, handOffSettings, i18n?.language, mutate, tempOn]
  );

  const handOff = useCallback(
    async (payload: HandOffPayload) => {
      if (next) await handOffTo(next, { ...payload, settings: payload.settings ?? nextSettings });
      else if (restarts && current && last) await handOffTo(current, { ...payload, settings: settingsOf(last) });
    },
    [next, nextSettings, handOffTo, restarts, current, last]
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
  const sendWithAuto = useMemo(
    () => (restarts ? autoSendOr(autoSend, handOff) : autoSend),
    [restarts, autoSend, handOff]
  );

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
      const handed = partsToHandOver(parts, tempOn, (part) => part.conversation);
      const before = visibleTurns(
        await threadPages(handed),
        handed.map((part) => part.id),
        cutoff
      );
      hideFrom(ids, partId, cutoff);
      await handOffTo(agent, {
        input: text,
        files,
        context: buildTranscriptHint(before, HANDOFF_CHARS, EDIT_RERUN_INTRO),
        // The same agent re-runs with the model and effort it runs with now (a switch made in the header included).
        settings: next ? nextSettings : settingsOf(last),
      });
    },
    [parts, last, agents, next, nextSettings, handOffTo, auto, root, tempOn]
  );

  return {
    parts,
    last,
    agents,
    current,
    next,
    choose,
    auto,
    autoSend: sendWithAuto,
    prepareAuto,
    temp,
    handsOff: Boolean(next) || (restarts && !auto),
    nextSettings,
    setNextSettings,
    handOff,
    handOffTo,
    rerunFrom,
  };
}
