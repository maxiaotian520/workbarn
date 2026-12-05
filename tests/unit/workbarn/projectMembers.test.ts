import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import { createProject, validateMembers } from '@/process/services/workbarn/memory/projects';

const claude = { assistantId: 'claude-code', name: 'Claude Code', backend: 'claude' };
const codex = { assistantId: 'codex', name: 'Codex', backend: 'codex' };

let dir: string;
let memory: MemoryStore;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-members-'));
  memory = new MemoryStore(dir);
});
afterEach(() => {
  memory.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('project members', () => {
  it('marks exactly one leader: the chosen one, else the first member', () => {
    expect(validateMembers([claude, codex]).map((member) => member.leader)).toEqual([true, false]);
    expect(validateMembers([claude, { ...codex, leader: true }]).map((member) => member.leader)).toEqual([false, true]);
    expect(
      validateMembers([
        { ...claude, leader: true },
        { ...codex, leader: true },
      ]).filter((member) => member.leader)
    ).toHaveLength(1);
    expect(validateMembers(undefined)).toEqual([]);
  });
  it('allows the same assistant twice but rejects malformed or oversized lists', () => {
    expect(validateMembers([claude, claude])).toHaveLength(2);
    expect(() => validateMembers([{ name: 'x' }])).toThrow('Invalid project member');
    expect(() => validateMembers([{ assistantId: 'a\nb', name: 'x' }])).toThrow('Invalid project member');
    expect(() => validateMembers(Array.from({ length: 11 }, () => claude))).toThrow('at most 10');
    expect(() => validateMembers('claude')).toThrow();
  });
  it('stores the picked members with a new project and keeps them when the folder is reopened', async () => {
    const project = await createProject(
      memory,
      dir,
      { mode: 'new', name: 'team-project', members: [claude, { ...codex, leader: true }] },
      (p) => p
    );
    expect(project.members).toEqual([
      { ...claude, leader: false },
      { ...codex, leader: true },
    ]);
    const reopened = await createProject(memory, dir, { mode: 'existing', root: project.workspace }, (p) => p);
    expect(reopened.members).toEqual(project.members);
    expect(memory.projects().find((row) => row.id === project.id)?.members).toEqual(project.members);
  });
  it('replaces the members of an existing project and keeps it in the sidebar', async () => {
    const project = await createProject(memory, dir, { mode: 'new', name: 'solo', members: [claude] }, (p) => p);
    await memory.register(project.workspace, { sidebar: false });
    const updated = await memory.register(project.workspace, { sidebar: true, members: validateMembers([codex]) });
    expect(updated).toMatchObject({ sidebar: true, members: [{ ...codex, leader: true }] });
  });
});
