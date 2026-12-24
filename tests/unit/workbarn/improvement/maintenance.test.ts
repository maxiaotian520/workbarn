import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliUpdateState, MaintenanceReport, UpdateSettings } from '@/common/platformTypes';
import { cliVerdict, findingFiles, parseVerdicts } from '@/process/services/workbarn/improvement/maintenance/recheck';
import {
  MaintenanceService,
  type MaintenanceDeps,
} from '@/process/services/workbarn/improvement/maintenance/MaintenanceService';
import {
  collectLogErrors,
  diffModels,
  parseAgentModels,
  parseTscErrors,
  parseVitestFailures,
  skillFolders,
  permanentRules,
  sanitizeFindings,
} from '@/process/services/workbarn/improvement/maintenance/steps';

const SETTINGS: UpdateSettings = {
  enabled: true,
  weekday: 1,
  time: '10:00',
  timezone: 'America/Los_Angeles',
  engine: 'codex',
  analyseAutomatically: false,
};
const target = (engine: 'claude' | 'codex', status: CliUpdateState['targets']['claude']['status']) => ({
  engine,
  path: engine,
  current: '1.0.0',
  latest: '1.1.0',
  models: engine === 'codex' ? [{ id: 'gpt-6.1-sol', label: 'GPT', efforts: [] }] : [],
  status,
  error: status === 'failed' ? 'npm unreachable' : null,
  checkedAt: null,
  history: [],
});
const cliState = (status: CliUpdateState['targets']['claude']['status'] = 'current'): CliUpdateState => ({
  autoUpdate: true,
  running: false,
  lastCheck: null,
  nextCheck: null,
  targets: { claude: target('claude', status), codex: target('codex', 'current') },
});
const TSC =
  'src/a.ts(3,5): error TS2322: Type string is not assignable.\nsrc/b.ts(1,1): error TS2304: Cannot find name x.\n';
const VITEST =
  ' FAIL  tests/unit/a.test.ts > group > breaks on empty input\n ✓ tests/unit/b.test.ts (3 tests)\n Test Files  1 failed | 1 passed (2)\n';

let base: string;
let clock: Date;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-maintenance-'));
  clock = new Date('2026-11-09T19:00:00Z');
  fs.mkdirSync(path.join(base, 'home', '.claude'), { recursive: true });
  fs.writeFileSync(path.join(base, 'home', '.claude', 'CLAUDE.md'), 'Answer in Chinese.');
  fs.writeFileSync(
    path.join(base, 'Explanation.md'),
    '# Explanation\n## 永久规则\n- Keep memory in sync.\n## 改动记录\n## 001. Secret change log entry\n'
  );
  const day = path.join(base, 'desktop', 'logs', '2026', '11', '09');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(
    path.join(day, '2026-11-09.log'),
    '[2026-11-09 10:00:00.001] [error] Backend crashed 12\n[2026-11-09 10:01:00.001] [error] Backend crashed 13\n[2026-11-09 10:02:00.001] [info] fine\n'
  );
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

function deps(overrides: Partial<MaintenanceDeps> = {}): MaintenanceDeps & { prompts: string[]; grow: () => void } {
  const prompts: string[] = [];
  // Becomes true when WorkbarnCore "learns" new models during the week (it updates them as CLIs start sessions).
  let refreshed = false;
  return {
    prompts,
    grow: () => {
      refreshed = true;
    },
    root: base,
    directory: path.join(base, 'improvement'),
    source: () => base,
    desktopData: path.join(base, 'desktop'),
    notes: path.join(base, 'notes.md'),
    cli: { read: () => cliState(), check: vi.fn(async () => cliState('failed')) },
    backend: vi.fn(async (_method: string, relative: string) => {
      if (relative === '/api/skills')
        return [{ name: 'officecli', source: 'builtin', description: 'Office', location: 'x' }];
      return [
        { name: 'Claude Code', available_models: [{ id: 'opus' }, ...(refreshed ? [{ id: 'opus-6' }] : [])] },
        ...(refreshed ? [{ name: 'Gemini CLI', available_models: JSON.stringify([{ id: 'gemini-4' }]) }] : []),
      ];
    }),
    run: vi.fn(async (command: string, args: string[]) => {
      if (args.includes('tsc')) return TSC;
      if (args.includes('test')) return VITEST;
      return command === 'git' ? 'abc 2026-11-08 fix inbox\n' : '';
    }),
    review: vi.fn(async (prompt: string) => {
      prompts.push(prompt);
      return prompt.includes('standing rules')
        ? {
            findings: [
              {
                kind: 'rules',
                severity: 'medium',
                title: 'AGENTS.md lacks memory rule',
                detail: 'Add it',
                files: ['~/.codex/AGENTS.md'],
              },
            ],
          }
        : { findings: [{ kind: 'bug', severity: 'high', title: 'Backend crash loop', detail: 'Seen 2x', files: [] }] };
    }),
    settings: () => SETTINGS,
    now: () => clock,
    home: path.join(base, 'home'),
    bun: 'bun',
    ...overrides,
  };
}

