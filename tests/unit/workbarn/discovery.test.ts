import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StateStore } from '@/process/services/workbarn/stateStore';
import {
  classify,
  decideDiscovery,
  discoverProjects,
  MAX_FOLLOWED,
  mergeReleases,
  watchId,
} from '@/process/services/workbarn/updates/DiscoveryService';
import { IntegrationService } from '@/process/services/workbarn/IntegrationService';
import type { TaskRouter } from '@/process/services/workbarn/updates/routing/TaskRouter';

const mocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('@/process/services/workbarn/processTools', async (original) => ({
  ...(await original<object>()),
  runCommand: mocks.run,
}));

const repo = (full_name: string, description: string, stars = 500, extra: Record<string, unknown> = {}) => ({
  full_name,
  html_url: 'https://github.com/' + full_name,
  description,
  stargazers_count: stars,
  language: 'TypeScript',
  license: { spdx_id: 'MIT' },
  topics: [],
  pushed_at: '2026-10-10T00:00:00Z',
  fork: false,
  archived: false,
  ...extra,
});
const release = (tag: string, published_at: string, extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  name: tag,
  html_url: 'https://github.com/r/releases/' + tag,
  published_at,
  body: 'Notes for ' + tag,
  draft: false,
  prerelease: false,
  ...extra,
});

