import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CODING_SKILL,
  LESSONS_FILE,
  LESSONS_MARKER,
  MAX_LESSONS,
  currentLessons,
  ensureCanonicalSkill,
  librarySkillDir,
  mergeLessons,
  parseLessons,
  renderLessons,
  renderSkill,
  splitOldSkill,
  writeLessons,
  type LessonDraft,
} from '@/process/services/workbarn/memory/coding/skill';
import { DEFAULT_CODE_RULES, readCodeRules } from '@/process/services/workbarn/memory/coding/rules';
import { reviewPrompt, validateReview } from '@/process/services/workbarn/memory/coding/review';

const roots: string[] = [];
const temp = (): string => {
  const base = path.join(process.cwd(), 'reports');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'coding-skill-'));
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const draft = (title: string, extra: Partial<LessonDraft> = {}): LessonDraft => ({
  title,
  scenario: '修界面 bug',
  userSaid: '按钮还是灰的',
  understanding: '状态没算子任务',
  approach: '先看状态从哪来，再把子任务算进去',
  why: '找到了真正的来源',
  evidence: '用户说"好了"',
  ...extra,
});

describe('coding skill file', () => {
  it('renders a valid skill and reads its lessons back', () => {
    const lessons = mergeLessons([], [draft('先找状态来源'), draft('改完跑真实窗口')], '2026-11-07');
    const index = renderSkill(lessons);
    expect(index.startsWith(`---\nname: ${CODING_SKILL}\ndescription: `)).toBe(true);
    // SKILL.md lists the titles only; the lessons themselves are in the file next to it.
    expect(index).toContain('- C001 先找状态来源\n- C002 改完跑真实窗口\n');
    expect(index).toContain(LESSONS_FILE);
    expect(index).not.toContain('- 场景：');
    const text = renderLessons(lessons);
    expect(text).toContain(LESSONS_MARKER);
    const parsed = parseLessons(text);
    expect(parsed.map((lesson) => lesson.id)).toEqual(['C001', 'C002']);
    expect(parsed[0].title).toBe('先找状态来源');
    expect(parsed[0].body).toContain('- 怎么做对的：先看状态从哪来');
    expect(parsed[0].body).toContain('- 更新：2026-11-07');
  });

  it('keeps hand-edited lessons and replaces a merged one in place of the old', () => {
    const edited = renderLessons(mergeLessons([], [draft('A'), draft('B')], '2026-11-01')).replace(
      '- 场景：修界面 bug',
      '- 场景：用户自己改过的场景'
    );
    const existing = parseLessons(edited);
    expect(existing[0].body).toContain('用户自己改过的场景');
    const merged = mergeLessons(existing, [draft('A 合并版', { replaces: 'C001' }), draft('C')], '2026-11-07');
    expect(merged.map((lesson) => `${lesson.id} ${lesson.title}`)).toEqual(['C002 B', 'C001 A 合并版', 'C003 C']);
  });

  it('drops the oldest lessons above the limit', () => {
    const drafts = Array.from({ length: MAX_LESSONS + 5 }, (_, index) => draft('L' + index));
    const merged = mergeLessons([], drafts, '2026-11-07');
    expect(merged).toHaveLength(MAX_LESSONS);
    expect(merged[0].title).toBe('L5');
  });

  it('prefers the library copy and writes both copies', () => {
    const root = temp();
    const knowledge = path.join(root, 'knowledge');
    const database = path.join(root, 'desktop', 'workbarn', 'workbarn-backend.db');
    const canonical = ensureCanonicalSkill(knowledge);
    expect(parseLessons(fs.readFileSync(path.join(canonical, LESSONS_FILE), 'utf8'))).toEqual([]);
    // Not imported yet: only Workbarn's own copy is written.
    writeLessons(knowledge, database, mergeLessons([], [draft('A')], '2026-11-07'));
    expect(fs.existsSync(librarySkillDir(database))).toBe(false);
    expect(currentLessons(knowledge, database).map((lesson) => lesson.title)).toEqual(['A']);
    // Imported and edited on the Skills page: the library copy wins and is updated too.
    fs.mkdirSync(librarySkillDir(database), { recursive: true });
    fs.writeFileSync(
      path.join(librarySkillDir(database), 'SKILL.md'),
      // The older layout: every lesson in SKILL.md itself.
      renderLessons(mergeLessons([], [draft('Library')], '2026-11-07'))
    );
    const lessons = currentLessons(knowledge, database);
    expect(lessons.map((lesson) => lesson.title)).toEqual(['Library']);
    writeLessons(knowledge, database, mergeLessons(lessons, [draft('New')], '2026-11-08'));
    for (const directory of [canonical, librarySkillDir(database)])
      expect(
        parseLessons(fs.readFileSync(path.join(directory, LESSONS_FILE), 'utf8')).map((lesson) => lesson.title)
      ).toEqual(['Library', 'New']);
  });

  it('moves the lessons of an older SKILL.md to lessons.md once, without losing any', () => {
    const directory = temp();
    const lessons = mergeLessons([], [draft('A'), draft('B')], '2026-11-07');
    fs.writeFileSync(path.join(directory, 'SKILL.md'), renderLessons(lessons));
    splitOldSkill(directory);
    const file = path.join(directory, LESSONS_FILE);
    expect(parseLessons(fs.readFileSync(file, 'utf8'))).toEqual(lessons);
    expect(fs.readFileSync(path.join(directory, 'SKILL.md'), 'utf8')).toBe(renderSkill(lessons));
    // A hand edit in lessons.md afterwards stays.
    fs.writeFileSync(file, renderLessons(lessons.slice(1)));
    splitOldSkill(directory);
    expect(parseLessons(fs.readFileSync(file, 'utf8')).map((lesson) => lesson.title)).toEqual(['B']);
  });
});

