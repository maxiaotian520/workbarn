import { ipcBridge } from '@/common';
import type { EnsureConversationRuntimeResponse } from '@/common/types/platform/acpTypes';

const ensureRuntimeByConversation = new Map<string, Promise<EnsureConversationRuntimeResponse>>();

export function ensureConversationRuntime(conversation_id: string): Promise<EnsureConversationRuntimeResponse> {
  const existing = ensureRuntimeByConversation.get(conversation_id);
  if (existing) {
    return existing;
  }

  const promise = ipcBridge.conversation.ensureRuntime.invoke({ conversation_id }).finally(() => {
    ensureRuntimeByConversation.delete(conversation_id);
  });
  ensureRuntimeByConversation.set(conversation_id, promise);
  return promise;
}

/** At most one wake per conversation in this window, however much the user types. */
export const WAKE_INTERVAL_MS = 30_000;
const lastWake = new Map<string, number>();

/**
 * Starts the conversation's CLI in the background when the user begins typing. The CLI is stopped after a while
 * idle, and starting it again takes seconds; doing it while the user types means the send rarely has to wait.
 * Failures are ignored here: the send itself reports them.
 */
export function wakeConversationRuntime(conversation_id: string, now = Date.now()): boolean {
  if (now - (lastWake.get(conversation_id) ?? -Infinity) < WAKE_INTERVAL_MS) return false;
  lastWake.set(conversation_id, now);
  try {
    void ensureConversationRuntime(conversation_id).catch((): undefined => undefined);
  } catch {
    /* Waking is only a head start; typing must never fail because of it. */
  }
  return true;
}

export function resetEnsureConversationRuntimeStateForTests(): void {
  ensureRuntimeByConversation.clear();
  lastWake.clear();
}
