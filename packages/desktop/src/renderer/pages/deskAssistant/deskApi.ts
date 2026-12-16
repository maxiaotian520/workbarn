import { conversation } from '@/common/adapter/ipcBridge';
import type { DeskAssistantState, DeskOpenTarget, InboxInsightsState, PlatformAction } from '@/common/platformTypes';
import { parseError } from '@/common/utils';
import { classifyConversationBusyError } from '@renderer/pages/conversation/platforms/conversationBusyError';

/** The corner of the open window the ball keeps (decided by the main process from where the ball is on screen). */
export type DeskAnchor = { horizontal: 'left' | 'right'; vertical: 'top' | 'bottom' };

/** What the desk assistant's page asks of its own window. */
export type DeskWindowOp =
  | 'ready'
  | 'expand'
  | 'collapse'
  /** The user drags the panel's edge or corner: `width`, `height` (`done` at the end), or `reset`. */
  | 'resize'
  | 'dragStart'
  | 'dragEnd'
  | 'menu'
  | 'hide'
  | 'dismiss'
  /** Shows a conversation in the conversation window beside the panel (`conversationId`). */
  | 'openConversation'
  /** Closes the conversation window. */
  | 'closeConversation'
  /** The conversation window's page has drawn itself and may be shown. */
  | 'conversationReady'
  /** The main window's pages: which conversations are on screen there (`conversationIds`). */
  | 'onScreen';

export const EMPTY_DESK_STATE: DeskAssistantState = { tasks: [], reminders: [], unreadCount: 0 };

const request = async <T>(action: PlatformAction, payload: Record<string, unknown> = {}): Promise<T> => {
  if (!window.workbarnAPI) throw new Error('Workbarn desktop API unavailable.');
  return (await window.workbarnAPI.request(action, payload)) as T;
};

/** What the panels show now. */
export const fetchDeskState = (): Promise<DeskAssistantState> => request<DeskAssistantState>('deskAssistantState');

/** Brings the main window up (maximized, in front) on the page of `target`. */
export const openDeskTarget = (target: DeskOpenTarget): Promise<null> => request<null>('deskAssistantOpen', { target });

/** A request about the desk assistant's own window (see `DeskWindowOp`). */
export const deskWindowRequest = <T = null>(op: DeskWindowOp, extra: Record<string, unknown> = {}): Promise<T> =>
  request<T>('deskAssistantWindow', { op, ...extra });

/**
 * Marks a message as needing no reply: its reminder is closed and not repeated. An id that no longer exists is fine
 * (the reminder was closed elsewhere meanwhile).
 */
export const dismissInboxReminder = (id: string): Promise<InboxInsightsState> =>
  request<InboxInsightsState>('inboxReminderDismiss', { id });

/**
 * Sends `text` to a conversation as the user's message, through the same request as the chat's send box (so memory is
 * attached and the task follow-up sees it). The conversation's agent is started first when it is not running.
 */
export async function sendToConversation(conversationId: string, text: string): Promise<void> {
  await conversation.ensureRuntime.invoke({ conversation_id: conversationId }).catch((): undefined => undefined);
  await conversation.sendMessage.invoke({ conversation_id: conversationId, input: text, files: [] });
}

/** Why a send did not go through, in words for the status line; `busy` when the agent is in the middle of a reply. */
export function sendFailure(error: unknown): { busy: boolean; reason: string } {
  return { busy: classifyConversationBusyError(error) !== null, reason: parseError(error) };
}
