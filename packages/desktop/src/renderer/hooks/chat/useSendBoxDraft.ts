import { useCallback, useEffect, useRef, useState } from 'react';
import useSWR, { mutate as mutateCache } from 'swr';
import type { FileOrFolderItem } from '@/renderer/utils/file/fileTypes';
export type { FileOrFolderItem } from '@/renderer/utils/file/fileTypes';

type Draft =
  | {
      _type: 'acp';
      content: string;
      atPath: Array<string | FileOrFolderItem>;
      uploadFile: string[];
    }
  | {
      _type: 'codex';
      content: string;
      atPath: Array<string | FileOrFolderItem>;
      uploadFile: string[];
    };

/**
 * 当前支持的对话类型以及对应的草稿对象
 */
type DraftConversationType = Draft['_type'];
type SendBoxDraftStore = {
  [K in DraftConversationType]: Map<string, Extract<Draft, { _type: K }>>;
};

const store: SendBoxDraftStore = {
  acp: new Map(),
  codex: new Map(),
};

/**
 * Unsent drafts are also kept in localStorage, so they survive the send box being unmounted (switching pages),
 * a reload and an app restart. Each draft is removed again once it is sent or emptied.
 */
const DRAFT_STORAGE_PREFIX = 'workbarn.draft.';

/** Reads a stored draft (undefined when there is none or storage is unavailable). */
export const readStoredDraft = <T>(key: string): T | undefined => {
  try {
    const raw = localStorage.getItem(DRAFT_STORAGE_PREFIX + key);
    return raw === null ? undefined : (JSON.parse(raw) as T);
  } catch {
    return undefined;
  }
};

/** Stores a draft; `undefined` removes it. */
export const writeStoredDraft = (key: string, value: unknown): void => {
  try {
    if (value === undefined) localStorage.removeItem(DRAFT_STORAGE_PREFIX + key);
    else localStorage.setItem(DRAFT_STORAGE_PREFIX + key, JSON.stringify(value));
  } catch {
    /* Storage full or unavailable: the draft is simply kept for this session only. */
  }
};

const isEmptyValue = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  (typeof value === 'string' && !value.trim()) ||
  (Array.isArray(value) && value.length === 0);

/**
 * Like useState, but the value is kept as a draft under `key` until it is emptied: an input that is unmounted when
 * the user switches pages starts again with what was typed. An empty value (blank text, empty list) is not stored.
 * Without a key it behaves as plain useState. When the key changes, the value is reloaded for the new key.
 */
export function usePersistentDraft<T>(
  key: string | undefined,
  initial: T
): [T, React.Dispatch<React.SetStateAction<T>>] {
  const read = (): T => {
    if (!key) return initial;
    const stored = readStoredDraft<T>(key);
    return stored === undefined ? initial : stored;
  };
  const [state, setState] = useState<{ key: string | undefined; value: T }>(() => ({ key, value: read() }));
  const value = state.key === key ? state.value : read();
  if (state.key !== key) setState({ key, value });
  const keyRef = useRef(key);
  keyRef.current = key;
  const setValue = useCallback<React.Dispatch<React.SetStateAction<T>>>((next) => {
    setState((previous) => {
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(previous.value) : next;
      const target = keyRef.current;
      if (target) writeStoredDraft(target, isEmptyValue(resolved) ? undefined : resolved);
      return { key: target, value: resolved };
    });
  }, []);
  return [value, setValue];
}

export type ConversationSendBoxPrefill = {
  requestId: number;
  prompt: string;
};

type ConversationSendBoxPrefillListener = (prefill: ConversationSendBoxPrefill) => void;

let pendingConversationPrefill:
  | {
      conversation_id: string;
      prefill: ConversationSendBoxPrefill;
    }
  | undefined;
const conversationPrefillListeners = new Map<string, ConversationSendBoxPrefillListener>();
let nextConversationPrefillRequestId = 0;

/**
 * Adds a prompt without discarding text the user has already typed.
 */
export const appendPromptToDraft = (draft: string, prompt: string): string => {
  if (!prompt) return draft;
  if (!draft) return prompt;
  return `${draft}${draft.endsWith('\n') ? '' : '\n'}${prompt}`;
};

/**
 * Delivers a prefill only to the SendBox owned by the requested conversation.
 * If that SendBox is not mounted yet, the request remains queued until it is.
 */
export const requestConversationSendBoxPrefill = (conversation_id: string, prompt: string): void => {
  if (!conversation_id || !prompt) return;

  const prefill = {
    requestId: ++nextConversationPrefillRequestId,
    prompt,
  };
  // A navigation can only have one not-yet-mounted destination. Supersede an
  // older target so opening it later cannot inject a stale prompt.
  pendingConversationPrefill = undefined;
  const listener = conversationPrefillListeners.get(conversation_id);
  if (listener) {
    listener(prefill);
    return;
  }

  pendingConversationPrefill = { conversation_id, prefill };
};

/**
 * Registers the mounted SendBox as the single consumer for its conversation.
 */
