import { useEffect } from 'react';
import { ipcBridge } from '@/common';
import { useIsActiveTab } from '@/renderer/components/layout/Navigation/AppTabsContext';
import { noteViewedConversation } from '@/renderer/pages/conversation/Preview/browser/native/browserApi';

export const ACTIVE_LEASE_RENEW_INTERVAL_MS = 30_000;

export type ActiveLeaseTarget = { type: 'conversation'; id?: string | null } | { type: 'team'; id?: string | null };

export function useActiveLease(target: ActiveLeaseTarget): void {
  // A conversation kept alive in a hidden tab is not being viewed, so it holds no lease.
  const activeTab = useIsActiveTab();
  useEffect(() => {
    const id = target.id;
    if (!id || !activeTab) return;

    let intervalId: ReturnType<typeof setInterval> | undefined;

    const renew = () => {
      if (target.type === 'conversation') {
        void ipcBridge.conversation.activeLease.invoke({ conversation_id: id }).catch(() => {});
      } else {
        void ipcBridge.team.activeLease.invoke({ team_id: id }).catch(() => {});
      }
    };

    const stop = () => {
      if (intervalId !== undefined) {
        clearInterval(intervalId);
        intervalId = undefined;
      }
    };

    const start = () => {
      if (document.visibilityState === 'hidden') {
        stop();
        return;
      }
      stop();
      renew();
      intervalId = setInterval(renew, ACTIVE_LEASE_RENEW_INTERVAL_MS);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stop();
      } else {
        start();
      }
    };

    start();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    // The conversation on screen is also the tab group the in-app browser shows on pages without a preview panel.
    const forget = target.type === 'conversation' ? noteViewedConversation(id) : undefined;

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      stop();
      forget?.();
    };
  }, [target.id, target.type, activeTab]);
}
