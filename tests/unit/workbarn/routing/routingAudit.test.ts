import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chooserAt,
  collectDay,
  dayRange,
  pickTurns,
  type AuditTurn,
} from '@/process/services/workbarn/improvement/routingAudit/collect';
import { dailyMarkdown, parseVerdict } from '@/process/services/workbarn/improvement/routingAudit/prompts';
import {
  RoutingAuditService,
  addDays,
  type RoutingAuditDeps,
} from '@/process/services/workbarn/improvement/routingAudit/RoutingAuditService';

const DATE = '2026-12-05';
const CLAUDE_SESSION = '11111111-2222-3333-4444-555555555555';
const CODEX_SESSION = '01a24cf4-6b39-75d3-b320-ee30a2fff756';

let base: string;
let clock: Date;
const at = (hour: number, minute = 0): number => new Date(2026, 11, 5, hour, minute).getTime();
const iso = (ms: number): string => new Date(ms).toISOString();

function database(): string {
  const file = path.join(base, 'workbarn-backend.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE conversations (id TEXT, name TEXT, extra TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE messages (conversation_id TEXT, type TEXT, position TEXT, created_at INTEGER, content TEXT);
    CREATE TABLE acp_session (conversation_id TEXT, session_id TEXT);`);
  const conversation = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)');
  conversation.run('c1', 'Claude 对话', JSON.stringify({ backend: 'claude' }), at(1), at(12));
  conversation.run('c2', 'Codex 对话', JSON.stringify({ backend: 'codex' }), at(1), at(12));
  conversation.run(
    'old',
    '前一天',
    JSON.stringify({ backend: 'claude' }),
    at(1) - 3 * 86_400_000,
    at(1) - 2 * 86_400_000
  );
  const message = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)');
  const text = (value: string): string => JSON.stringify({ content: value });
  message.run('c1', 'text', 'right', at(9), text('你好'));
  message.run('c1', 'text', 'left', at(9, 1), text('你好！<!--task:done-->'));
  message.run('c1', 'text', 'right', at(10), text('把登录页改好'));
  message.run('c1', 'tool_call', 'left', at(10, 5), text(''));
  message.run('c1', 'text', 'left', at(10, 20), text('改好了。'));
  message.run(
    'c1',
    'text',
    'right',
    at(11),
    text('不对，还是不行 Group chat is on. Work as teammates, fix what is wrong.')
  );
  message.run('c2', 'text', 'right', at(14), text('画一张图'));
  message.run('c2', 'text', 'left', at(14, 2), text('画好了'));
  message.run(
    'c2',
    'text',
    'right',
    at(14, 30),
    text('[Workbarn 任务跟进 1/10] 上一轮结束了，任务还没有标明完成。没做完就接着做。')
  );
  db.prepare('INSERT INTO acp_session VALUES (?, ?)').run('c1', CLAUDE_SESSION);
  db.prepare('INSERT INTO acp_session VALUES (?, ?)').run('c2', CODEX_SESSION);
  db.close();
  return file;
}

function sessions(): string[] {
  const claude = path.join(base, 'claude', 'projects', 'D--x');
  fs.mkdirSync(claude, { recursive: true });
  const assistant = (time: number, requestId: string, usage: Record<string, number>, model = 'claude-opus-5-5') =>
    JSON.stringify({ type: 'assistant', timestamp: iso(time), requestId, effort: 'high', message: { model, usage } });
  fs.writeFileSync(
    path.join(claude, `${CLAUDE_SESSION}.jsonl`),
    [
      assistant(at(9, 0) + 5000, 'r1', {
        input_tokens: 10,
        cache_creation_input_tokens: 5000,
        cache_read_input_tokens: 100,
        output_tokens: 50,
      }),
      // A second content block of the same request repeats its usage: counted once.
      assistant(at(9, 0) + 6000, 'r1', {
        input_tokens: 10,
        cache_creation_input_tokens: 5000,
        cache_read_input_tokens: 100,
        output_tokens: 50,
      }),
      assistant(at(10, 1), 'r2', {
        input_tokens: 20,
        cache_creation_input_tokens: 1000,
        cache_read_input_tokens: 9000,
        output_tokens: 800,
      }),
      assistant(at(10, 10), 'r3', {
        input_tokens: 5,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 9000,
        output_tokens: 200,
      }),
      'not json',
    ].join('\n')
  );
  const codex = path.join(base, 'codex', 'sessions', '2026', '12', '05');
  fs.mkdirSync(codex, { recursive: true });
  fs.writeFileSync(
    path.join(codex, `rollout-2026-12-05T14-00-00-${CODEX_SESSION}.jsonl`),
    [
      JSON.stringify({
        timestamp: iso(at(14, 0) + 1000),
        type: 'turn_context',
        payload: { model: 'gpt-6.1-sol', effort: 'xhigh' },
      }),
      JSON.stringify({
        timestamp: iso(at(14, 1)),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 300 } },
        },
      }),
    ].join('\n')
  );
  return [path.join(base, 'claude', 'projects'), path.join(base, 'codex', 'sessions')];
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-routing-audit-'));
  clock = new Date(2026, 11, 6, 5, 0);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('collecting a day of conversations', () => {
  it('pairs each user message with its reply, next message, models, efforts and tokens', async () => {
    const day = await collectDay({ date: DATE, database: database(), sessionRoots: sessions() });
    expect(day.turns.map((turn) => `${turn.conversation}:${turn.user}`)).toEqual([
      'c1:你好',
      'c1:把登录页改好',
      'c1:不对，还是不行',
      'c2:画一张图',
      'c2:[Workbarn 任务跟进 1/10] 上一轮结束了，任务还没有标明完成。没做完就接着做。',
    ]);
    const [hello, login, , draw] = day.turns;
    expect(hello).toMatchObject({ reply: '你好！', models: ['claude-opus-5-5'], efforts: ['high'], complaint: false });
    expect(hello.tokens).toEqual({ fresh: 5010, cacheRead: 100, output: 50, calls: 1 });
    expect(login).toMatchObject({ next: '不对，还是不行', complaint: true, tools: 1, seconds: 1200 });
    expect(login.tokens).toEqual({ fresh: 1025, cacheRead: 18000, output: 1000, calls: 2 });
    expect(draw).toMatchObject({ agent: 'codex', models: ['gpt-6.1-sol'], efforts: ['xhigh'], unfinished: true });
    // Workbarn's own "continue" is not a complaint, and the follow-up turn is marked as such.
    expect(draw.complaint).toBe(false);
    // Text Workbarn appends to the user's message is cut off.
    expect(day.turns[2].user).toBe('不对，还是不行');
    expect(day.turns.at(-1)).toMatchObject({ origin: 'followUp' });
    expect(draw.tokens).toEqual({ fresh: 3000, cacheRead: 1000, output: 300, calls: 1 });
    expect(day.stats).toMatchObject({ conversations: 2, turns: 5, complaints: 1, unfinished: 1 });
    expect(day.stats.groups[0].key).toBe('claude · claude-opus-5-5 · high');
  });

  it('tells turns the Auto agent set apart from the conversation’s own setting', async () => {
    const turns = path.join(base, 'turns');
    fs.mkdirSync(turns);
    fs.writeFileSync(
      path.join(turns, 'c1.json'),
      JSON.stringify([
        { at: at(9) + 2000, backend: 'claude', model: 'opus', effort: 'high', source: 'agent' },
        {
          at: at(10) + 1000,
          backend: 'claude',
          model: 'sonnet',
          effort: 'low',
          source: 'agent',
          auto: { backend: 'claude', reason: 'Progress question' },
        },
      ])
    );
    const day = await collectDay({ date: DATE, database: database(), sessionRoots: [], turnsDirectory: turns });
    expect(day.turns.map((turn) => turn.chosenBy)).toEqual(['conversation', 'auto', 'unknown', 'unknown', 'unknown']);
    expect(chooserAt([{ at: 0, auto: true }], 121_000)).toBe('unknown');
    expect(
      chooserAt(
        [
          { at: 0, auto: false },
          { at: 100_000, auto: true },
        ],
        90_000
      )
    ).toBe('auto');
  });

  it('returns an empty day when the database is missing', async () => {
    const day = await collectDay({ date: DATE, database: path.join(base, 'none.db'), sessionRoots: [] });
    expect(day.turns).toEqual([]);
    expect(dayRange(DATE).to - dayRange(DATE).from).toBe(86_400_000);
  });

  it('keeps every complaint and the most expensive turns when picking turns to review', () => {
    const turn = (index: number, fresh: number, complaint = false): AuditTurn => ({
      conversation: 'c' + index,
      title: '',
      agent: 'claude',
      at: iso(at(1) + index * 60_000),
      user: 'x',
      reply: 'y',
      models: [],
      efforts: [],
      tokens: { fresh, cacheRead: 0, output: 0, calls: 1 },
      tools: 0,
      origin: 'user',
      complaint,
      unfinished: false,
    });
    const turns = Array.from({ length: 100 }, (_, index) => turn(index, index, index === 3));
    const picked = pickTurns(turns, 20, () => 0);
    expect(picked).toHaveLength(20);
    expect(picked.some((row) => row.conversation === 'c3')).toBe(true);
    expect(picked.some((row) => row.conversation === 'c99')).toBe(true);
    expect(picked.map((row) => row.at)).toEqual(picked.map((row) => row.at).toSorted());
  });
});

describe('daily verdicts', () => {
  it('drops malformed rows and bounds the fields', () => {
    const verdict = parseVerdict({
      summary: '今天还行',
      issues: [
        {
          conversation: 'c1',
          at: 'x',
          type: 'model_too_strong',
          severity: 'low',
          evidence: '打招呼用了 Opus high',
          wastedTokens: 4000,
          suggestion: '用 haiku',
        },
        { conversation: 'c1', type: 'weird', evidence: '' },
        'junk',
      ],
      lessons: ['少用 Opus', 3],
      rules: [{ title: '打招呼走小模型', change: '…', reason: '…' }, { title: '' }],
    });
    expect(verdict.issues).toHaveLength(1);
    expect(verdict.lessons).toEqual(['少用 Opus']);
    expect(verdict.rules).toHaveLength(1);
    const markdown = dailyMarkdown({
      ...verdict,
      date: DATE,
      createdAt: '',
      reviewer: 'codex',
      reviewed: 1,
      stats: {
        conversations: 1,
        turns: 1,
        turnsWithTokens: 1,
        complaints: 0,
        unfinished: 0,
        fresh: 1,
        cacheRead: 0,
        output: 0,
        groups: [],
      },
    });
    expect(markdown).toContain('【模型用大了·轻微】打招呼用了 Opus high（约浪费 4,000 token）');
  });
});

function auditDeps(overrides: Partial<RoutingAuditDeps> = {}): RoutingAuditDeps & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    dataRoot: base,
    directory: path.join(base, 'improvement'),
    database: database(),
    sessionRoots: () => sessions(),
    rules: () => ({ rules: 'RULES', catalogs: 'codex: gpt-6.1-sol' }),
    review: vi.fn(async (_reviewer, prompt: string) => {
      prompts.push(prompt);
      if (prompt.includes('weekly maintenance findings'))
        return {
          findings: [
            { kind: 'routing', severity: 'low', title: '本周模型分配小结', detail: '本周浪费不多', files: [] },
            { kind: 'routing', severity: 'high', title: '打招呼不要用 Opus', detail: '12-05 有 3 次', files: [] },
          ],
        };
      return {
        summary: '今天有一次打招呼用了 Opus。',
        issues: [
          {
            conversation: 'c1',
            at: 'x',
            type: 'model_too_strong',
            severity: 'low',
            evidence: '打招呼用 Opus',
            wastedTokens: 5000,
            suggestion: '用 haiku',
          },
        ],
        lessons: ['短消息用小模型'],
        rules: [],
      };
    }),
    now: () => clock,
    random: () => 0,
    ...overrides,
  };
}

describe('daily audit service', () => {
  it('audits the previous day after 04:00, once, and writes both report files', async () => {
    const input = auditDeps();
    const service = new RoutingAuditService(input);
    expect(service.state()).toMatchObject({ startedAt: DATE, endsAt: addDays(DATE, 182) });
    clock = new Date(2026, 11, 6, 3, 0);
    expect(service.due()).toBeNull();
    clock = new Date(2026, 11, 6, 5, 0);
    expect(service.due()).toBe(DATE);
    const report = await service.runDay(DATE);
    expect(report.issues).toHaveLength(1);
    expect(report.samples?.length).toBe(5);
    expect(input.prompts[0]).toContain('把登录页改好');
    expect(input.prompts[0]).toContain('RULES');
    expect(fs.readFileSync(path.join(service.folder, 'daily', `${DATE}.md`), 'utf8')).toContain(
      '今天有一次打招呼用了 Opus。'
    );
    expect(service.due()).toBeNull();
    // The reviewer's scratch files are removed.
    expect(fs.readdirSync(path.join(service.folder, 'scratch'))).toEqual([]);
  });

  it('skips the reviewer on a day without conversations', async () => {
    const input = auditDeps();
    const report = await new RoutingAuditService(input).runDay('2026-12-01');
    expect(report.summary).toBe('这天没有对话。');
    expect(input.review).not.toHaveBeenCalled();
  });

  it('rolls the week up into routing findings and re-tests a random earlier day once a month', async () => {
    const replay = vi.fn(async () => ({ brand: 'claude', model: 'haiku', effort: 'low', reason: '打招呼' }));
    const input = auditDeps({ replay });
    const service = new RoutingAuditService(input);
    // A report from 20 days ago (for the re-test) and one from yesterday (for the week).
    await service.runDay(DATE);
    const old = '2026-11-16';
    fs.copyFileSync(
      path.join(service.folder, 'daily', `${DATE}.json`),
      path.join(service.folder, 'daily', `${old}.json`)
    );
    const scratch = path.join(base, 'scratch');
    fs.mkdirSync(scratch);
    const result = await service.weekly(scratch);
    expect(result.findings.map((row) => row.title)).toEqual(['本周模型分配小结', '打招呼不要用 Opus']);
    expect(result.findings.every((row) => row.kind === 'routing')).toBe(true);
    expect(replay).toHaveBeenCalledWith('你好', 'claude');
    expect(input.prompts.at(-1)).toContain('Monthly re-test');
    expect(fs.readFileSync(path.join(service.folder, 'weekly', '2026-12-06.md'), 'utf8')).toContain('本周浪费不多');
    // The next week does not re-test again.
    replay.mockClear();
    clock = new Date(2026, 11, 13, 5, 0);
    await service.runDay('2026-12-12');
    await service.weekly(scratch);
    expect(replay).not.toHaveBeenCalled();
  });

  it('asks at three months whether to continue and stops after the end date', async () => {
    const input = auditDeps();
    const service = new RoutingAuditService(input);
    service.state();
    clock = new Date(2027, 2, 7, 5, 0);
    const checkpoint = await service.weekly(base);
    expect(checkpoint.findings.map((row) => row.title)).toContain('模型分配检验已满三个月：要不要继续到半年');
    clock = new Date(2027, 5, 20, 5, 0);
    expect(service.due()).toBeNull();
    const ended = await service.weekly(base);
    expect(ended.findings.map((row) => row.title)).toEqual(['模型分配检验已结束']);
    expect((await service.weekly(base)).findings).toEqual([]);
  });
});