async function runOnce(input: MaintenanceDeps): Promise<MaintenanceReport> {
  const service = new MaintenanceService(input);
  service.start('manual');
  await service.idle();
  return service.status().last!;
}

describe('weekly maintenance run', () => {
  it('reports the models that appeared since the last run, including a new agent', async () => {
    const input = deps();
    // The first run has nothing to compare with: it only records the lists.
    expect((await runOnce(input)).modelsAdded).toEqual([]);
    input.grow();
    const report = await runOnce(input);
    expect(report.modelsAdded.map((row) => `${row.agent}:${row.id}`)).toEqual([
      'Claude Code:opus-6',
      'Gemini CLI:gemini-4',
    ]);
    // Nothing is reported twice, and WorkbarnCore has no refresh route to call.
    expect((await runOnce(input)).modelsAdded).toEqual([]);
    expect(input.backend).not.toHaveBeenCalledWith('POST', expect.anything());
  });

  it('turns typecheck and test failures into bug findings with their files', async () => {
    const report = await runOnce(deps());
    const titles = report.findings.filter((row) => row.kind === 'bug').map((row) => row.title);
    expect(titles).toEqual(['TypeScript: 2 errors', 'Tests: 1 failing file(s)', 'Backend crash loop']);
  });

  it('records a failed CLI check as a model finding and finishes every step', async () => {
    const report = await runOnce(deps());
    expect(report.findings.some((row) => row.kind === 'models' && row.detail === 'npm unreachable')).toBe(true);
    expect(report.steps.map((step) => step.status)).toEqual(['done', 'done', 'done']);
  });

  it('reads rules and skills from the folders the agents really use', async () => {
    const own = path.join(base, 'cli-home');
    fs.mkdirSync(path.join(own, 'claude', 'skills', 'deep-search'), { recursive: true });
    fs.writeFileSync(path.join(own, 'claude', 'skills', 'deep-search', 'SKILL.md'), 'x');
    fs.writeFileSync(path.join(own, 'claude', 'CLAUDE.md'), 'Rules in use now.');
    const prompts: string[] = [];
    const service = new MaintenanceService(
      deps({
        cliHome: (engine) => path.join(own, engine),
        review: async (prompt) => {
          prompts.push(prompt);
          return { findings: [] };
        },
      })
    );
    service.start('manual');
    await service.idle();
    const rules = prompts.find((prompt) => prompt.includes('standing rules'))!;
    expect(rules).toContain('Rules in use now.');
    expect(rules).toContain('deep-search');
    expect(rules).not.toContain('Answer in Chinese.');
  });

  it('gives the rules review only the permanent rules of Explanation.md', async () => {
    const input = deps();
    await runOnce(input);
    expect(input.prompts[0]).toContain('Keep memory in sync.');
    expect(input.prompts[0]).not.toContain('Secret change log entry');
  });

  it('stores the report as <date>.json under the maintenance folder', async () => {
    const report = await runOnce(deps());
    expect(fs.existsSync(path.join(base, 'improvement', 'maintenance', report.id + '.json'))).toBe(true);
    expect(report.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('keeps going when one review fails and marks only that step failed', async () => {
    const report = await runOnce(deps({ review: vi.fn(async () => Promise.reject(new Error('CLI not logged in'))) }));
    expect(report.steps.map((step) => step.status)).toEqual(['done', 'failed', 'failed']);
    expect(report.steps[1].error).toContain('CLI not logged in');
  });

  it('marks a run left "running" by a closed app as interrupted', async () => {
    const input = deps();
    const report = await runOnce(input);
    const file = path.join(base, 'improvement', 'maintenance', report.id + '.json');
    fs.writeFileSync(file, JSON.stringify({ ...report, status: 'running' }));
    expect(new MaintenanceService(input).status().last?.status).toBe('interrupted');
  });
});

describe('weekly maintenance schedule', () => {
  it('only schedules the next slot on first use instead of running at once', () => {
    const input = deps();
    const service = new MaintenanceService(input);
    clock = new Date(clock.getTime() + 10 * 60_000);
    service.tick();
    expect(service.status()).toMatchObject({ running: false, nextRun: '2026-11-16T18:00:00.000Z' });
  });

  it('runs when the slot has passed and the app has settled', async () => {
    const input = deps();
    const service = new MaintenanceService(input);
    clock = new Date(clock.getTime() + 10 * 60_000);
    service.tick();
    clock = new Date('2026-11-16T18:05:00Z');
    service.tick();
    expect(service.status().running).toBe(true);
    await service.idle();
  });

  it('does nothing while weekly checks are disabled', () => {
    const service = new MaintenanceService(deps({ settings: () => ({ ...SETTINGS, enabled: false }) }));
    clock = new Date(clock.getTime() + 10 * 60_000);
    service.tick();
    expect(service.status().nextRun).toBeNull();
  });
});

describe('re-checking findings', () => {
  /** A finished run with one rules finding and one TypeScript finding. */
  async function finished(input: ReturnType<typeof deps>): Promise<MaintenanceService> {
    const service = new MaintenanceService(input);
    service.start('manual');
    await service.idle();
    return service;
  }
  const verdicts = (resolved: boolean) => (prompt: string) =>
    prompt.includes('Re-check findings')
      ? {
          verdicts: [...prompt.matchAll(/"id":"([^"]+)"/g)].map((match) => ({
            id: match[1],
            resolved,
            reason: resolved ? 'fixed now' : 'still there',
          })),
        }
      : null;

  it('re-checks a finding when its fix conversation is done, and drops it once fixed', async () => {
    const input = deps();
    const service = await finished(input);
    const rules = service.status().last!.findings.find((row) => row.kind === 'rules')!;
    service.link(rules.id, 'conv-1');
    expect(service.status().last!.findings.find((row) => row.id === rules.id)?.fix?.conversationId).toBe('conv-1');
    const review = input.review as ReturnType<typeof vi.fn>;
    review.mockImplementation(async (prompt: string) => verdicts(true)(prompt));
    // Not done yet: nothing happens.
    fs.mkdirSync(path.join(base, 'data', 'platform'), { recursive: true });
    const ledger = path.join(base, 'data', 'platform', 'tasks.json');
    fs.writeFileSync(ledger, JSON.stringify({ 'conv-1': { state: 'running', updatedAt: clock.getTime() + 1000 } }));
    service.followFixes();
    await service.idle();
    expect(service.status().last!.findings.some((row) => row.id === rules.id)).toBe(true);
    // Done after the link: re-checked and moved to the resolved list; other findings stay.
    fs.writeFileSync(ledger, JSON.stringify({ 'conv-1': { state: 'done', updatedAt: clock.getTime() + 2000 } }));
    service.followFixes();
    await service.idle();
    const last = service.status().last!;
    expect(last.findings.some((row) => row.id === rules.id)).toBe(false);
    expect(last.resolved).toMatchObject([{ id: rules.id, via: 'fix', reason: 'fixed now' }]);
    expect(last.findings.length).toBeGreaterThan(0);
  });

  it('keeps a finding that is not fixed yet, with the reason, and does not re-check it again', async () => {
    const input = deps();
    const service = await finished(input);
    const rules = service.status().last!.findings.find((row) => row.kind === 'rules')!;
    service.link(rules.id, 'conv-1');
    fs.mkdirSync(path.join(base, 'data', 'platform'), { recursive: true });
    fs.writeFileSync(
      path.join(base, 'data', 'platform', 'tasks.json'),
      JSON.stringify({ 'conv-1': { state: 'done', updatedAt: clock.getTime() + 2000 } })
    );
    const review = input.review as ReturnType<typeof vi.fn>;
    review.mockImplementation(async (prompt: string) => verdicts(false)(prompt));
    // The re-check happens after the task finished.
    clock = new Date(clock.getTime() + 10_000);
    service.followFixes();
    await service.idle();
    const still = service.status().last!.findings.find((row) => row.id === rules.id)!;
    expect(still.check?.reason).toBe('still there');
    const calls = review.mock.calls.length;
    service.followFixes();
    await service.idle();
    expect(review.mock.calls.length).toBe(calls);
  });

  it('refresh re-checks every open finding: TypeScript by running tsc again, the rest by review', async () => {
    const input = deps();
    const service = await finished(input);
    (input.run as ReturnType<typeof vi.fn>).mockImplementation(async (_command: string, args: string[]) =>
      args.includes('tsc') ? '' : ''
    );
    (input.review as ReturnType<typeof vi.fn>).mockImplementation(async (prompt: string) => verdicts(true)(prompt));
    service.recheck('refresh');
    await service.idle();
    const last = service.status().last!;
    // tsc is clean now and the review says the rest is fixed; the failing test file was not re-run clean.
    expect(last.resolved?.map((row) => row.title)).toEqual(
      expect.arrayContaining(['TypeScript: 2 errors', 'AGENTS.md lacks memory rule', 'Backend crash loop'])
    );
    expect(last.resolved?.every((row) => row.via === 'refresh')).toBe(true);
    expect(last.findings.map((row) => row.title)).toContain('Tests: 1 failing file(s)');
  });
  it('gives the review of a log-based bug the errors logged since the version now running started', async () => {
    const input = deps();
    const service = await finished(input);
    // A new version started after the report; one error was logged after that, the old crashes before it.
    const started = new Date(clock.getTime() + 60 * 60_000);
    fs.writeFileSync(path.join(base, 'current-release.json'), JSON.stringify({ activatedAt: started.toISOString() }));
    const local = new Date(started.getTime() + 5 * 60_000);
    const pad = (value: number): string => String(value).padStart(2, '0');
    const stamp = `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())} ${pad(local.getHours())}:${pad(local.getMinutes())}:00.000`;
    const day = path.join(
      base,
      'desktop',
      'logs',
      String(local.getFullYear()),
      pad(local.getMonth() + 1),
      pad(local.getDate())
    );
    fs.mkdirSync(day, { recursive: true });
    fs.appendFileSync(path.join(day, 'today.log'), `[${stamp}] [error] Mail sync timed out\n`);
    (input.review as ReturnType<typeof vi.fn>).mockImplementation(async (prompt: string) => {
      input.prompts.push(prompt);
      return verdicts(true)(prompt);
    });
    service.recheck('refresh');
    await service.idle();
    const prompt = input.prompts.at(-1)!;
    expect(prompt).toContain(`started ${started.toISOString()}`);
    expect(prompt).toMatch(/<logs-since-current-version>\n1x .*Mail sync timed out/);
    expect(prompt.split('<logs-since-current-version>')[1]).not.toContain('Backend crashed');
  });
});

