import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, safePath } from '../io';
import { codingDirectory } from './rules';

/** Skill name in the Workbarn skills library (also the folder name WorkbarnCore copies it to). */
export const CODING_SKILL = 'coding';
/** The full lessons, next to SKILL.md. SKILL.md itself only lists their titles, so opening the skill stays cheap. */
export const LESSONS_FILE = 'lessons.md';
/** Everything after this marker is the lesson list; text above it is the file's fixed introduction. */
export const LESSONS_MARKER = '<!-- workbarn-coding-lessons -->';
/** Keeps the title list in SKILL.md short enough to read whenever a coding task starts. */
export const MAX_LESSONS = 60;
const MAX_TITLE = 80;
const MAX_BODY = 900;

export type CodingLesson = { id: string; title: string; body: string };

const HEADER = `---
name: ${CODING_SKILL}
description: Workbarn coding lessons - proven approaches distilled from past coding sessions (what the user asked, how it was understood, what finally worked and why). Skim the titles when starting a coding task - fixing bugs, adding features, debugging, building or testing - and open only the entries that match it.
---

# coding 经验库

这些经验由 Workbarn Code 模式在后台复盘编码对话后自动总结。只收录被证明有效的做法：用户表示满意、测试或构建通过、之后没有被改回去。

用法：先看下面的标题，有和当前任务相关的，再到同一文件夹的 \`${LESSONS_FILE}\` 里搜它的编号（如 \`### C001\`），只读那一条；没有相关的就直接开工。经验是参考，和现在的代码或用户的要求不一致时，以后者为准。

要改或删条目，改 \`${LESSONS_FILE}\`；下面的目录由程序按它生成。

## 目录
`;

const LESSONS_HEADER = `# coding 经验全文

每条经验一节，标题和 SKILL.md 的目录对应。条目可以直接改或删，下次总结会在你改过的版本上继续。

${LESSONS_MARKER}
`;

const clip = (text: string, size: number): string => {
  const value = text.trim();
  return value.length > size ? value.slice(0, size - 1) + '…' : value;
};

/** Read the lessons from lessons.md, or from an older SKILL.md that still holds them (tolerates hand edits: anything under a `### Cnnn title` heading is its body). */
export function parseLessons(markdown: string): CodingLesson[] {
  const at = markdown.indexOf(LESSONS_MARKER);
  if (at < 0) return [];
  const lessons: CodingLesson[] = [];
  let current: CodingLesson | undefined;
  for (const line of markdown.slice(at + LESSONS_MARKER.length).split(/\r?\n/)) {
    const heading = /^###\s+(C\d{3,})\s+(.*)$/.exec(line);
    if (heading) {
      if (current) lessons.push(current);
      current = { id: heading[1], title: heading[2].trim(), body: '' };
    } else if (current) current.body += line + '\n';
  }
  if (current) lessons.push(current);
  return lessons.map((lesson) => ({ ...lesson, body: lesson.body.trim() })).filter((lesson) => lesson.title);
}

/** SKILL.md: how to use the skill, and one line per lesson. */
export function renderSkill(lessons: CodingLesson[]): string {
  return HEADER + '\n' + lessons.map((lesson) => `- ${lesson.id} ${clip(lesson.title, MAX_TITLE)}\n`).join('');
}

/** lessons.md: every lesson in full. */
export function renderLessons(lessons: CodingLesson[]): string {
  return (
    LESSONS_HEADER +
    lessons.map((lesson) => `\n### ${lesson.id} ${clip(lesson.title, MAX_TITLE)}\n${lesson.body.trim()}\n`).join('')
  );
}

/** The next free lesson id (C001, C002, …), never reusing an id that is still in the list. */
export function nextLessonId(lessons: CodingLesson[]): string {
  const highest = lessons.reduce((max, lesson) => Math.max(max, Number(lesson.id.slice(1)) || 0), 0);
  return 'C' + String(highest + 1).padStart(3, '0');
}

export type LessonDraft = {
  /** An existing lesson this one improves or merges with; it is replaced and moved to the end (newest). */
  replaces?: string;
  title: string;
  scenario: string;
  userSaid: string;
  understanding: string;
  approach: string;
  why: string;
  evidence: string;
};

