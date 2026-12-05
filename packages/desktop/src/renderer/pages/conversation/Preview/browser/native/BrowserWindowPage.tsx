import React from 'react';
import { useSearchParams } from 'react-router-dom';
import BrowserPanel from './BrowserPanel';
import { BROWSER_USER_GROUP } from './types';

/** Route of the standalone browser window (the main process opens it as `#/browser-window?group=<id>`). */
export const BROWSER_WINDOW_ROUTE = '/browser-window';

/**
 * All a standalone browser window shows: the frame of its tab group, filling the window. No side bar, no chat — the
 * window is the same interface as the main window on a route of its own.
 */
const BrowserWindowPage: React.FC = () => {
  const [params] = useSearchParams();
  return (
    <div className='h-100vh w-full' data-testid='browser-window-page'>
      <BrowserPanel groupId={params.get('group') || BROWSER_USER_GROUP} mode='window' />
    </div>
  );
};

export default BrowserWindowPage;
