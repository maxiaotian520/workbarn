import React, { useEffect, useRef, useState } from 'react';
import { Message, Modal } from '@arco-design/web-react';
import { ipcBridge } from '@/common';
import type { TChatConversation } from '@/common/config/storage';
import { deleteConversationThread } from '@/renderer/pages/conversation/GroupedHistory/utils/deleteConversation';
import { threadPartIds } from '@/renderer/components/agentThread/agentThread';
import { emitter } from '@/renderer/utils/emitter';
import { useTranslation } from 'react-i18next';
import type { MaintenanceFinding } from '@/common/platformTypes';
import ChatPane from './ChatPane';
import Directory from './Directory';
import Maintenance, { useMaintenanceStatus } from './Maintenance';
import StartPane from './StartPane';
import { useWorkbenchData } from './useWorkbenchData';
import { findingRequest, FIX_CATEGORY, linkedTeamIdOf, platformRequest } from './workbenchModel';
import styles from './Workbench.module.css';

/** What the right column shows. `nonce` remounts the start composer when it is prefilled again. */
type View =
  | { kind: 'new'; prefill?: string; nonce: number; findingId?: string }
  | { kind: 'chat'; id: string }
  | { kind: 'maintenance' };

const OPEN_KEY = 'workbarn.workbench.open';
const CATEGORY_KEY = 'workbarn.workbench.category';
/** Set once the platform's existing conversations were moved into the workbench automatically. */
const IMPORTED_KEY = 'workbarn.workbench.platformImported.v1';

const stored = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const store = (key: string, value: string | null): void => {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* Storage unavailable: the choice is simply not remembered. */
  }
};

/**
 * The improvement workbench: a directory of categories and their conversations on the left, the chat on the right.
 * Conversations run in the platform root with full permissions and can be reverted to their source checkpoint.
 */