export function lessonBody(draft: LessonDraft, date: string): string {
  return clip(
    [
      `- 场景：${draft.scenario.trim()}`,
      `- 用户怎么说：${draft.userSaid.trim()}`,
      `- AI 怎么理解：${draft.understanding.trim()}`,
      `- 怎么做对的：${draft.approach.trim()}`,
      `- 为什么有效：${draft.why.trim()}`,
      `- 证据：${draft.evidence.trim()}`,
      `- 更新：${date}`,
    ].join('\n'),
    MAX_BODY
  );
}

/**
 * Apply new drafts to the list: a draft naming an existing lesson replaces it (moved to the end), any other draft is
 * appended with a new id. The oldest lessons drop off once the list is over `MAX_LESSONS`.
 */
export function mergeLessons(existing: CodingLesson[], drafts: LessonDraft[], date: string): CodingLesson[] {
  let lessons = [...existing];
  for (const draft of drafts) {
    const replaced = draft.replaces ? lessons.find((lesson) => lesson.id === draft.replaces) : undefined;
    const id = replaced ? replaced.id : nextLessonId(lessons);
    if (replaced) lessons = lessons.filter((lesson) => lesson.id !== replaced.id);
    lessons.push({ id, title: clip(draft.title, MAX_TITLE), body: lessonBody(draft, date) });
  }
  return lessons.slice(-MAX_LESSONS);
}

/** Workbarn's own copy of the skill folder (the import source). */
export function canonicalSkillDir(knowledgeBase: string): string {
  return safePath(codingDirectory(knowledgeBase), 'skill', CODING_SKILL);
}

/** Where WorkbarnCore keeps the imported copy for the local user (`<data>/skills/users/system_default_user/coding`). */
export function librarySkillDir(coreDatabase: string): string {
  return path.join(path.dirname(coreDatabase), 'skills', 'users', 'system_default_user', CODING_SKILL);
}

const read = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};

const writeSkill = (directory: string, lessons: CodingLesson[]): void => {
  // The lessons first: a crash in between leaves an old title list, never a list without its lessons.
  atomicWrite(path.join(directory, LESSONS_FILE), renderLessons(lessons));
  atomicWrite(path.join(directory, 'SKILL.md'), renderSkill(lessons));
};

/** The lessons of one skill folder; undefined when there is no skill in it. */
const readLessons = (directory: string): CodingLesson[] | undefined => {
  const text = read(path.join(directory, LESSONS_FILE)) ?? read(path.join(directory, 'SKILL.md'));
  return text === undefined ? undefined : parseLessons(text);
};

/** Make sure Workbarn's copy exists (empty lesson list on first use). Returns its folder. */
export function ensureCanonicalSkill(knowledgeBase: string): string {
  const directory = canonicalSkillDir(knowledgeBase);
  if (!fs.existsSync(path.join(directory, 'SKILL.md'))) writeSkill(directory, []);
  else splitOldSkill(directory);
  return directory;
}

/** Up to 2026-12 SKILL.md held every lesson in full; move them to lessons.md once and leave the titles behind. */
export function splitOldSkill(directory: string): void {
  if (fs.existsSync(path.join(directory, LESSONS_FILE))) return;
  if (!read(path.join(directory, 'SKILL.md'))?.includes(LESSONS_MARKER)) return;
  writeSkill(directory, readLessons(directory) ?? []);
}

/**
 * The current lessons. The library copy wins when it exists, so edits made by hand are kept and built upon instead
 * of being overwritten by Workbarn's copy.
 */
export function currentLessons(knowledgeBase: string, coreDatabase: string): CodingLesson[] {
  return readLessons(librarySkillDir(coreDatabase)) ?? readLessons(ensureCanonicalSkill(knowledgeBase)) ?? [];
}

/** Write the lessons to Workbarn's copy and, when the skill is already in the library, to the library copy too. */
export function writeLessons(knowledgeBase: string, coreDatabase: string, lessons: CodingLesson[]): void {
  writeSkill(canonicalSkillDir(knowledgeBase), lessons);
  const library = librarySkillDir(coreDatabase);
  if (fs.existsSync(path.join(library, 'SKILL.md'))) writeSkill(library, lessons);
}
