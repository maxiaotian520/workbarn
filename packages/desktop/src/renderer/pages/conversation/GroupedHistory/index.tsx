/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TChatConversation } from '@/common/config/storage';
import WorkbarnModal from '@/renderer/components/base/WorkbarnModal';
import { useLayoutContext } from '@/renderer/hooks/context/LayoutContext';
import { useCronJobsMap } from '@/renderer/pages/cron';
import { restrictToVerticalAxis } from '@/renderer/utils/ui/dndModifiers';
import { DndContext, closestCenter } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { Button, Dropdown, Empty, Input, Menu, Message, Modal, Tooltip } from '@arco-design/web-react';
import { Code, FolderClose, Lock, MoreOne, Peoples, Plus, Right, Unlock } from '@icon-park/react';
import classNames from 'classnames';
import { mutate } from 'swr';
import {
  SIDEBAR_PROJECTS_SWR_KEY,
  useSidebarProjects,
  type SidebarProject,
} from '@/renderer/components/workspace/useSidebarProjects';
import ProjectCreateModal from '@/renderer/components/workspace/ProjectCreateModal';
import ProjectMembersModal from '@/renderer/components/workspace/projectMembers/ProjectMembersModal';
import ProjectTeamRow from '@/renderer/components/workspace/projectMembers/ProjectTeamRow';
import {
  isLinkedTo,
  linkConversationTeam,
  teamsByConversation,
} from '@/renderer/pages/team/groupChat/conversationTeam';
import {
  defaultProjectAssistantId,
  teamsForWorkspace,
} from '@/renderer/components/workspace/projectMembers/projectTeam';
import { useTeamList } from '@/renderer/pages/team/hooks/useTeamList';
import { useHomedTeamIds } from './hooks/useConversationListSync';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useParams } from 'react-router-dom';

import WorkspaceCollapse from '../components/WorkspaceCollapse';
import ConversationRow from './ConversationRow';
import SortableConversationRow from './SortableConversationRow';
import { useBatchSelection } from './hooks/useBatchSelection';
import { useConversationActions } from './hooks/useConversationActions';
import { useConversations } from './hooks/useConversations';
import { useConversationProjectMove } from './hooks/useConversationProjectMove';
import { useDragAndDrop } from './hooks/useDragAndDrop';
import type { ConversationRowProps, WorkspaceGroupedHistoryProps } from './types';

