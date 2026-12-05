import fs from 'node:fs';
import path from 'node:path';
import type { KnowledgeProject, ProjectMember } from '@/common/platformTypes';
import type { MemoryStore } from './MemoryStore';
import { inside } from '../processTools';

const MAX_MEMBERS = 10;
const text = (value: unknown, limit: number): string | undefined => {
  const result = typeof value === 'string' ? value.trim() : '';
  return result && result.length <= limit && ![...result].some((char) => char.charCodeAt(0) < 32) ? result : undefined;
};

/**
 * Validate the assistants picked for a project. Exactly one member is the leader (the first one
 * unless another is marked); duplicates are allowed because the same assistant may fill two roles.
 */
export function validateMembers(value: unknown): ProjectMember[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_MEMBERS) throw new Error('Choose at most 10 project members.');
  const members = value.map((row): ProjectMember => {
    const item = row && typeof row === 'object' ? (row as Record<string, unknown>) : {};
    const assistantId = text(item.assistantId, 200);
    const name = text(item.name, 200);
    if (!assistantId || !name) throw new Error('Invalid project member.');
    const backend = text(item.backend, 100);
    return { assistantId, name, ...(backend ? { backend } : {}), leader: item.leader === true };
  });
  const leader = Math.max(
    0,
    members.findIndex((member) => member.leader)
  );
  return members.map((member, index) => ({ ...member, leader: index === leader }));
}

/** Link existing sources without copying them, or create a new empty folder under the platform's parent. */
export async function createProject(
  store: MemoryStore,
  base: string,
  input: Record<string, unknown>,
  allowed: (workspace: string) => string
): Promise<KnowledgeProject> {
  let workspace: string;
  if (input.mode === 'existing') {
    workspace = allowed(String(input.root || ''));
    if (!fs.statSync(workspace).isDirectory()) throw new Error('Select a project folder.');
  } else if (input.mode === 'new') {
    const name = String(input.name || '').trim();
    if (
      !name ||
      name.length > 100 ||
      [...name].some((char) => '<>:"/\\|?*'.includes(char) || char.charCodeAt(0) < 32) ||
      /[. ]$/.test(name) ||
      /^\.+$/.test(name) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)
    )
      throw new Error('Invalid project folder name.');
    workspace = inside(base, path.join(base, name));
    if (fs.existsSync(workspace)) throw new Error('The folder already exists. Use the existing project option.');
    fs.mkdirSync(workspace);
  } else throw new Error('Choose a project creation mode.');
  // There is one kind of project. Code rules are a per-project switch: `code: true` turns them on here; without it a
  // folder that is opened again keeps the setting it already has (the project menu turns the rules off).
  // Reopening a project without picking anyone keeps the members it already has.
  const members = validateMembers(input.members);
  return store.register(workspace, {
    sidebar: true,
    ...(input.code === true ? { code: true } : {}),
    ...(members.length ? { members } : {}),
  });
}
