import React, { createContext, useContext } from 'react';

/** Route children rendered once per open tab; null outside the tabbed desktop layout. */
export const TabRoutesContext = createContext<React.ReactNode | null>(null);

export type AppTabHandle = {
  /** True for the visible tab; hidden tabs stay mounted but must not touch app-wide state. */
  active: boolean;
  /** Close this tab (used e.g. when a hidden tab's conversation was deleted). */
  close: () => void;
};

const STANDALONE: AppTabHandle = { active: true, close: () => undefined };

export const AppTabContext = createContext<AppTabHandle>(STANDALONE);

/** The tab that renders the calling page; pages outside the tab host behave as always active. */
export function useAppTab(): AppTabHandle {
  return useContext(AppTabContext);
}

/** True when the calling page is rendered inside a desktop tab (its `close` really closes something). */
export function useIsInAppTab(): boolean {
  return useContext(AppTabContext) !== STANDALONE;
}

/** Shorthand for gating global side effects (stores, leases, shortcuts) on the visible tab. */
export function useIsActiveTab(): boolean {
  return useContext(AppTabContext).active;
}