const WorkspaceGroupedHistory: React.FC<WorkspaceGroupedHistoryProps> = ({
  onSessionClick,
  collapsed = false,
  tooltipEnabled = false,
  batchMode = false,
  onBatchModeChange,
  afterPinnedContent,
}) => {
  // One list of projects. Code rules are a per-project switch (project menu), not a separate section.
  const projectGroups = useSidebarProjects();
  const { teams, removeTeam } = useTeamList();
  const [projectCreateVisible, setProjectCreateVisible] = useState(false);
  const [membersProject, setMembersProject] = useState<SidebarProject | null>(null);
  const { id } = useParams();
  const { pathname } = useLocation();
  const { t } = useTranslation();
  const navigate = useNavigate();
  // Projects (and their teams) are a desktop concept; the WebUI keeps the original section rules.
  const desktopProjects = Boolean(window.workbarnAPI);
  const openProjectConversation = (group: SidebarProject): void => {
    void navigate('/guid', {
      state: { workspace: group.workspace, selectedAssistantId: defaultProjectAssistantId(group.members) },
    });
  };
  const layout = useLayoutContext();
  const isMobile = layout?.isMobile ?? false;
  const { getJobStatus, markAsRead, setActiveConversation } = useCronJobsMap();

  const {
    conversations,
    isConversationGenerating,
    isConversationWaitingConfirmation,
    hasCompletionUnread,
    isManualUnread,
    markManualUnread,
    clearManualUnread,
    expandedWorkspaces,
    pinnedConversations,
    timelineSections,
    handleToggleWorkspace,
    collapsedSections,
    toggleSection,
  } = useConversations();

  // A project's team page reveals the project in the sidebar. Team-only projects have no
  // conversations, so the shared expansion state would otherwise drop them as stale.
  const [revealedProjects, setRevealedProjects] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const teamId = pathname.startsWith('/team/') ? pathname.slice('/team/'.length) : '';
    const team = teamId ? teams.find((row) => row.id === teamId) : undefined;
    if (!team) return;
    const owner = projectGroups.find((group) => teamsForWorkspace([team], group.workspace).length > 0);
    if (!owner) return;
    setRevealedProjects((prev) => (prev.has(owner.workspace) ? prev : new Set(prev).add(owner.workspace)));
  }, [pathname, teams, projectGroups]);
  const isProjectExpanded = (workspace: string): boolean =>
    expandedWorkspaces.includes(workspace) || revealedProjects.has(workspace);
  const toggleProject = (workspace: string): void => {
    if (revealedProjects.has(workspace)) {
      setRevealedProjects((prev) => {
        const next = new Set(prev);
        next.delete(workspace);
        return next;
      });
      if (expandedWorkspaces.includes(workspace)) handleToggleWorkspace(workspace);
      return;
    }
    handleToggleWorkspace(workspace);
  };

  const SectionLabel = useCallback(
    ({ sectionKey, label, trailing }: { sectionKey: string; label: string; trailing?: React.ReactNode }) => {
      const isCollapsed = collapsedSections.has(sectionKey);
      return (
        <div
          className='group/label sider-section-label flex items-center px-12px h-28px select-none sticky top-0 z-10 mt-8px cursor-pointer'
          onClick={() => toggleSection(sectionKey)}
        >
          <span className='text-14px text-t-tertiary sider-section-title group-hover/label:text-t-primary transition-colors font-[500] leading-none'>
            {label}
          </span>
          <span className='ms-2px flex items-center justify-center opacity-0 group-hover/label:opacity-100 transition-opacity text-t-tertiary shrink-0'>
            <Right
              theme='outline'
              size={12}
              className={classNames('transition-transform duration-150', { 'rotate-90': !isCollapsed })}
            />
          </span>
          {trailing && (
            <div className='ms-auto' onClick={(e) => e.stopPropagation()}>
              {trailing}
            </div>
          )}
        </div>
      );
    },
    [collapsedSections, toggleSection]
  );

  // Sync active conversation ref when route changes (for URL navigation)
  // This doesn't trigger state update, avoiding double render
  useEffect(() => {
    if (id) {
      setActiveConversation(id);
    }
  }, [id, setActiveConversation]);

  const {
    selectedConversationIds,
    setSelectedConversationIds,
    selectedCount,
    allSelected,
    toggleSelectedConversation,
    handleToggleSelectAll,
  } = useBatchSelection(batchMode, conversations);

  const {
    renameModalVisible,
    renameModalName,
    setRenameModalName,
    renameLoading,
    dropdownVisibleId,
    handleConversationClick,
    handleArchive,
    handleDelete,
    handleBatchArchive,
    handleBatchDelete,
    handleEditStart,
    handleRenameConfirm,
    handleRenameCancel,
    handleTogglePin,
    handleMenuVisibleChange,
    handleOpenMenu,
    handleToggleManualUnread,
    handleCreateCronTask,
    handleArchiveProject,
    archiveProjectTarget,
    archiveProjectLoading,
    handleArchiveProjectCancel,
    handleArchiveProjectConfirm,
  } = useConversationActions({
    conversations,
    batchMode,
    onSessionClick,
    onBatchModeChange,
    selectedConversationIds,
    setSelectedConversationIds,
    toggleSelectedConversation,
    markAsRead,
    markManualUnread,
    clearManualUnread,
    isManualUnread,
  });

  const { sensors, handleDragEnd, isDragEnabled } = useDragAndDrop({
    pinnedConversations,
    batchMode,
    collapsed,
  });
  const { dropTargetWorkspace, getDragSourceProps, getDropTargetProps } = useConversationProjectMove({
    conversations,
    enabled: isDragEnabled,
    isConversationGenerating,
  });

  // Fork-lineage badge support: resolve a parent conversation's display name
  // from the already-loaded sidebar list (no extra fetch; unresolved = the
  // parent was deleted or not loaded → the badge falls back to a generic tip).
  const conversationNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const conversation of conversations) {
      map.set(conversation.id, conversation.name);
    }
    return map;
  }, [conversations]);
  const resolveConversationName = useCallback(
    (conversationId: string) => conversationNameById.get(conversationId),
    [conversationNameById]
  );

  // A conversation that gained members ("add members") stays one conversation: its own row, with a teammate badge,
  // opening the group chat in place. Its team never gets a row of its own.
  const teamByConversation = useMemo(
    () => (desktopProjects ? teamsByConversation(conversations, teams) : new Map<string, (typeof teams)[number]>()),
    [conversations, desktopProjects, teams]
  );
  // Teams made before the link was stored on the conversation: store it now, so the conversation opens as the
  // group chat (the conversation page reloads when the backend reports the update).
  const linkedRef = useRef(new Set<string>());
  useEffect(() => {
    teamByConversation.forEach((team, conversationId) => {
      const conversation = conversations.find((row) => row.id === conversationId);
      if (!conversation || isLinkedTo(conversation, team.id) || linkedRef.current.has(team.id)) return;
      linkedRef.current.add(team.id);
      void linkConversationTeam(conversation, team.id).catch(() => linkedRef.current.delete(team.id));
    });
  }, [conversations, teamByConversation]);
  const attachedTeamIds = useMemo(
    () => new Set(Array.from(teamByConversation.values(), (team) => team.id)),
    [teamByConversation]
  );
  const homedTeamIds = useHomedTeamIds();

  const getConversationRowProps = useCallback(
    (conversation: TChatConversation): ConversationRowProps => {
      const team = teamByConversation.get(conversation.id);
      return {
        conversation,
        isGenerating: isConversationGenerating(conversation.id),
        isWaitingConfirmation: isConversationWaitingConfirmation(conversation.id),
        hasUnread: hasCompletionUnread(conversation.id) || isManualUnread(conversation.id),
        isManualUnread: isManualUnread(conversation.id),
        collapsed,
        tooltipEnabled,
        batchMode,
        checked: selectedConversationIds.has(conversation.id),
        selected: id === conversation.id,
        menuVisible: dropdownVisibleId !== null && dropdownVisibleId === conversation.id,
        onToggleChecked: toggleSelectedConversation,
        onConversationClick: handleConversationClick,
        onOpenMenu: handleOpenMenu,
        onMenuVisibleChange: handleMenuVisibleChange,
        onEditStart: handleEditStart,
        onCreateCronTask: handleCreateCronTask,
        onArchive: handleArchive,
        onDelete: handleDelete,
        onTogglePin: handleTogglePin,
        onToggleManualUnread: handleToggleManualUnread,
        getJobStatus,
        resolveConversationName,
        // The conversation's own assistant leads the team; the rest joined it.
        teammateCount: team ? Math.max(team.assistants.length - 1, 1) : undefined,
      };
    },
    [
      teamByConversation,
      collapsed,
      tooltipEnabled,
      batchMode,
      isConversationGenerating,
      isConversationWaitingConfirmation,
      hasCompletionUnread,
      isManualUnread,
      selectedConversationIds,
      id,
      dropdownVisibleId,
      toggleSelectedConversation,
      handleConversationClick,
      handleOpenMenu,
      handleMenuVisibleChange,
      handleEditStart,
      handleCreateCronTask,
      handleArchive,
      handleDelete,
      handleTogglePin,
      handleToggleManualUnread,
      getJobStatus,
      resolveConversationName,
    ]
  );

  const renderConversation = (conversation: TChatConversation, dimIcon = false) => {
    const rowProps = getConversationRowProps(conversation);
    // Rows outside "Pinned" can be dragged onto a project to move them there.
    return (
      <div key={conversation.id} className='min-w-0' {...getDragSourceProps(conversation.id)}>
        <ConversationRow {...rowProps} dimIcon={dimIcon} />
      </div>
    );
  };

  // Collect all sortable IDs for the pinned section
  const pinnedIds = useMemo(() => pinnedConversations.map((c) => c.id), [pinnedConversations]);

  // Codex-style split: project folders (workspaces) on top, free conversations below.
  // Conversations section: keep timeline grouping (today/yesterday/...) but only show non-workspace conversations.
  const conversationOnlySections = useMemo(
    () =>
      timelineSections
        .map((section) => ({
          ...section,
          items: section.items.filter((item) => item.type === 'conversation' && item.conversation),
        }))
        .filter((section) => section.items.length > 0),
    [timelineSections]
  );

  /** The sidebar's Projects section: every project folder, with or without Code rules. */
  const renderProjectSection = (): React.ReactElement => {
    const groups = projectGroups;
    const sectionKey = 'projects';
    const newProjectLabel = t('update.workbarn.newProject');
    return (
      <div className='min-w-0'>
        {!collapsed && (
          <SectionLabel
            sectionKey={sectionKey}
            label={t('conversation.history.projectsSection')}
            trailing={
              desktopProjects && (
                <Tooltip content={newProjectLabel} position='top'>
                  <Button
                    type='text'
                    size='mini'
                    aria-label={newProjectLabel}
                    data-testid='sidebar-new-project'
                    className='-me-4px !size-20px !min-w-0 !p-0 !rd-4px text-t-secondary hover:text-t-primary'
                    icon={<Plus theme='outline' size='14' fill='currentColor' className='block leading-none' />}
                    onClick={() => setProjectCreateVisible(true)}
                  />
                </Tooltip>
              )
            }
          />
        )}
        {!collapsedSections.has(sectionKey) &&
          groups.map((group) => {
            const projectMenu = (
              <Menu
                onClickMenuItem={(key) => {
                  if (key === 'members') {
                    setMembersProject(group);
                    return;
                  }
                  if (key === 'code') {
                    const value = !group.code;
                    void window.workbarnAPI
                      ?.request('projectCode', { root: group.workspace, value })
                      .then(() => mutate(SIDEBAR_PROJECTS_SWR_KEY))
                      .then(() =>
                        Message.success(
                          t(value ? 'update.workbarn.code.rulesOnDone' : 'update.workbarn.code.rulesOffDone', {
                            name: group.displayName,
                          })
                        )
                      )
                      .catch((error: Error) => Message.error(error.message));
                    return;
                  }
                  if (key === 'private') {
                    const value = !group.private;
                    void window.workbarnAPI
                      ?.request('projectPrivate', { root: group.workspace, value })
                      .then(() => mutate(SIDEBAR_PROJECTS_SWR_KEY))
                      .then(() =>
                        Message.success(
                          t(value ? 'update.workbarn.projectPrivateOn' : 'update.workbarn.projectPrivateOff', {
                            name: group.displayName,
                          })
                        )
                      )
                      .catch((error: Error) => Message.error(error.message));
                    return;
                  }
                  if (key === 'archive') {
                    if (!group.conversations.length) {
                      void window.workbarnAPI
                        ?.request('projectHide', { root: group.workspace })
                        .then(() => mutate(SIDEBAR_PROJECTS_SWR_KEY))
                        .catch((error: Error) => Message.error(error.message));
                      return;
                    }
                    handleArchiveProject(group.displayName, group.conversations, group.workspace);
                  }
                }}
              >
                {desktopProjects && (
                  <Menu.Item key='members'>
                    <span className='flex items-center gap-8px'>
                      <Peoples theme='outline' size='14' />
                      {t('update.workbarn.projectMembers')}
                    </span>
                  </Menu.Item>
                )}
                {desktopProjects && (
                  <Menu.Item key='code' data-testid='sidebar-project-code-rules'>
                    <span className='flex items-center gap-8px'>
                      <Code theme='outline' size='14' />
                      {t(group.code ? 'update.workbarn.code.rulesOff' : 'update.workbarn.code.rulesOn')}
                    </span>
                  </Menu.Item>
                )}
                {desktopProjects && (
                  <Menu.Item key='private'>
                    <span className='flex items-center gap-8px'>
                      {group.private ? <Unlock theme='outline' size='14' /> : <Lock theme='outline' size='14' />}
                      {t(group.private ? 'update.workbarn.projectShared' : 'update.workbarn.projectPrivate')}
                    </span>
                  </Menu.Item>
                )}
                <Menu.Item key='archive'>
                  <span className='flex items-center gap-8px'>
                    <FolderClose theme='outline' size='14' />
                    {t('conversation.history.archiveProject')}
                  </span>
                </Menu.Item>
              </Menu>
            );
            return (
              <div
                key={group.workspace}
                className={classNames('min-w-0 rd-8px transition-colors', {
                  'bg-[rgba(var(--primary-6),0.08)]': dropTargetWorkspace === group.workspace,
                })}
                data-testid='sidebar-project-drop-target'
                {...getDropTargetProps(group.workspace, group.displayName)}
              >
                <WorkspaceCollapse
                  expanded={isProjectExpanded(group.workspace)}
                  onToggle={() => toggleProject(group.workspace)}
                  siderCollapsed={collapsed}
                  stickyHeader
                  stickyTop={28}
                  header={
                    <span className='flex items-center gap-6px flex-1 min-w-0'>
                      <span className='text-14px font-[500] truncate text-t-primary min-w-0'>{group.displayName}</span>
                      {group.code && (
                        <Tooltip content={t('update.workbarn.code.rulesTag')} position='top'>
                          <span
                            className='flex-center shrink-0 text-t-tertiary'
                            data-testid='sidebar-project-code-tag'
                            aria-label={t('update.workbarn.code.rulesTag')}
                          >
                            <Code theme='outline' size='12' fill='currentColor' className='block leading-none' />
                          </span>
                        </Tooltip>
                      )}
                    </span>
                  }
                  trailing={
                    <span className='flex items-center gap-6px'>
                      <Tooltip content={t('conversation.history.newConversationInProject')} position='top'>
                        <span
                          role='button'
                          tabIndex={0}
                          aria-label={t('conversation.history.newConversationInProject')}
                          className={classNames(
                            'flex-center cursor-pointer transition-colors text-t-secondary hover:text-t-primary size-20px rd-4px sider-action-btn',
                            isMobile ? 'flex' : 'hidden group-hover:flex'
                          )}
                          onClick={(e) => {
                            e.stopPropagation();
                            openProjectConversation(group);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              e.stopPropagation();
                              openProjectConversation(group);
                            }
                          }}
                        >
                          <Plus theme='outline' size='14' fill='currentColor' className='block leading-none' />
                        </span>
                      </Tooltip>
                      <Dropdown
                        droplist={projectMenu}
                        trigger='click'
                        position='br'
                        getPopupContainer={() => document.body}
                        unmountOnExit={false}
                      >
                        <span
                          aria-label='Project actions'
                          className={classNames(
                            'flex-center cursor-pointer transition-colors text-t-secondary hover:text-t-primary size-20px rd-4px sider-action-btn',
                            isMobile ? 'flex' : 'hidden group-hover:flex'
                          )}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <MoreOne theme='outline' size='14' fill='currentColor' className='block leading-none' />
                        </span>
                      </Dropdown>
                    </span>
                  }
                >
                  <div className={classNames('flex flex-col min-w-0', { 'mt-1px': !collapsed })}>
                    {!collapsed &&
                      teamsForWorkspace(teams, group.workspace)
                        // A team that continues one of these conversations shows as that conversation's row.
                        // So does the team of a conversation shown on its own page (e.g. 「改进 Workbarn」).
                        .filter((team) => !attachedTeamIds.has(team.id) && !homedTeamIds.has(team.id))
                        .map((team) => (
                          <ProjectTeamRow
                            key={team.id}
                            team={team}
                            active={pathname === '/team/' + team.id}
                            isMobile={isMobile}
                            onOpen={() => void navigate('/team/' + team.id)}
                            onRemove={removeTeam}
                          />
                        ))}
                    {!group.conversations.length && (
                      <Button type='text' onClick={() => openProjectConversation(group)}>
                        {t('update.workbarn.newProjectConversation')}
                      </Button>
                    )}
                    {group.conversations.map((conversation) => renderConversation(conversation, true))}
                  </div>
                </WorkspaceCollapse>
              </div>
            );
          })}
      </div>
    );
  };

  if (
    timelineSections.length === 0 &&
    pinnedConversations.length === 0 &&
    projectGroups.length === 0 &&
    !desktopProjects
  ) {
    return (
      <>
        {afterPinnedContent}
        <div className='py-48px flex-center'>
          <Empty description={t('conversation.history.noHistory')} />
        </div>
      </>
    );
  }

  return (
    <>
      <Modal
        title={t('conversation.history.renameTitle')}
        visible={renameModalVisible}
        onOk={handleRenameConfirm}
        onCancel={handleRenameCancel}
        okText={t('conversation.history.saveName')}
        cancelText={t('conversation.history.cancelEdit')}
        confirmLoading={renameLoading}
        okButtonProps={{ disabled: !renameModalName.trim() }}
        style={{ borderRadius: '12px' }}
        alignCenter
        getPopupContainer={() => document.body}
      >
        <Input
          autoFocus
          value={renameModalName}
          onChange={setRenameModalName}
          onPressEnter={handleRenameConfirm}
          placeholder={t('conversation.history.renamePlaceholder')}
          allowClear
        />
      </Modal>

      {batchMode && !collapsed && (
        <div className='px-12px pb-8px pt-2px sticky top-0 z-20 bg-[var(--bg-2)]'>
          <div className='rd-8px bg-fill-1 p-10px flex flex-col gap-8px border border-solid border-[rgba(var(--primary-6),0.08)]'>
            <div className='text-12px leading-18px text-t-secondary'>
              {t('conversation.history.selectedCount', { count: selectedCount })}
            </div>
            <div className='grid grid-cols-2 gap-6px'>
              <Button
                className='!w-full !justify-center !min-w-0 !h-30px !px-8px !text-12px whitespace-nowrap'
                size='mini'
                type='secondary'
                onClick={handleToggleSelectAll}
              >
                {allSelected ? t('common.cancel') : t('conversation.history.selectAll')}
              </Button>
              <Button
                className='!w-full !justify-center !min-w-0 !h-30px !px-8px !text-12px whitespace-nowrap'
                size='mini'
                type='primary'
                onClick={handleBatchArchive}
              >
                {t('conversation.history.batchArchive')}
              </Button>
              <Button
                className='col-span-2 !w-full !justify-center !min-w-0 !h-30px !px-8px !text-12px whitespace-nowrap'
                size='mini'
                type='outline'
                status='danger'
                data-testid='sidebar-batch-delete'
                onClick={handleBatchDelete}
              >
                {t('conversation.history.batchDelete')}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* 归档项目确认弹窗 — 使用项目自家 WorkbarnModal + 圆角线框按钮（归档为非危险态，用主色） */}
      <WorkbarnModal
        visible={archiveProjectTarget !== null}
        style={{ width: '400px' }}
        header={{
          title: t('conversation.history.archiveProjectTitle'),
          showClose: true,
          style: { borderBottom: 'none' },
        }}
        onCancel={handleArchiveProjectCancel}
        footer={
          <div className='flex justify-end gap-12px pt-16px'>
            <button
              type='button'
              className='px-24px py-8px rounded-20px text-14px font-medium transition-all'
              style={{
                border: '1px solid var(--color-border-2)',
                backgroundColor: 'var(--color-fill-2)',
                color: 'var(--color-text-1)',
                cursor: archiveProjectLoading ? 'not-allowed' : 'pointer',
                opacity: archiveProjectLoading ? 0.55 : 1,
              }}
              onMouseEnter={(event) => {
                if (!archiveProjectLoading) event.currentTarget.style.backgroundColor = 'var(--color-fill-3)';
              }}
              onMouseLeave={(event) => {
                if (!archiveProjectLoading) event.currentTarget.style.backgroundColor = 'var(--color-fill-2)';
              }}
              onClick={handleArchiveProjectCancel}
              disabled={archiveProjectLoading}
            >
              {t('common.cancel')}
            </button>
            <button
              type='button'
              className='px-24px py-8px rounded-20px text-14px font-medium transition-all'
              style={{
                border: '1px solid rgb(var(--primary-6))',
                backgroundColor: 'transparent',
                color: 'rgb(var(--primary-6))',
                cursor: archiveProjectLoading ? 'not-allowed' : 'pointer',
                opacity: archiveProjectLoading ? 0.55 : 1,
              }}
              onMouseEnter={(event) => {
                if (!archiveProjectLoading) {
                  event.currentTarget.style.backgroundColor = 'rgba(var(--primary-6), 0.08)';
                }
              }}
              onMouseLeave={(event) => {
                if (!archiveProjectLoading) event.currentTarget.style.backgroundColor = 'transparent';
              }}
              onClick={() => void handleArchiveProjectConfirm()}
              disabled={archiveProjectLoading}
            >
              {archiveProjectLoading ? t('conversation.history.archiving') : t('conversation.history.archiveProject')}
            </button>
          </div>
        }
      >
        <div className='text-14px leading-22px text-t-secondary'>
          {t('conversation.history.archiveProjectConfirm', {
            name: archiveProjectTarget?.name ?? '',
            count: archiveProjectTarget?.conversations.length ?? 0,
          })}
        </div>
      </WorkbarnModal>

      <div>
        {/* L1: Pinned section */}
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToVerticalAxis]}
          onDragEnd={handleDragEnd}
        >
          {pinnedConversations.length > 0 && (
            <div className='min-w-0'>
              {!collapsed && <SectionLabel sectionKey='pinned' label={t('conversation.history.pinnedSection')} />}
              {!collapsedSections.has('pinned') && (
                <SortableContext items={pinnedIds} strategy={verticalListSortingStrategy}>
                  <div className='min-w-0'>
                    {pinnedConversations.map((conversation) => {
                      const props = getConversationRowProps(conversation);
                      return isDragEnabled ? (
                        <SortableConversationRow key={conversation.id} {...props} />
                      ) : (
                        <ConversationRow key={conversation.id} {...props} />
                      );
                    })}
                  </div>
                </SortableContext>
              )}
            </div>
          )}
        </DndContext>

        {/* Slot 由父级（Sider）填入：例如 Team / CronJob sections，位于「置顶」之后、「项目」之前 */}
        {afterPinnedContent}

        {/* L1: Projects section — every project folder (Code rules on or off), peer to conversations */}
        {(projectGroups.length > 0 || desktopProjects) && renderProjectSection()}

        {/* L1: Conversations section — peer to projects, internally split by timeline */}
        {conversationOnlySections.length > 0 && (
          <div className='min-w-0'>
            {!collapsed && (
              <SectionLabel sectionKey='conversations' label={t('conversation.history.conversationsSection')} />
            )}
            {!collapsedSections.has('conversations') &&
              conversationOnlySections.map((section) => (
                <div key={section.timeline} className='min-w-0'>
                  {!collapsed && conversationOnlySections.length > 1 && (
                    <div className='flex items-center px-16px h-24px select-none'>
                      <span className='text-12px text-t-secondary font-[500] leading-none'>{section.timeline}</span>
                    </div>
                  )}
                  {section.items.map((item) =>
                    item.type === 'conversation' && item.conversation ? renderConversation(item.conversation) : null
                  )}
                </div>
              ))}
          </div>
        )}
      </div>
      {desktopProjects && (
        <>
          <ProjectCreateModal visible={projectCreateVisible} onClose={() => setProjectCreateVisible(false)} />
          {membersProject && (
            <ProjectMembersModal
              visible
              onClose={() => setMembersProject(null)}
              project={membersProject}
              teams={teamsForWorkspace(teams, membersProject.workspace)}
            />
          )}
        </>
      )}
    </>
  );
};

export default WorkspaceGroupedHistory;