export const useConversationSendBoxPrefill = (
  conversation_id: string | undefined,
  onPrefill: ConversationSendBoxPrefillListener
): void => {
  const onPrefillRef = useRef(onPrefill);
  onPrefillRef.current = onPrefill;

  useEffect(() => {
    if (!conversation_id) return;

    const listener: ConversationSendBoxPrefillListener = (prefill) => onPrefillRef.current(prefill);
    conversationPrefillListeners.set(conversation_id, listener);

    if (pendingConversationPrefill?.conversation_id === conversation_id) {
      const { prefill } = pendingConversationPrefill;
      pendingConversationPrefill = undefined;
      listener(prefill);
    }

    return () => {
      if (conversationPrefillListeners.get(conversation_id) === listener) {
        conversationPrefillListeners.delete(conversation_id);
      }
    };
  }, [conversation_id]);
};

const hasDraftContent = (draft: Draft | undefined): draft is Draft =>
  Boolean(draft && (draft.content.trim() || draft.atPath.length || draft.uploadFile.length));

const storedDraftKey = (type: DraftConversationType, conversation_id: string): string => `${type}:${conversation_id}`;

const setDraft = <K extends DraftConversationType>(
  type: K,
  conversation_id: string,
  draft: Extract<Draft, { _type: K }> | undefined
) => {
  writeStoredDraft(storedDraftKey(type, conversation_id), hasDraftContent(draft) ? draft : undefined);
  // TODO import ts-pattern for exhaustive check
  switch (type) {
    case 'acp':
      if (draft) {
        store.acp.set(conversation_id, draft as Extract<Draft, { _type: 'acp' }>);
      } else {
        store.acp.delete(conversation_id);
      }
      break;
    case 'codex':
      if (draft) {
        store.codex.set(conversation_id, draft as Extract<Draft, { _type: 'codex' }>);
      } else {
        store.codex.delete(conversation_id);
      }
      break;
    default:
      break;
  }
};

const getDraft = <K extends DraftConversationType>(
  type: K,
  conversation_id: string
): Extract<Draft, { _type: K }> | undefined => {
  // After a reload or restart the in-memory store is empty: pick the draft up from storage once.
  if (!store[type].has(conversation_id)) {
    const stored = readStoredDraft<Extract<Draft, { _type: K }>>(storedDraftKey(type, conversation_id));
    if (hasDraftContent(stored) && stored._type === type) {
      (store[type] as Map<string, Extract<Draft, { _type: K }>>).set(conversation_id, stored);
    }
  }
  // TODO import ts-pattern for exhaustive check
  switch (type) {
    case 'acp':
      return store.acp.get(conversation_id) as Extract<Draft, { _type: K }>;
    case 'codex':
      return store.codex.get(conversation_id) as Extract<Draft, { _type: K }>;
    default:
      return undefined;
  }
};

const DRAFT_TYPES: DraftConversationType[] = ['acp', 'codex'];

const draftCacheKey = (type: DraftConversationType, conversation_id: string) => [
  `/send-box/${type}/draft/${conversation_id}`,
  conversation_id,
];

/**
 * Moves an unsent draft (text, @ paths, attachments) to another conversation and clears it at the source.
 * Used where one send box switches between conversations, e.g. picking another member in a group chat:
 * what you typed follows you. A draft already waiting in the target is kept in front of the moved one.
 */
export const moveSendBoxDraft = (
  from_conversation_id: string,
  to_conversation_id: string,
  to_type: DraftConversationType
): void => {
  if (!from_conversation_id || !to_conversation_id || from_conversation_id === to_conversation_id) return;
  const sourceType = DRAFT_TYPES.find((type) => hasDraftContent(getDraft(type, from_conversation_id)));
  if (!sourceType) return;
  const source = getDraft(sourceType, from_conversation_id)!;
  const target = getDraft(to_type, to_conversation_id);
  const merged = {
    _type: to_type,
    content: appendPromptToDraft(target?.content ?? '', source.content),
    atPath: [...(target?.atPath ?? []), ...source.atPath.filter((item) => !target?.atPath.includes(item))],
    uploadFile: [...new Set([...(target?.uploadFile ?? []), ...source.uploadFile])],
  } as Extract<Draft, { _type: typeof to_type }>;
  setDraft(to_type, to_conversation_id, merged);
  setDraft(sourceType, from_conversation_id, undefined);
  void mutateCache(draftCacheKey(to_type, to_conversation_id), merged, { revalidate: false });
  void mutateCache(draftCacheKey(sourceType, from_conversation_id), undefined, { revalidate: false });
};

/**
 * 获得一种类型下的会话草稿操作的 React Hook
 */
export const getSendBoxDraftHook = <K extends DraftConversationType>(
  type: K,
  initialValue: Extract<Draft, { _type: K }>
) => {
  function useDraft(conversation_id: string) {
    const swrRet = useSWR(draftCacheKey(type, conversation_id), ([_, id]) => {
      return getDraft(type, id);
    });

    const mutateDraft = useCallback(
      (draft: (k: Extract<Draft, { _type: K }>) => typeof k | undefined): void => {
        swrRet
          .mutate(
            (prev) => {
              const newDraft = draft(prev ?? initialValue);
              setDraft(type, conversation_id, newDraft);
              return newDraft;
            },
            { revalidate: false }
          )
          .catch((error) => {
            console.error('Failed to mutate draft:', error);
          });
      },
      [conversation_id]
    );

    return {
      get data() {
        return swrRet.data;
      },
      mutate: mutateDraft,
    };
  }

  return useDraft;
};
