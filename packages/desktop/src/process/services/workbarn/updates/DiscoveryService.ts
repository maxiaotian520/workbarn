import type {
  Discovery,
  DiscoveryCategory,
  OfficialRelease,
  PlatformState,
  UpstreamState,
} from '@/common/platformTypes';
import type { StateStore } from '../stateStore';
import { github } from './UpstreamService';

/**
 * Weekly scan for projects like Workbarn: desktop / multi-agent / memory layers built on the
 * Claude Code and Codex CLIs. GitHub text is untrusted evidence; nothing is followed, built or
 * installed without the user's explicit choice in the Update Center.
 */
export const DISCOVERY_QUERIES = [
  'claude code desktop',
  'codex cli desktop gui',
  'multi-agent claude code codex',
  'claude code subagents orchestration',
  'claude code memory',
  'codex memory mcp agent',
];
export const OFFICIAL_REPOSITORIES = ['anthropics/claude-code', 'openai/codex'];
export const MAX_FOLLOWED = 10;
const MIN_STARS = 30;
const ACTIVE_DAYS = 60;
const RETAIN_NEW = 60;
const RELEASES_PER_REPOSITORY = 8;
const DAY = 24 * 60 * 60 * 1000;

type SearchItem = {
  full_name: string;
  html_url: string;
  description: string | null;
  stargazers_count: number;
  language: string | null;
  license: { spdx_id?: string | null } | null;
  topics?: string[];
  pushed_at: string;
  fork: boolean;
  archived: boolean;
};
type GitHubRelease = {
  tag_name: string;
  name: string | null;
  html_url: string;
  published_at: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
};
type Fetch = (endpoint: string) => Promise<unknown>;

/** Which of the user's three interest areas a repository belongs to; empty means not relevant. */
export function classify(item: Pick<SearchItem, 'full_name' | 'description' | 'topics'>): DiscoveryCategory[] {
  const text = [item.full_name, item.description || '', ...(item.topics || [])].join(' ').toLowerCase();
  if (!/claude|codex/.test(text)) return [];
  const categories: DiscoveryCategory[] = [];
  if (/multi[- ]?agent|orchestrat|swarm|sub-?agents?|agent teams?|parallel agents/.test(text))
    categories.push('multi-agent');
  if (/memory|memories|recall|knowledge (base|graph)|long[- ]term context/.test(text)) categories.push('memory');
  // "Claude Desktop" is the name of Anthropic's own app, not a sign the project is a desktop client.
  if (/desktop|\bgui\b|electron|tauri|workbench|\bclient\b/.test(text.replace(/claude desktop/g, '')))
    categories.push('desktop');
  return categories;
}

/** Stable source id for a followed repository. */
export function watchId(repository: string): `watch-${string}` {
  return `watch-${repository
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)}`;
}

/** `owner/name` as GitHub allows it; owners never start with `.`, names are never `.` or `..`. */
const isRepository = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(value) &&
  !/\/\.{1,2}$/.test(value);

/** Merge one scan into the stored list: refresh known projects, add new ones, keep the user's choices. */
export function mergeDiscoveries(
  previous: Discovery[],
  found: SearchItem[],
  excluded: Set<string>,
  now: Date
): Discovery[] {
  const before = new Map(previous.map((item) => [item.repository.toLowerCase(), item]));
  const byKey = new Map(before);
  const seen = now.toISOString();
  // The same project usually matches several queries; merge each one once.
  const unique = new Map(found.map((item) => [item.full_name.toLowerCase(), item]));
  for (const [key, item] of unique) {
    if (excluded.has(key) || item.fork || item.archived || item.stargazers_count < MIN_STARS) continue;
    const categories = classify(item);
    if (!categories.length) continue;
    const old = before.get(key);
    byKey.set(key, {
      repository: item.full_name,
      url: item.html_url,
      description: (item.description || '').slice(0, 500),
      stars: item.stargazers_count,
      previousStars: old ? old.stars : null,
      language: item.language,
      license: item.license?.spdx_id && item.license.spdx_id !== 'NOASSERTION' ? item.license.spdx_id : null,
      topics: (item.topics || []).slice(0, 12),
      categories,
      pushedAt: item.pushed_at,
      firstSeen: old?.firstSeen || seen,
      lastSeen: seen,
      status: old?.status || 'new',
      ...(old?.summary ? { summary: old.summary, relevance: old.relevance, reason: old.reason } : {}),
    });
  }
  const all = [...byKey.values()];
  const kept = all.filter((item) => item.status !== 'new');
  const fresh = all
    .filter((item) => item.status === 'new' && now.getTime() - new Date(item.lastSeen).getTime() < 8 * 7 * DAY)
    .toSorted((a, b) => b.stars - a.stars)
    .slice(0, RETAIN_NEW);
  return [...kept, ...fresh];
}