describe('Code mode rules', () => {
  it('seeds the default rules once and then follows the user file', () => {
    const knowledge = path.join(temp(), 'knowledge');
    expect(readCodeRules(knowledge)).toBe(DEFAULT_CODE_RULES.trim());
    const file = path.join(knowledge, 'coding', 'rules.md');
    expect(fs.readFileSync(file, 'utf8')).toBe(DEFAULT_CODE_RULES);
    fs.writeFileSync(file, '只说中文');
    expect(readCodeRules(knowledge)).toBe('只说中文');
    fs.writeFileSync(file, '   ');
    expect(readCodeRules(knowledge)).toBe(DEFAULT_CODE_RULES.trim());
  });
});

describe('review output', () => {
  it('keeps complete drafts only and ignores unknown merge targets', () => {
    const existing = parseLessons(renderLessons(mergeLessons([], [draft('A')], '2026-11-07')));
    const drafts = validateReview(
      {
        lessons: [
          { ...draft('merge'), replaces: 'C001' },
          { ...draft('unknown target'), replaces: 'C999' },
          { ...draft('missing why'), why: '  ', replaces: '' },
          { ...draft('x'), replaces: '' },
          { ...draft('over limit'), replaces: '' },
        ],
      },
      existing
    );
    expect(drafts.map((item) => [item.title, item.replaces])).toEqual([
      ['merge', 'C001'],
      ['unknown target', undefined],
      ['x', undefined],
    ]);
    expect(validateReview(null, existing)).toEqual([]);
  });

  it('puts the catalog and the marked transcript in the prompt, newest kept when over budget', () => {
    const prompt = reviewPrompt(
      [
        { role: 'user', at: 0, text: 'OLD-REQUEST', earlier: true },
        { role: 'assistant', at: 1, text: 'x'.repeat(5000), earlier: false },
        { role: 'user', at: 2, text: 'NEW-THANKS', earlier: false },
      ],
      [{ id: 'C001', title: '旧经验', body: '' }],
      3000
    );
    expect(prompt).toContain('C001 旧经验');
    expect(prompt).toContain('NEW-THANKS');
    expect(prompt).not.toContain('OLD-REQUEST');
    expect(prompt).toContain('更早的内容已省略');
  });
});
