import type { AutoBrand, AutoTask } from './types';

/**
 * Cross-brand reviews of risky Auto code changes. When auto_merge meets a risky change that no review approved,
 * AutoWorkers dispatches a review task to the OTHER brand with the prompt below; the reviewer ends its answer with a
 * `VERDICT: APPROVE` or `VERDICT: CHANGES_NEEDED` line followed by its findings, which `parseVerdict` reads.
 * No Node imports: pure text.
 */

export type ReviewVerdict = 'approve' | 'changes_needed';

/** The brand that reviews a change written by `brand` (never Gemini: it is the weakest of the three at code). */
export const otherBrand = (brand: AutoBrand): AutoBrand => (brand === 'claude' ? 'codex' : 'claude');

/** What the review task is asked to do: read the change of `task` at `head` and give a verdict. */
export function reviewPrompt(task: AutoTask, head: string, diff: string, reasons: string[]): string {
  const worktree = task.worktree;
  return [
    `Review a code change another AI agent (${task.brand}) made for the task "${task.title}". Do not change any files: read and judge only.`,
    worktree
      ? `Branch ${worktree.branch} in the git worktree ${worktree.path}, base commit ${worktree.base}, reviewed HEAD ${head}. Read whatever you need there (git diff ${worktree.base.slice(0, 12)} ${head.slice(0, 12)}, the surrounding code).`
      : `Reviewed HEAD ${head}.`,
    `It was flagged as risky because of: ${reasons.join(', ') || 'unknown'}.`,
    'Check correctness, security, permissions, concurrency, data safety and whether the change does what the task asked; untested changes need extra care.',
    `The task given to the agent:\n${task.prompt.slice(0, 4000)}`,
    `The diff:\n\`\`\`diff\n${diff}\n\`\`\``,
    'End your answer with exactly one verdict line, then your findings below it:',
    'VERDICT: APPROVE',
    'or',
    'VERDICT: CHANGES_NEEDED',
    'Use CHANGES_NEEDED for any problem that must be fixed before merging, and list each one (file, what is wrong, how to fix it).',
  ].join('\n\n');
}

const VERDICT_LINE = /^[\s>*_`#-]*VERDICT[\s*_`]*:[\s*_`]*(APPROVE|CHANGES[_ ]NEEDED)\b/i;

/**
 * The verdict of a review answer: its last `VERDICT:` line (markdown emphasis allowed) and the text after it as the
 * findings (the text before it when nothing follows). No verdict line → `null` with the whole answer as findings.
 */
export function parseVerdict(reply: string): { verdict: ReviewVerdict | null; findings: string } {
  const lines = reply.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = VERDICT_LINE.exec(lines[index]);
    if (!match) continue;
    const verdict: ReviewVerdict = /^approve$/i.test(match[1]) ? 'approve' : 'changes_needed';
    const after = lines
      .slice(index + 1)
      .join('\n')
      .trim();
    const before = lines.slice(0, index).join('\n').trim();
    return { verdict, findings: after || before };
  }
  return { verdict: null, findings: reply.trim() };
}