describe('maintenance parsers', () => {
  it('reads tsc errors and their files', () => {
    expect(parseTscErrors(TSC)).toMatchObject({ count: 2, files: ['src/a.ts', 'src/b.ts'] });
  });
  it('reads failing vitest files and the summary', () => {
    expect(parseVitestFailures(VITEST)).toMatchObject({
      files: ['tests/unit/a.test.ts'],
      summary: '1 failed | 1 passed (2)',
    });
  });
  it('reads failing files when vitest prints the project name first', () => {
    const output =
      ' FAIL   node  tests/unit/m.test.ts > run > reports models\n Test Files  1 failed | 607 passed | 1 skipped (609)\n';
    expect(parseVitestFailures(output)).toEqual({
      files: ['tests/unit/m.test.ts'],
      tests: ['tests/unit/m.test.ts > run > reports models'],
      summary: '1 failed | 607 passed | 1 skipped (609)',
    });
  });
  it('treats a folder that holds skills as a folder, not as a broken skill', () => {
    const skills = path.join(base, 'skills');
    fs.mkdirSync(path.join(skills, 'synced', 'bucket', 'docs'), { recursive: true });
    fs.writeFileSync(path.join(skills, 'synced', 'bucket', 'docs', 'SKILL.md'), '# docs');
    fs.mkdirSync(path.join(skills, 'own'), { recursive: true });
    fs.writeFileSync(path.join(skills, 'own', 'SKILL.md'), '# own');
    fs.mkdirSync(path.join(skills, 'broken'), { recursive: true });
    expect(skillFolders(skills).toSorted()).toEqual([
      'broken (SKILL.md missing)',
      'own',
      'synced (folder of 1 skills)',
    ]);
  });
  it('drops malformed or unexpected findings from model output', () => {
    const rows = sanitizeFindings({ findings: [{ kind: 'bug', title: 'x' }, { kind: 'rules', title: '' }, 'junk'] }, [
      'bug',
    ]);
    expect(rows.map((row) => row.title)).toEqual(['x']);
  });
  it('returns no findings for output without a list', () => {
    expect(sanitizeFindings(null, ['bug'])).toEqual([]);
  });
  it('reads model ids from strings and objects', () => {
    expect(parseAgentModels([{ name: 'A', available_models: ['m1', { model_id: 'm2' }] }, { name: 'B' }])).toEqual({
      A: ['m1', 'm2'],
    });
  });
  it('reports nothing when the lists did not change', () => {
    expect(diffModels({ A: ['m1'] }, { A: ['m1'] })).toEqual([]);
  });
  it('groups repeated log errors with a count', () => {
    expect(collectLogErrors(path.join(base, 'desktop', 'logs'), clock)).toEqual([
      '2x 2026-11-09 [error] Backend crashed 12',
    ]);
  });
  it('keeps only log lines from a given time on', () => {
    // Log lines carry local time; 10:00:30 local falls between the two crashes.
    expect(
      collectLogErrors(path.join(base, 'desktop', 'logs'), clock, 7, 120, new Date('2026-11-09T10:00:30'))
    ).toEqual(['1x 2026-11-09 [error] Backend crashed 13']);
  });
  it('keeps a finding open when the re-check answer is missing or about another id', () => {
    expect(
      parseVerdicts(
        {
          verdicts: [
            { id: 'x', resolved: true, reason: '' },
            { id: 'a', resolved: 'yes' },
          ],
        },
        ['a']
      )
    ).toEqual([{ id: 'a', resolved: false, reason: 'The re-check gave no answer.' }]);
  });
  it('closes a CLI finding once that CLI is current', () => {
    const finding = {
      id: 'm',
      kind: 'models' as const,
      severity: 'low' as const,
      title: 'claude CLI update available',
      detail: '',
    };
    expect(cliVerdict(finding, cliState()).resolved).toBe(true);
    expect(cliVerdict(finding, cliState('failed')).resolved).toBe(false);
  });
  it('returns an empty rules section when Explanation.md has none', () => {
    expect(permanentRules('# Explanation\n## 改动记录\n')).toBe('');
  });
});

