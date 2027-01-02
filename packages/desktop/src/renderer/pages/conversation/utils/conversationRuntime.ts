import type { TChatConversation } from '@/common/config/storage';

const LEGACY_READ_ONLY_CONVERSATION_TYPES = new Set(['openclaw-gateway', 'nanobot', 'remote', 'gemini', 'codex']);

export const isConversationProcessing = (conversation?: Pick<TChatConversation, 'runtime' | 'status'> | null) => {
  return conversation?.runtime?.is_processing === true;
};

export const isLegacyReadOnlyConversationType = (type?: string | null) => {
  return Boolean(type && LEGACY_READ_ONLY_CONVERSATION_TYPES.has(type));
};

/**
 * Conversations with a CLI agent: they can switch agents, take members and restart their runtime. Gemini has a
 * conversation type of its own ('antigravity') but works the same way.
 */
export const isAgentConversationType = (type?: string | null): boolean => type === 'acp' || type === 'antigravity';
