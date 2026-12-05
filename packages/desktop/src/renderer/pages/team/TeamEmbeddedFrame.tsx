import React from 'react';
import { Peoples } from '@icon-park/react';

/** What a page that shows a team inside itself adds to the team's header. */
export type TeamEmbedding = {
  /** Root test id of the embedded team. */
  testId?: string;
  /** Shown after the team's name (e.g. the workbench category). */
  headerExtra?: React.ReactNode;
  /** Shown at the right of the header, after the team's own switches (e.g. browser, revert, new chat). */
  actions?: React.ReactNode;
};

/**
 * A team shown inside another page (the improvement workbench): the same member row and chats as the team page, in a
 * plain column. The page around it keeps its own project, file panel and preview, so the team claims none of them.
 */
export default function TeamEmbeddedFrame({
  title,
  controls,
  tabs,
  embedding,
  children,
}: {
  title: string;
  /** The team's own header switches (group chat, view, add member). */
  controls: React.ReactNode;
  /** The member row. */
  tabs: React.ReactNode;
  embedding: TeamEmbedding;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className='flex flex-1 flex-col gap-8px min-w-0 min-h-0' data-testid={embedding.testId}>
      <div className='flex flex-none flex-wrap items-center gap-8px'>
        <span className='inline-flex flex-none items-center gap-6px text-13px font-600 text-t-primary'>
          <Peoples theme='outline' size='14' fill='currentColor' style={{ lineHeight: 0 }} />
          <span data-testid={embedding.testId ? `${embedding.testId}-title` : undefined}>{title}</span>
        </span>
        {embedding.headerExtra}
        <span className='flex-1' />
        {controls}
        {embedding.actions}
      </div>
      {tabs}
      <div className='relative flex flex-1 flex-col min-h-0 overflow-hidden'>{children}</div>
    </div>
  );
}
