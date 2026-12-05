/**
 * The few Electron calls the core needs, behind one small type so the core's logic (tabs, queues, sleep, popups)
 * can be tested with stand-ins.
 */

import { session, WebContentsView, type DownloadItem, type WebContents, type WebPreferences } from 'electron';
import { BROWSER_SESSION_PARTITION } from '@/common/config/constants';
import { PageEngine } from '../engine/PageEngine';
import type { TabId } from '../types';

export type CorePlatform = {
  /** A new page view. `adopt` is the page Chromium already made for a popup. */
  createView(adopt?: WebContents): WebContentsView;
  createEngine(tabId: TabId, webContents: WebContents): PageEngine;
  /** Downloads started by any page of the browser session; returns the unsubscribe function. */
  onDownload(listener: (item: DownloadItem, webContents: WebContents | undefined) => void): () => void;
  /** An HTTP request with the cookies of the browser session. */
  fetch(url: string, init?: RequestInit): Promise<Response>;
  /**
   * Lets the browser session accept certificates the user trusted (also for direct requests, which raise no
   * `certificate-error`). Called again after every change so cached verdicts and open connections are dropped.
   */
  trustCertificates?(isTrusted: (hostname: string, fingerprint: string) => boolean): void;
};

/**
 * Pages are plain web content: sandboxed, isolated, no Node, no preload — nothing of the app is reachable from
 * them. They share the browser's own session, so sign-ins made in the app's browser stay.
 */
export const PAGE_WEB_PREFERENCES: WebPreferences = {
  partition: BROWSER_SESSION_PARTITION,
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  backgroundThrottling: false,
  webSecurity: true,
};

export function electronPlatform(): CorePlatform {
  return {
    createView: (adopt) => {
      if (!adopt) return new WebContentsView({ webPreferences: PAGE_WEB_PREFERENCES });
      // A popup's page comes with the preferences of the page that opened it. Passing `webPreferences` next to an
      // existing `webContents` makes Electron 37 crash on the next `new WebContentsView` once that popup has closed
      // itself (window.close()), so only the page is handed over.
      const view = new WebContentsView({ webContents: adopt });
      adopt.setBackgroundThrottling(false);
      return view;
    },
    createEngine: (tabId, webContents) => new PageEngine({ tabId, webContents }),
    fetch: (url, init) => session.fromPartition(BROWSER_SESSION_PARTITION).fetch(url, init),
    onDownload: (listener) => {
      const browserSession = session.fromPartition(BROWSER_SESSION_PARTITION);
      const handler = (_event: Electron.Event, item: DownloadItem, webContents: WebContents): void =>
        listener(item, webContents ?? undefined);
      browserSession.on('will-download', handler);
      return () => browserSession.removeListener('will-download', handler);
    },
    trustCertificates: (isTrusted) => {
      const browserSession = session.fromPartition(BROWSER_SESSION_PARTITION);
      // Only a failed verification can be overruled (0 = accept); everything else keeps Chromium's verdict (-3).
      browserSession.setCertificateVerifyProc((request, callback) =>
        callback(
          request.errorCode !== 0 && isTrusted(request.hostname, request.certificate?.fingerprint ?? '') ? 0 : -3
        )
      );
      void browserSession.closeAllConnections().catch((): undefined => undefined);
    },
  };
}