/** Latest stable official releases; previous summaries are kept for unchanged tags. */
export function mergeReleases(
  previous: OfficialRelease[],
  repository: string,
  releases: GitHubRelease[]
): OfficialRelease[] {
  const old = new Map(previous.filter((item) => item.repository === repository).map((item) => [item.tag, item]));
  return releases
    .filter((item) => !item.draft && !item.prerelease && item.published_at)
    .toSorted((a, b) => Date.parse(b.published_at!) - Date.parse(a.published_at!))
    .slice(0, RELEASES_PER_REPOSITORY)
    .map((item) =>
      Object.assign(
        {
          repository,
          tag: item.tag_name,
          name: (item.name || item.tag_name).slice(0, 200),
          url: item.html_url,
          publishedAt: item.published_at!,
          notes: (item.body || ``).slice(0, 4e3),
        },
        old.get(item.tag_name)?.summary ? { summary: old.get(item.tag_name)!.summary } : {}
      )
    );
}

/** Run the weekly discovery scan and official release digest; errors are recorded, never thrown. */
export async function discoverProjects(
  store: StateStore,
  fetch: Fetch = github,
  now = new Date()
): Promise<PlatformState> {
  await store.mutate((state) => {
    state.progress = 'Scanning related projects';
  });
  const since = new Date(now.getTime() - ACTIVE_DAYS * DAY).toISOString().slice(0, 10);
  const found: SearchItem[] = [];
  const errors: string[] = [];
  for (const query of DISCOVERY_QUERIES) {
    try {
      const q = `${query} pushed:>=${since} fork:false archived:false`;
      const result = (await fetch(
        'search/repositories?q=' + encodeURIComponent(q) + '&sort=stars&order=desc&per_page=15'
      )) as { items?: SearchItem[] };
      found.push(...(result.items || []));
    } catch (error) {
      errors.push((error as Error).message);
    }
  }
  const releases = new Map<string, GitHubRelease[]>();
  for (const repository of OFFICIAL_REPOSITORIES) {
    try {
      releases.set(repository, (await fetch('repos/' + repository + '/releases?per_page=30')) as GitHubRelease[]);
    } catch (error) {
      errors.push((error as Error).message);
    }
  }
  return store.mutate((state) => {
    const excluded = new Set(
      [...state.sources.map((source) => source.repository), ...OFFICIAL_REPOSITORIES].map((name) => name.toLowerCase())
    );
    // Followed projects are also sources; keep their discovery card instead of excluding it.
    for (const item of state.discoveries || [])
      if (item.status === 'followed') excluded.delete(item.repository.toLowerCase());
    state.discoveries = mergeDiscoveries(state.discoveries || [], found, excluded, now);
    let official = state.officialReleases || [];
    for (const [repository, list] of releases)
      official = [
        ...official.filter((item) => item.repository !== repository),
        ...mergeReleases(official, repository, list),
      ];
    state.officialReleases = official;
    state.discovery = {
      lastCheck: now.toISOString(),
      error: errors.length ? errors.slice(0, 3).join('; ').slice(0, 500) : null,
    };
    state.progress = 'Related project scan completed';
  });
}

/**
 * Apply the user's choice. Following adds the project as a reference source so its future commits
 * appear as reviewable features; unfollowing removes it and its still-undecided features.
 */
export async function decideDiscovery(
  store: StateStore,
  payload: Record<string, unknown>,
  fetch: Fetch = github
): Promise<PlatformState> {
  const repository = payload.repository;
  const status = payload.status;
  if (!isRepository(repository)) throw new Error('Invalid repository.');
  if (status !== 'new' && status !== 'followed' && status !== 'ignored') throw new Error('Invalid discovery decision.');
  const current = store.read().discoveries?.find((item) => item.repository.toLowerCase() === repository.toLowerCase());
  if (!current) throw new Error('Unknown discovery.');
  let source: UpstreamState | null = null;
  if (status === 'followed' && current.status !== 'followed') {
    if ((store.read().sources.filter((item) => item.reference).length || 0) >= MAX_FOLLOWED)
      throw new Error('Follow at most ' + MAX_FOLLOWED + ' projects; unfollow one first.');
    const metadata = (await fetch('repos/' + current.repository)) as { default_branch: string; full_name: string };
    const head = (await fetch(
      'repos/' + current.repository + '/commits/' + encodeURIComponent(metadata.default_branch)
    )) as { sha: string };
    if (!/^[a-f0-9]{40}$/.test(head.sha)) throw new Error('Could not read the project history.');
    // Baseline at follow time: only changes made after the user chose to follow become features.
    source = {
      id: watchId(current.repository),
      repository: current.repository,
      baseline: head.sha,
      observed: '',
      latest: head.sha,
      ahead: 0,
      error: null,
      release: null,
      reference: true,
      license: current.license,
    };
  }
  return store.mutate((state) => {
    const item = state.discoveries?.find((row) => row.repository.toLowerCase() === repository.toLowerCase());
    if (!item) throw new Error('Unknown discovery.');
    const id = watchId(item.repository);
    if (status === 'followed') {
      if (source && !state.sources.some((row) => row.id === id)) state.sources.push(source);
    } else {
      state.sources = state.sources.filter((row) => row.id !== id);
      state.features = state.features.filter(
        (feature) => feature.source !== id || feature.decision === 'accept' || Boolean(feature.appliedIn)
      );
    }
    item.status = status;
  });
}
