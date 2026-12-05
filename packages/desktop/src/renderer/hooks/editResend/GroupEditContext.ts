import { createContext, useContext } from 'react';
import type { TMessage } from '@/common/chat/chatLib';
import type { ChatFileRef } from '@/common/types/chatFile';

export type GroupEditRequest = {
  /** The user's message as shown in the group timeline. */
  message: TMessage;
  /** The edited prompt as the user typed it. */
  text: string;
  files: ChatFileRef[];
};

/**
 * "Edit and re-run" inside a team's group chat. Members are team-owned conversations: the backend accepts their
 * messages only through the Team API, so an edit there must not copy the member into a new ordinary conversation
 * (that copy is rejected with "Forbidden"). The group chat re-runs the edited message in place instead.
 */
export const GroupEditContext = createContext<((request: GroupEditRequest) => Promise<void>) | undefined>(undefined);

export const useGroupEdit = (): ((request: GroupEditRequest) => Promise<void>) | undefined =>
  useContext(GroupEditContext);
