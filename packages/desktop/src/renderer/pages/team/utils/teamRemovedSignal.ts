import { ipcBridge } from '@/common';

type TeamRemovedListener = (teamId: string) => void;

const localListeners = new Set<TeamRemovedListener>();

/** Tell this window's open team pages that a team was deleted (its DELETE succeeded). */
export function notifyTeamRemoved(teamId: string): void {
  for (const listener of localListeners) listener(teamId);
}

/**
 * Subscribe to team removals from this window and from the backend broadcast (other clients).
 * Both paths can fire for the same removal, so listeners must be idempotent.
 */
export function onTeamRemoved(listener: TeamRemovedListener): () => void {
  localListeners.add(listener);
  const unsubscribeRemote = ipcBridge.team.removed.on((event) => listener(event.team_id));
  return () => {
    localListeners.delete(listener);
    unsubscribeRemote();
  };
}