export default function Workbench({
  request,
  requestCategory,
  openConversation,
}: {
  /** A request handed over by another page (e.g. Apps → "create an app"), prefilled in a new conversation. */
  request?: string;
  requestCategory?: string;
  /** A conversation to show, asked for by the route (a notification, search, an old tab); `at` changes per request. */
  openConversation?: { id: string; at: string };
}): React.ReactElement {
  const { t } = useTranslation();
  const { info, categories, conversations, importable, importPlatform, addCategory, reloadConversations } =
    useWorkbenchData();
  const [importing, setImporting] = useState(false);
  const runImport = async (automatic: boolean): Promise<void> => {
    setImporting(true);
    try {
      const moved = await importPlatform();
      if (automatic) store(IMPORTED_KEY, '1');
      if (moved) Message.success(t('update.workbench.importDone', { count: moved }));
    } catch (cause) {
      Message.error(t('update.workbench.importFailed', { reason: (cause as Error).message }));
    } finally {
      setImporting(false);
    }
  };
  // The first time the workbench opens, it takes over the platform's existing conversations once.
  const autoImported = useRef(false);
  useEffect(() => {
    if (autoImported.current || !importable.length || stored(IMPORTED_KEY)) return;
    autoImported.current = true;
    void runImport(true);
  }, [importable.length]);
  const { status, reload: reloadMaintenance } = useMaintenanceStatus();
  const [view, setView] = useState<View>(() => {
    if (request) return { kind: 'new', nonce: 0, prefill: request };
    const open = stored(OPEN_KEY);
    return open ? { kind: 'chat', id: open } : { kind: 'new', nonce: 0 };
  });
  const [categoryId, setCategoryId] = useState(
    () => (request && requestCategory) || stored(CATEGORY_KEY) || FIX_CATEGORY
  );

  const show = (next: View): void => {
    setView(next);
    store(OPEN_KEY, next.kind === 'chat' ? next.id : null);
  };
  const chooseCategory = (id: string): void => {
    setCategoryId(id);
    store(CATEGORY_KEY, id);
  };
  const startNew = (): void => show({ kind: 'new', nonce: Date.now() });
  /** The open conversation was archived or deleted: go back to a new one. */
  const closeIfOpen = (conversation: TChatConversation): void => {
    if (view.kind === 'chat' && threadPartIds(conversation).includes(view.id)) startNew();
  };
  const archive = async (conversation: TChatConversation): Promise<void> => {
    try {
      await ipcBridge.sidebar.archive.invoke({ item_type: 'conversation', item_id: conversation.id });
      closeIfOpen(conversation);
      await reloadConversations();
      emitter.emit('chat.history.refresh');
      Message.success(t('conversation.history.archiveSuccess'));
    } catch (error) {
      console.error('[Workbench] archive failed', error);
      Message.error(t('conversation.history.archiveFailed'));
    }
  };
  const remove = (conversation: TChatConversation): void => {
    Modal.confirm({
      title: t('conversation.history.deleteTitle'),
      content: t('conversation.history.deleteConfirmNamed', { name: conversation.name }),
      okText: t('conversation.history.confirmDelete'),
      cancelText: t('common.cancel'),
      okButtonProps: { status: 'danger' },
      onOk: async () => {
        try {
          await deleteConversationThread(conversation);
          // Its teammates (「添加成员」) go with it; the team has no other place where it is shown.
          const teamId = linkedTeamIdOf(conversation);
          if (teamId) await ipcBridge.team.remove.invoke({ id: teamId }).catch((): undefined => undefined);
          closeIfOpen(conversation);
          await reloadConversations();
          Message.success(t('conversation.history.deleteSuccess'));
        } catch (error) {
          console.error('[Workbench] delete failed', error);
          Message.error(t('conversation.history.deleteFailed'));
        }
      },
    });
  };
  useEffect(() => {
    if (openConversation?.id) show({ kind: 'chat', id: openConversation.id });
  }, [openConversation?.id, openConversation?.at]);
  const fix = (finding: MaintenanceFinding): void => {
    chooseCategory(FIX_CATEGORY);
    show({
      kind: 'new',
      nonce: Date.now(),
      prefill: findingRequest(finding, t('update.workbench.fixIntro')),
      findingId: finding.id,
    });
  };

  return (
    <div className={styles.workbench} data-testid='improvement-workbench'>
      <Directory
        categories={categories}
        conversations={conversations}
        selectedId={view.kind === 'chat' ? view.id : null}
        maintenanceOpen={view.kind === 'maintenance'}
        openFindings={status?.last?.findings.length ?? 0}
        onOpen={(id) => show({ kind: 'chat', id })}
        onArchive={(conversation) => void archive(conversation)}
        onDelete={remove}
        onNew={startNew}
        onMaintenance={() => show({ kind: 'maintenance' })}
        onAddCategory={addCategory}
        importable={importable.length}
        importing={importing}
        onImport={() => void runImport(false)}
      />
      <div className={styles.pane}>
        {view.kind === 'maintenance' && <Maintenance onFix={fix} />}
        {view.kind === 'chat' && (
          <ChatPane
            conversationId={view.id}
            info={info}
            categories={categories}
            onNew={startNew}
            onOpen={(id) => show({ kind: 'chat', id })}
          />
        )}
        {view.kind === 'new' && (
          <StartPane
            key={view.nonce}
            info={info}
            categories={categories}
            categoryId={categoryId}
            onCategoryChange={chooseCategory}
            onAddCategory={addCategory}
            initialRequest={view.prefill}
            onCreated={(id) => {
              // A conversation started from a maintenance finding is linked to it: when its task is done, the
              // finding is re-checked and leaves the list once fixed.
              if (view.findingId)
                void platformRequest('maintenanceLink', { findingId: view.findingId, conversationId: id })
                  .then(() => reloadMaintenance())
                  .catch((): undefined => undefined);
              show({ kind: 'chat', id });
              void reloadConversations();
            }}
          />
        )}
      </div>
    </div>
  );
}