describe('weekly maintenance with the model-allocation audit', () => {
  it('runs the routing step before the bug scan and keeps its findings', async () => {
    const weekly = vi.fn(async () => ({
      findings: [
        {
          id: 'routing-1',
          kind: 'routing' as const,
          severity: 'high' as const,
          title: '打招呼不要用 Opus',
          detail: '…',
        },
      ],
      notes: ['daily reports: 7'],
    }));
    const report = await runOnce(deps({ routing: { weekly } }));
    expect(report.steps.map((step) => step.id)).toEqual(['models', 'rules', 'routing', 'bugs']);
    expect(report.steps.find((step) => step.id === 'routing')).toMatchObject({
      status: 'done',
      notes: ['daily reports: 7'],
    });
    expect(report.findings.some((row) => row.kind === 'routing')).toBe(true);
    expect(weekly).toHaveBeenCalledTimes(1);
  });
});

describe('weekly maintenance with the project clean-up', () => {
  it('runs it before the bug scan and shows its notes and error', async () => {
    const weekly = vi.fn(async (_folder: string) => ({ notes: ['removed: 2'], error: 'one batch failed' }));
    const report = await runOnce(deps({ cleanup: { weekly } }));
    expect(report.steps.map((step) => step.id)).toEqual(['models', 'rules', 'cleanup', 'bugs']);
    expect(report.steps[2]).toMatchObject({ status: 'failed', notes: ['removed: 2'], error: 'one batch failed' });
    expect(weekly).toHaveBeenCalledWith(path.join(base, 'improvement', 'maintenance', report.id));
  });
});

