import type { TChatConversation } from '@/common/config/storage';
import { LEGACY_WORKBARN_CATEGORY } from '@/common/platformTypes';
import type { ImprovementCategory, ImprovementInfo, MaintenanceFinding, PlatformAction } from '@/common/platformTypes';
import { linkedTeamIdOf } from '@/renderer/pages/conversation/GroupedHistory/utils/linkedTeam';

/** Where conversations of an unknown category are listed. */
export const FALLBACK_CATEGORY = 'other';
/** Weekly-maintenance findings are about Workbarn itself. */
export const FIX_CATEGORY = 'workbarn';

/** i18n keys of the built-in categories (their stored names are the Chinese defaults). */
const BUILTIN_LABEL: Record<string, string> = {
  workbarn: 'update.workbench.categoryWorkbarn',
  apps: 'update.workbench.categoryApps',
  other: 'update.workbench.categoryOther',
};

export const categoryLabel = (category: ImprovementCategory, t: (key: string) => string): string =>
  category.builtin && BUILTIN_LABEL[category.id] ? t(BUILTIN_LABEL[category.id]) : category.name;

export const improvementCategoryOf = (row: TChatConversation): string | undefined => {
  const value = (row.extra as { workbarn_improvement?: unknown } | undefined)?.workbarn_improvement;
  if (typeof value !== 'string' || !value) return undefined;
  // Conversations filed before the rename to Workbarn belong to the same category.
  return value === LEGACY_WORKBARN_CATEGORY ? FIX_CATEGORY : value;
};

/** The team a conversation is a member of. */
const memberTeamIdOf = (row: { extra?: unknown }): string | undefined => {
  const extra = row.extra as { team_id?: unknown; teamId?: unknown } | undefined;
  const value = extra?.team_id ?? extra?.teamId;
  return typeof value === 'string' && value ? value : undefined;
};

const lastActive = (row: TChatConversation): number => row.modified_at || row.created_at || 0;

const folderKey = (value: unknown): string =>
  typeof value === 'string' ? value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : '';

/**
 * Ordinary conversations about the platform that are not yet in the workbench: those working in the platform root,
 * plus the other conversations of the same sidebar project (e.g. team members working elsewhere). The teammates of an
 * improvement conversation are left out: they are already shown in it, as its group chat.
 */
export function platformConversations(conversations: TChatConversation[], root: string): TChatConversation[] {
  const target = folderKey(root);
  if (!target) return [];
  const inRoot = (row: TChatConversation): boolean =>
    folderKey((row.extra as { workspace?: unknown } | undefined)?.workspace) === target;
  const projects = new Set(
    conversations.filter((row) => inRoot(row) && row.project_id).map((row) => row.project_id as string)
  );
  const joined = new Set<string>();
  for (const row of conversations) {
    const teamId = improvementCategoryOf(row) ? linkedTeamIdOf(row) : undefined;
    if (teamId) joined.add(teamId);
  }
  const isTeammate = (row: TChatConversation): boolean => {
    const teamId = memberTeamIdOf(row);
    return Boolean(teamId && joined.has(teamId));
  };
  return conversations.filter(
    (row) =>
      !improvementCategoryOf(row) &&
      !isTeammate(row) &&
      (row.extra as { is_health_check?: boolean } | undefined)?.is_health_check !== true &&
      (inRoot(row) || (row.project_id !== undefined && projects.has(row.project_id)))
  );
}

/** Improvement conversations per category id, newest first; unknown categories are listed under 「其他」. */
export function groupConversations(
  conversations: TChatConversation[],
  categories: ImprovementCategory[]
): Record<string, TChatConversation[]> {
  const known = new Set(categories.map((row) => row.id));
  const groups: Record<string, TChatConversation[]> = Object.fromEntries(
    categories.map((row): [string, TChatConversation[]] => [row.id, []])
  );
  for (const row of conversations) {
    const category = improvementCategoryOf(row);
    if (!category) continue;
    const target = known.has(category) ? category : FALLBACK_CATEGORY;
    (groups[target] ??= []).push(row);
  }
  for (const list of Object.values(groups)) list.sort((a, b) => lastActive(b) - lastActive(a));
  return groups;
}

/**
 * Hidden first-message context of an improvement conversation: how changes are made, built, installed and recorded.
 * The chat shows only what the user typed (see `buildEditedInput`).
 */
export function improvementContext(info: ImprovementInfo, category: string): string {
  const root = info.root;
  const source = info.source ?? '(unresolved: ask the user which source workspace is active)';
  const scripts = `${root}\\scripts\\workbarn`;
  return [
    `Workbarn improvement conversation. Category: ${category}.`,
    `You are working on the Workbarn platform itself (platform root: ${root}) with full permissions, like a terminal session.`,
    `- Make source changes ONLY in the active source workspace: ${source}. Never edit the running release (${root}\\releases) or the data folder (${root}\\data) by hand.`,
    '- When the change is complete, build it and get it ready:',
    `  1. powershell -ExecutionPolicy Bypass -File ${scripts}\\Build-Platform.ps1 -SourceRoot "${source}" -ReleaseRoot "${root}\\releases\\<new-run-id>" -RunValidation`,
    `  2. bun ${scripts}\\candidate.ts register --run-id <new-run-id> --workspace "${source}" --title "<short title>" --detail "<what changed>"`,
    `  3. powershell -ExecutionPolicy Bypass -File ${scripts}\\Install-Candidate.ps1 -RunId <new-run-id> -CheckOnly`,
    `  4. powershell -ExecutionPolicy Bypass -File ${scripts}\\Install-Candidate.ps1 -RunId <new-run-id>`,
    '- Step 4 does not close or change the running Workbarn: the new version starts when the user quits Workbarn and opens it again, or restarts the computer. Never close, stop or restart Workbarn yourself. Tell the user it is ready and end with <!--task:waiting_restart-->; check the result after that restart.',
    `- Append a numbered entry to ${root}\\Explanation.md (改动记录 section, next number) following its 永久规则.`,
    `- Rules or decisions the whole project must remember also go to the platform notes: ${info.notes}.`,
    '- A source checkpoint was taken when this conversation started; the user can revert its changes from the workbench.',
  ].join('\n');
}

/** First message proposed for fixing a weekly-maintenance finding; the user edits it before sending. */
export function findingRequest(finding: MaintenanceFinding, intro: string): string {
  return [intro, '', finding.title, '', finding.detail, ...(finding.files?.length ? ['', ...finding.files] : [])]
    .join('\n')
    .trim();
}

/** Short conversation name from the first request. */
export const conversationTitle = (request: string, limit = 40): string => {
  const line = request.replace(/\s+/g, ' ').trim();
  return line.length > limit ? line.slice(0, limit - 1) + '…' : line;
};

/** Calls a Workbarn module action; rejects when the desktop bridge is missing. */
export async function platformRequest<T>(action: PlatformAction, payload?: Record<string, unknown>): Promise<T> {
  if (!window.workbarnAPI) throw new Error('Workbarn desktop bridge is unavailable.');
  return (await window.workbarnAPI.request(action, payload)) as T;
}
