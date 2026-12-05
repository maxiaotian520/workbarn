import { createContext, useContext } from 'react';
import type { RerunRequest } from './useAgentThread';

/**
 * "Edit and re-run" of an earlier message in place (see `useAgentThread.rerunFrom`), offered by the views that show a
 * conversation as a thread of parts. Without it (team chats, views without a thread) an earlier message is re-run in
 * a new conversation.
 */
export const ThreadRerunContext = createContext<((request: RerunRequest) => Promise<void>) | undefined>(undefined);

export const useThreadRerun = (): ((request: RerunRequest) => Promise<void>) | undefined =>
  useContext(ThreadRerunContext);