describe('files a re-check reads', () => {
  let work: string;
  beforeEach(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-finding-files-'));
  });
  afterEach(() => fs.rmSync(work, { recursive: true, force: true }));
  const finding = (files: string[]) =>
    ({ id: 'routing-1', kind: 'routing', severity: 'low', title: 'Weekly summary', detail: '', files }) as never;

  it('finds a data/ path in the platform root when the source workspace has no such file (2026-12-06)', () => {
    const source = path.join(work, 'source');
    const root = path.join(work, 'root');
    fs.mkdirSync(path.join(source, 'packages'), { recursive: true });
    fs.mkdirSync(path.join(root, 'data', 'audit'), { recursive: true });
    fs.writeFileSync(path.join(source, 'packages', 'brain.ts'), 'source file');
    fs.writeFileSync(path.join(root, 'data', 'audit', 'daily.md'), 'daily report');
    const files = findingFiles([finding(['packages/brain.ts', 'data/audit/daily.md'])], work, source, [], root);
    expect(files).toEqual([
      { path: 'packages/brain.ts', content: 'source file' },
      { path: 'data/audit/daily.md', content: 'daily report' },
    ]);
    expect(findingFiles([finding(['data/audit/daily.md'])], work, source, [])).toEqual([
      { path: 'data/audit/daily.md', content: '(missing)' },
    ]);
  });
});
