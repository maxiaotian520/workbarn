/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import type { TChatConversation } from '@/common/config/storage';
import type { KnowledgeProject, ProjectMember } from '@/common/platformTypes';
import { useConversationHistoryContext } from '@/renderer/hooks/context/ConversationHistoryContext';
import { useMemo } from 'react';
import useSWR from 'swr';

export type SidebarProject = {
  workspace: string;
  displayName: string;
  conversations: TChatConversation[];
  /** Assistants picked for the project; two or more mean it works as a team. */
  members?: ProjectMember[];
  /** Memory stays inside this project instead of being shared. */
  private?: boolean;
  /** Code rules are on: conversations in this folder carry the Code rules and the coding skill. */
  code?: boolean;
};

/** SWR key shared by every consumer of the registered Workbarn project list. */
export const SIDEBAR_PROJECTS_SWR_KEY = 'workbarn.projects';

export const normalizeWorkspaceKey = (value: string): string =>
  value.replaceAll('\\', '/').replace(/\/$/, '').toLowerCase();

/** Every registered Workbarn project (also the ones hidden from the sidebar). */
export const useRegisteredProjects = (): KnowledgeProject[] => {
  const { data = [] } = useSWR<KnowledgeProject[]>(SIDEBAR_PROJECTS_SWR_KEY, async () => {
    const value = (await window.workbarnAPI?.request('knowledgeStatus')) as
      | { projects?: KnowledgeProject[] }
      | undefined;
    return value?.projects || [];
  });
  return data;
};

/** The registered project for a folder, if any. */
export const findRegisteredProject = (projects: KnowledgeProject[], workspace: string): KnowledgeProject | undefined =>
  workspace
    ? projects.find((project) => normalizeWorkspaceKey(project.workspace) === normalizeWorkspaceKey(workspace))
    : undefined;

/**
 * Projects shown in the sidebar and in every project picker: workspaces that already have conversations (most recent
 * first), followed by registered projects that have no conversations yet. There is one list; whether a project
 * carries the Code rules is a per-project switch (`code`), not a separate kind of project.
 */
export const useSidebarProjects = (): SidebarProject[] => {
  const registeredProjects = useRegisteredProjects();
  const { groupedHistory } = useConversationHistoryContext();
  const { timelineSections } = groupedHistory;

  return useMemo(() => {
    const seen = new Set<string>();
    const groups: SidebarProject[] = [];
    const registered = (workspace: string): KnowledgeProject | undefined =>
      findRegisteredProject(registeredProjects, workspace);
    for (const section of timelineSections) {
      for (const item of section.items) {
        if (item.type === 'workspace' && item.workspaceGroup && !seen.has(item.workspaceGroup.workspace)) {
          seen.add(item.workspaceGroup.workspace);
          const project = registered(item.workspaceGroup.workspace);
          groups.push({
            workspace: item.workspaceGroup.workspace,
            displayName: item.workspaceGroup.display_name,
            conversations: item.workspaceGroup.conversations,
            members: project?.members,
            private: project?.private,
            code: project?.code,
          });
        }
      }
    }
    for (const project of registeredProjects) {
      if (!project.sidebar) continue;
      const key = normalizeWorkspaceKey(project.workspace);
      if (!groups.some((group) => normalizeWorkspaceKey(group.workspace) === key))
        groups.push({
          workspace: project.workspace,
          displayName: project.name,
          conversations: [],
          members: project.members,
          private: project.private,
          code: project.code,
        });
    }
    return groups;
  }, [timelineSections, registeredProjects]);
};