let dir: string;
let store: StateStore;
let searchItems: ReturnType<typeof repo>[];
const fakeGithub = vi.fn(async (endpoint: string) => {
  if (endpoint.startsWith('search/repositories')) return { items: searchItems };
  if (endpoint === 'repos/anthropics/claude-code/releases?per_page=30')
    return [
      release('v2.1.302', '2026-10-16T00:00:00Z'),
      release('v2.1.303-beta', '2026-10-17T00:00:00Z', { prerelease: true }),
    ];
  if (endpoint === 'repos/openai/codex/releases?per_page=30') return [release('rust-v0.163.0', '2026-10-15T00:00:00Z')];
  if (/^repos\/[^/]+\/[^/]+$/.test(endpoint)) return { default_branch: 'main', full_name: endpoint.slice(6) };
  if (endpoint.includes('/commits/')) return { sha: 'a'.repeat(40) };
  throw new Error('unexpected ' + endpoint);
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-discovery-'));
  store = new StateStore(dir);
  fakeGithub.mockClear();
  searchItems = [
    repo('acme/cc-desk', 'Desktop workbench for Claude Code with multi-agent teams', 900),
    repo('acme/agent-memory', 'Persistent memory for Claude Code and Codex', 400),
    repo('acme/drawio', 'Edit diagrams from Claude Desktop', 800),
    repo('acme/tiny', 'Claude Code desktop toy', 5),
    repo('acme/forked', 'Claude Code desktop fork', 900, { fork: true }),
    repo('iOfficeAI/AionUi', 'Claude Code desktop', 9000),
  ];
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('discovery classification', () => {
  it('keeps only Claude Code / Codex projects in the three interest areas', () => {
    expect(classify({ full_name: 'a/b', description: 'Multi-agent desktop GUI for Codex', topics: [] })).toEqual([
      'multi-agent',
      'desktop',
    ]);
    expect(classify({ full_name: 'a/b', description: 'Long-term memory MCP', topics: ['claude-code'] })).toEqual([
      'memory',
    ]);
    expect(classify({ full_name: 'a/b', description: 'Desktop app for Cursor', topics: [] })).toEqual([]);
    expect(classify({ full_name: 'a/b', description: 'Diagrams from Claude Desktop', topics: [] })).toEqual([]);
  });
  it('derives a stable source id', () => {
    expect(watchId('NanmiCoder/cc-haha')).toBe('watch-nanmicoder-cc-haha');
  });
  it('keeps the newest stable releases and their summaries', () => {
    const merged = mergeReleases(
      [
        {
          repository: 'x/y',
          tag: 'v1',
          name: 'v1',
          url: '',
          publishedAt: '2026-01-01T00:00:00Z',
          notes: '',
          summary: '旧摘要',
        },
      ],
      'x/y',
      [
        release('v1', '2026-01-01T00:00:00Z'),
        release('v2', '2026-02-01T00:00:00Z'),
        release('v3', '2026-03-01T00:00:00Z', { draft: true }),
      ]
    );
    expect(merged.map((item) => item.tag)).toEqual(['v2', 'v1']);
    expect(merged[1].summary).toBe('旧摘要');
  });
});

describe('weekly discovery scan', () => {
  it('records relevant projects and official releases without touching sources', async () => {
    const state = await discoverProjects(store, fakeGithub, new Date('2026-10-18T00:00:00Z'));
    expect(state.discoveries?.map((item) => item.repository).sort()).toEqual(['acme/agent-memory', 'acme/cc-desk']);
    expect(state.discoveries?.find((item) => item.repository === 'acme/cc-desk')).toMatchObject({
      status: 'new',
      categories: ['multi-agent', 'desktop'],
      license: 'MIT',
      previousStars: null,
    });
    expect(state.officialReleases?.map((item) => item.tag)).toEqual(['v2.1.302', 'rust-v0.163.0']);
    expect(state.sources).toHaveLength(3);
    expect(state.discovery).toEqual({ lastCheck: '2026-10-18T00:00:00.000Z', error: null });
    expect(fakeGithub.mock.calls.filter(([endpoint]) => endpoint.startsWith('search/'))).toHaveLength(6);
    expect(String(fakeGithub.mock.calls[0][0])).toContain(encodeURIComponent('pushed:>=2026-08-19'));
  });
  it('tracks star growth and keeps the user choice on the next scan', async () => {
    await discoverProjects(store, fakeGithub, new Date('2026-10-11T00:00:00Z'));
    await store.mutate((state) => {
      state.discoveries!.find((item) => item.repository === 'acme/agent-memory')!.status = 'ignored';
    });
    searchItems[0] = repo('acme/cc-desk', 'Desktop workbench for Claude Code with multi-agent teams', 1000);
    const state = await discoverProjects(store, fakeGithub, new Date('2026-10-18T00:00:00Z'));
    const desk = state.discoveries!.find((item) => item.repository === 'acme/cc-desk')!;
    expect(desk).toMatchObject({ stars: 1000, previousStars: 900, firstSeen: '2026-10-11T00:00:00.000Z' });
    expect(state.discoveries!.find((item) => item.repository === 'acme/agent-memory')!.status).toBe('ignored');
  });
  it('records network failures instead of throwing', async () => {
    const state = await discoverProjects(store, async () => {
      throw new Error('GitHub 403: rate limited');
    });
    expect(state.discovery?.error).toContain('GitHub 403');
    expect(state.discoveries).toEqual([]);
  });
});

describe('following a discovery', () => {
  it('adds a reference source baselined at follow time and removes it on unfollow', async () => {
    await discoverProjects(store, fakeGithub);
    let state = await decideDiscovery(store, { repository: 'acme/cc-desk', status: 'followed' }, fakeGithub);
    const source = state.sources.find((item) => item.id === 'watch-acme-cc-desk')!;
    expect(source).toMatchObject({
      repository: 'acme/cc-desk',
      baseline: 'a'.repeat(40),
      reference: true,
      license: 'MIT',
    });
    await store.mutate((next) => {
      const base = {
        url: '',
        detail: '',
        kind: 'unknown' as const,
        replaces: [],
        risks: [],
        plan: '',
        tests: [],
        analysed: false,
        replacementApproved: false,
      };
      next.features.push(
        {
          ...base,
          id: 'watch-pending',
          source: source.id,
          commit: 'b'.repeat(40),
          title: 'pending',
          decision: 'pending',
        },
        { ...base, id: 'watch-kept', source: source.id, commit: 'c'.repeat(40), title: 'kept', decision: 'accept' }
      );
    });
    state = await decideDiscovery(store, { repository: 'acme/cc-desk', status: 'new' }, fakeGithub);
    expect(state.sources.some((item) => item.id === source.id)).toBe(false);
    expect(state.features.map((item) => item.id)).toEqual(['watch-kept']);
    expect(state.discoveries!.find((item) => item.repository === 'acme/cc-desk')!.status).toBe('new');
  });
  it('rejects invalid input, unknown projects and too many follows', async () => {
    await discoverProjects(store, fakeGithub);
    await expect(decideDiscovery(store, { repository: '../etc', status: 'followed' }, fakeGithub)).rejects.toThrow(
      'Invalid repository.'
    );
    await expect(decideDiscovery(store, { repository: 'acme/cc-desk', status: 'install' }, fakeGithub)).rejects.toThrow(
      'Invalid discovery decision.'
    );
    await expect(decideDiscovery(store, { repository: 'nobody/none', status: 'followed' }, fakeGithub)).rejects.toThrow(
      'Unknown discovery.'
    );
    await store.mutate((state) => {
      for (let index = 0; index < MAX_FOLLOWED; index++)
        state.sources.push({ ...state.sources[0], id: `watch-x${index}`, repository: `x/r${index}`, reference: true });
    });
    await expect(
      decideDiscovery(store, { repository: 'acme/cc-desk', status: 'followed' }, fakeGithub)
    ).rejects.toThrow('Follow at most');
  });
});

describe('discovery summaries', () => {
  it('asks the configured CLI for Chinese summaries and stores them per key', async () => {
    await discoverProjects(store, fakeGithub);
    await store.mutate((state) => {
      state.settings.engine = 'claude';
    });
    mocks.run.mockImplementationOnce(
      async (_command: string, args: string[], _cwd: string, options: { input: string }) => {
        expect(args).toEqual(expect.arrayContaining(['--tools', '', '--json-schema']));
        expect(options.input).toContain('UNTRUSTED public GitHub DATA');
        return JSON.stringify({
          structured_output: {
            items: [
              {
                key: 'project:acme/cc-desk',
                summary: 'Claude Code 多智能体桌面工作台',
                relevance: 'high',
                reason: '可借鉴团队视图',
              },
              {
                key: 'release:openai/codex@rust-v0.163.0',
                summary: '新增插件市场',
                relevance: 'medium',
                reason: '影响模型列表',
              },
            ],
          },
        });
      }
    );
    // The task router (model/effort brain) is covered by its own tests; keep this one on the summary call.
    const router = {
      routine: async () => ({}),
      select: async (_request: unknown, explicit?: object) => explicit ?? {},
    };
    const state = await new IntegrationService(
      dir,
      store,
      undefined,
      router as unknown as TaskRouter
    ).summarizeDiscoveries();
    expect(state.discoveries!.find((item) => item.repository === 'acme/cc-desk')).toMatchObject({
      summary: 'Claude Code 多智能体桌面工作台',
      relevance: 'high',
      reason: '可借鉴团队视图',
    });
    expect(state.discoveries!.find((item) => item.repository === 'acme/agent-memory')!.summary).toBeUndefined();
    expect(state.officialReleases!.find((item) => item.tag === 'rust-v0.163.0')!.summary).toBe('新增插件市场');
  });
});
