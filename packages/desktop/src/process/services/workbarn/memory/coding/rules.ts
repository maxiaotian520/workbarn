import fs from 'node:fs';
import { atomicWrite, safePath } from '../io';

/** Longest rules text sent with a message; the file is user-editable, so it is clipped rather than trusted. */
const MAX_RULES = 4000;

/**
 * The standing Code-mode rules (user decision, 2026-11-07). Seeded into `knowledge/coding/rules.md` the first time
 * and read from there afterwards, so the user can edit them without a rebuild.
 */
export const DEFAULT_CODE_RULES = `# Workbarn Code 模式规则（对所有 agent 都有效）

1. 说人话：所有反馈、中间进度、计划和最后总结，都用简单直白的中文。专业词第一次出现时，用一句白话解释它是什么。
2. 积累经验：Workbarn 会在后台复盘这个对话，把被证明有效的做法写进 \`coding\` 技能。开始编码任务前，先看 coding 技能里相关的经验；做完时说清楚哪些尝试没成功、最后哪种做法成功了、为什么有效，方便复盘。
3. 单独一层：这是 Workbarn 加在 CLI 外面的一层。不要改 ~/.claude、~/.codex 等 CLI 自己的配置，除非用户明确要求；项目自己的规则文件（CLAUDE.md、AGENTS.md 等）照常遵守。
`;

export function codingDirectory(knowledgeBase: string): string {
  const directory = safePath(knowledgeBase, 'coding');
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

/** The current Code-mode rules: the user's file, or the defaults (written once so the user has a file to edit). */
export function readCodeRules(knowledgeBase: string): string {
  const file = safePath(codingDirectory(knowledgeBase), 'rules.md');
  if (!fs.existsSync(file)) atomicWrite(file, DEFAULT_CODE_RULES);
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8').trim();
  } catch {
    text = '';
  }
  if (!text) text = DEFAULT_CODE_RULES.trim();
  return text.length > MAX_RULES ? text.slice(0, MAX_RULES - 1) + '…' : text;
}
