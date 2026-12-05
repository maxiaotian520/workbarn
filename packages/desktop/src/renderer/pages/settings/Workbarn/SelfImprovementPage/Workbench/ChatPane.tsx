import React, { useEffect, useState } from 'react';
import { Button, Tag, Tooltip } from '@arco-design/web-react';
import { Browser, Undo } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { TChatConversation } from '@/common/config/storage';
import type { ImprovementCategory, ImprovementInfo } from '@/common/platformTypes';
import { ConversationOpenContext } from '@/renderer/hooks/context/ConversationOpenContext';
import AgentBrowserPanel, {
  useAgentBrowserActivity,
} from '@renderer/pages/conversation/Preview/browser/AgentBrowserPanel';
import BrowserPanel from '@renderer/pages/conversation/Preview/browser/native/BrowserPanel';
import { onBrowserEvent, useBrowserEngine } from '@renderer/pages/conversation/Preview/browser/native/browserApi';
import { useResizableSplit } from '@/renderer/hooks/ui/useResizableSplit';
import { EmbeddedConversation } from '../EmbeddedChat';
import RevertModal from './RevertModal';
import styles from './Workbench.module.css';
import { categoryLabel, FALLBACK_CATEGORY, improvementCategoryOf, improvementContext } from './workbenchModel';

/** Width of the browser beside an improvement conversation, in px. This page is narrower than Messages, so it starts
 * narrower and keeps its own remembered width. */
export const WORKBENCH_BROWSER_WIDTH = { default: 560, min: 420, max: 1800 };

/** The browser's width: dragged at its left edge (double-click resets it) and remembered on this computer. */
function useWorkbenchBrowserWidth(): { columnStyle: React.CSSProperties; handle: React.ReactElement } {
  const { splitRatio, createDragHandle } = useResizableSplit({
    unit: 'px',
    defaultWidth: WORKBENCH_BROWSER_WIDTH.default,
    minWidth: WORKBENCH_BROWSER_WIDTH.min,
    maxWidth: WORKBENCH_BROWSER_WIDTH.max,
    storageKey: 'workbarn.workbench.browserWidth',
  });
  return {
    columnStyle: { '--workbench-browser-width': `${splitRatio}px` } as React.CSSProperties,
    // Dragging left widens the browser on the right, so the drag runs in reverse.
    handle: createDragHandle({ reverse: true, linePlacement: 'end', className: styles.browserHandle }),
  };
}

/** The conversation's category, or 「其他」 when it is unknown. */
const categoryOf = (
  conversation: TChatConversation,
  categories: ImprovementCategory[]
): { id: string; category?: ImprovementCategory } => {
  const id = improvementCategoryOf(conversation) ?? FALLBACK_CATEGORY;
  const category = categories.find((row) => row.id === id) ?? categories.find((row) => row.id === FALLBACK_CATEGORY);
  return { id: category?.id ?? id, category };
};

/** Revert to the source checkpoint taken when the conversation started. */
function RevertButton({
  conversationId,
  categoryId,
}: {
  conversationId: string;
  categoryId: string;
}): React.ReactElement {
  const { t } = useTranslation();
  const [reverting, setReverting] = useState(false);
  return (
    <>
      <Tooltip content={t('update.workbench.revertHint')}>
        <Button
          size='small'
          icon={<Undo theme='outline' size='12' />}
          onClick={() => setReverting(true)}
          data-testid='workbench-revert'
        >
          {t('update.workbench.revert')}
        </Button>
      </Tooltip>
      <RevertModal
        conversationId={conversationId}
        categoryId={categoryId}
        visible={reverting}
        onClose={() => setReverting(false)}
      />
    </>
  );
}

/**
 * The built-in browser beside an improvement conversation, as in the chat window. Its tab group is the conversation
 * id (the parts of an agent switch are aliased to it), so the user sees the pages its agent uses. It comes up by
 * itself when that agent starts using the browser or waits for the user on a page (sign in, a check).
 */
function useWorkbenchBrowser(conversationId: string): {
  engine: ReturnType<typeof useBrowserEngine>;
  open: boolean;
  setOpen: React.Dispatch<React.SetStateAction<boolean>>;
} {
  const engine = useBrowserEngine();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [conversationId]);
  // The old webview browser only knows that some agent uses it.
  useAgentBrowserActivity(() => {
    if (engine === 'legacy') setOpen(true);
  });
  useEffect(() => {
    if (engine !== 'native') return undefined;
    return onBrowserEvent((event) => {
      const mine =
        (event.type === 'activity' && event.entry.groupId === conversationId && event.entry.actor === 'agent') ||
        (event.type === 'tabs' && event.groupId === conversationId && event.tabs.some((tab) => tab.attention));
      if (mine) setOpen(true);
    });
  }, [engine, conversationId]);
  return { engine, open, setOpen };
}

/**
 * Right column for an existing improvement conversation: the same chat as outside, with agent, model and category,
 * and the built-in browser at its right. 「添加成员」 turns it into a group chat in place, as outside.
 */
export default function ChatPane({
  conversationId,
  info,
  categories,
  onNew,
  onOpen,
}: {
  conversationId: string;
  /** Platform paths; members who join get the same working rules as the first agent. */
  info: ImprovementInfo | undefined;
  categories: ImprovementCategory[];
  onNew: () => void;
  /** Shows another conversation here (a re-run of an edited message, a fork). */
  onOpen: (conversationId: string) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const browser = useWorkbenchBrowser(conversationId);
  const browserPane = useWorkbenchBrowserWidth();
  return (
    <ConversationOpenContext.Provider value={onOpen}>
      <div className={styles.chatRow}>
        <div className={styles.chatColumn}>
          <EmbeddedConversation
            id={conversationId}
            testId='workbench-chat'
            newLabel={t('update.workbench.newChat')}
            missingLabel={t('update.workbench.missingChat')}
            onNew={onNew}
            teamChat={{
              context: (conversation) => {
                const { id, category } = categoryOf(conversation, categories);
                return info ? improvementContext(info, category ? categoryLabel(category, t) : id) : undefined;
              },
            }}
            headerExtra={(conversation) => {
              const { id, category } = categoryOf(conversation, categories);
              return (
                <Tag size='small' data-testid='workbench-chat-category'>
                  {category ? categoryLabel(category, t) : id}
                </Tag>
              );
            }}
            actions={(conversation) => (
              <>
                <Button
                  size='small'
                  icon={<Browser theme='outline' size='12' />}
                  type={browser.open ? 'primary' : 'secondary'}
                  onClick={() => browser.setOpen((value) => !value)}
                  data-testid='workbench-browser-toggle'
                >
                  {t('preview.nativeBrowser.title')}
                </Button>
                <RevertButton conversationId={conversation.id} categoryId={categoryOf(conversation, categories).id} />
              </>
            )}
          />
        </div>
        {browser.engine === 'legacy' && (
          <AgentBrowserPanel
            open={browser.open}
            onClose={() => browser.setOpen(false)}
            className={styles.browserPane}
          />
        )}
        {browser.engine === 'native' && browser.open && (
          <div className={styles.browserColumn} style={browserPane.columnStyle} data-testid='workbench-browser-column'>
            {browserPane.handle}
            <BrowserPanel
              groupId={conversationId}
              takesOpenRequests
              onClose={() => browser.setOpen(false)}
              className={styles.browserPane}
            />
          </div>
        )}
      </div>
    </ConversationOpenContext.Provider>
  );
}
