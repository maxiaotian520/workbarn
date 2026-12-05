import React from 'react';
import { useLocation } from 'react-router-dom';
import { useIsActiveTab } from '@renderer/components/layout/Navigation/AppTabsContext';
import BrowserPanel from './native/BrowserPanel';
import { conversationOfPath, useViewedConversation } from './native/browserApi';
import { BROWSER_USER_GROUP } from './native/types';

/**
 * The tab group a page shows in its browser: the conversation of the address (`/conversation/<id>`), else the
 * conversation on screen (Messages, apps), else the user's own group. An agent's browser tools work in the group of
 * its conversation id, so the user sees — and can take over — exactly the pages that agent uses.
 */
export function useBrowserGroupId(): string {
  const { pathname } = useLocation();
  const viewed = useViewedConversation();
  return conversationOfPath(pathname) ?? viewed ?? BROWSER_USER_GROUP;
}

/**
 * Workbarn's own browser inside the preview panel. It stays mounted while the panel has its browser tab, shown or
 * not: hidden, its place has no size, so the page parks in the main process and keeps running.
 */
const NativePreviewBrowser: React.FC<{
  /** The browser tab is the preview panel's current tab. */
  shown: boolean;
}> = ({ shown }) => {
  const groupId = useBrowserGroupId();
  const tabActive = useIsActiveTab();
  return (
    <div
      className='relative flex-1 min-h-0 overflow-hidden'
      style={{ display: shown ? undefined : 'none' }}
      data-testid='native-preview-browser'
    >
      <BrowserPanel groupId={groupId} takesOpenRequests={shown && tabActive} />
    </div>
  );
};

export default NativePreviewBrowser;
