import { useCallback, useEffect, useMemo, useState } from 'react';
import { deskAssistant } from '@/common/adapter/ipcBridge';
import type { DeskAssistantState } from '@/common/platformTypes';
import { EMPTY_DESK_STATE, fetchDeskState } from '../deskApi';

/** What the user just took off a list here, until the pushed state has caught up. */
type Hidden = { reminders: ReadonlySet<string>; unread: ReadonlySet<string> };

const NOTHING_HIDDEN: Hidden = { reminders: new Set<string>(), unread: new Set<string>() };

const kept = (hidden: ReadonlySet<string>, listed: Iterable<string>): ReadonlySet<string> => {
  if (!hidden.size) return hidden;
  const present = new Set(listed);
  const rest = [...hidden].filter((id) => present.has(id));
  return rest.length === hidden.size ? hidden : new Set(rest);
};

/**
 * Hidden entries that are still needed: those the newest state no longer lists are forgotten, so the same reminder
 * or message shows again if it comes back later.
 */
export function keepHidden(hidden: Hidden, state: DeskAssistantState): Hidden {
  const reminders = kept(
    hidden.reminders,
    state.reminders.map((reminder) => reminder.id)
  );
  const unread = kept(
    hidden.unread,
    (state.unread ?? []).map((message) => message.key)
  );
  return reminders === hidden.reminders && unread === hidden.unread ? hidden : { reminders, unread };
}

/** The state without what is hidden: lists and the unread count (which the number on the ball does not use). */
export function withoutHidden(state: DeskAssistantState, hidden: Hidden): DeskAssistantState {
  if (!hidden.reminders.size && !hidden.unread.size) return state;
  const unread = state.unread ?? [];
  const shown = unread.filter((message) => !hidden.unread.has(message.key));
  return {
    ...state,
    reminders: state.reminders.filter((reminder) => !hidden.reminders.has(reminder.id)),
    unread: shown,
    unreadCount: Math.max(0, state.unreadCount - (unread.length - shown.length)),
  };
}

export type DeskState = {
  state: DeskAssistantState;
  /** The state was read at least once; before that the lists are not empty, just not known yet. */
  loaded: boolean;
  /** Reads the state again now (the panel was opened, or an operation changed it). */
  reload: () => void;
  /** Takes a reminder the user just dismissed out of the state at once. */
  hideReminder: (id: string) => void;
  /** Takes a message the user just marked as read out of the state at once. */
  hideUnread: (key: string) => void;
};

/**
 * What the desk assistant shows. Read once when the window opens and again whenever the panel is opened (`reload`);
 * in between the main process pushes every change, so nothing is polled here.
 *
 * `hideReminder` / `hideUnread` take an entry out at once (the list and the counts), without waiting for the next
 * push; a push that still carries it (gathered a moment earlier) does not bring it back.
 */
export function useDeskState(): DeskState {
  const [received, setReceived] = useState<DeskAssistantState>(EMPTY_DESK_STATE);
  const [hidden, setHidden] = useState<Hidden>(NOTHING_HIDDEN);
  const [loaded, setLoaded] = useState(false);

  const apply = useCallback((next: DeskAssistantState) => {
    setReceived(next);
    setLoaded(true);
    setHidden((current) => keepHidden(current, next));
  }, []);

  const reload = useCallback(() => {
    fetchDeskState()
      .then(apply)
      .catch((error: unknown) => console.warn('[DeskAssistant] state unavailable:', error));
  }, [apply]);

  useEffect(() => {
    reload();
    return deskAssistant.stateChanged.on(apply);
  }, [reload, apply]);

  const hideReminder = useCallback((id: string) => {
    setHidden((current) => ({ ...current, reminders: new Set([...current.reminders, id]) }));
  }, []);

  const hideUnread = useCallback((key: string) => {
    setHidden((current) => ({ ...current, unread: new Set([...current.unread, key]) }));
  }, []);

  const state = useMemo(() => withoutHidden(received, hidden), [received, hidden]);

  return { state, loaded, reload, hideReminder, hideUnread };
}
