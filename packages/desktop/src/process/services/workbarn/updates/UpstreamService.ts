import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PlatformState, UpdateFeature } from '@/common/platformTypes';
import type { StateStore } from '../stateStore';
import { nextWeeklyRun } from '../updatePolicy';

type GitHubCommit = { sha: string; html_url: string; commit: { message: string } };
export async function github(endpoint: string): Promise<unknown> {
  const response = await fetch('https://api.github.com/' + endpoint, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'WorkbarnPlatform',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error('GitHub ' + response.status + ': ' + endpoint);
  return response.json();
}

/** Check only the three fixed upstreams. Releases and commit messages are untrusted evidence. */
export async function checkUpstreams(store: StateStore): Promise<PlatformState> {
  await store.mutate((state) => {
    state.progress = 'Checking upstream repositories';
  });
  const original = store.read();
  const results = await Promise.all(
    original.sources.map(async (source) => {
      try {
        const metadata = (await github('repos/' + source.repository)) as { default_branch: string };
        const latest = (await github(
          'repos/' + source.repository + '/commits/' + encodeURIComponent(metadata.default_branch)
        )) as GitHubCommit;
        const comparison = (await github(
          'repos/' + source.repository + '/compare/' + (source.observed || source.baseline) + '...' + latest.sha
        )) as { commits: GitHubCommit[]; ahead_by: number; status: string };
        if (comparison.status === 'diverged' || comparison.status === 'behind')
          throw new Error('Upstream history diverged; manual review required.');
        let release: string | null = null;
        try {
          release = ((await github('repos/' + source.repository + '/releases/latest')) as { tag_name: string })
            .tag_name;
        } catch {
          /* Some upstreams publish commits without releases. */
        }
        const commits = comparison.commits.slice(0, 100);
        const features: UpdateFeature[] = commits.map(
          (commit): UpdateFeature => ({
            id: source.id + '-' + createHash('sha256').update(commit.sha).digest('hex').slice(0, 16),
            source: source.id,
            commit: commit.sha,
            title: commit.commit.message.split('\n')[0].slice(0, 250),
            detail: commit.commit.message.slice(0, 6000),
            url: commit.html_url,
            kind: 'unknown',
            decision: 'pending',
            replaces: [],
            risks: [],
            plan: '',
            tests: [],
            analysed: false,
            replacementApproved: false,
          })
        );
        // Do not advance the cursor past unseen commits when GitHub truncates a compare response.
        const complete = comparison.ahead_by <= commits.length;
        return {
          source: {
            ...source,
            latest: latest.sha,
            observed: complete ? latest.sha : commits.at(-1)?.sha || source.observed,
            ahead: comparison.ahead_by,
            release,
            error: complete ? null : 'Commit list truncated; remaining commits require another review.',
          },
          features,
        };
      } catch (error) {
        return { source: { ...source, error: (error as Error).message }, features: [] as UpdateFeature[] };
      }
    })
  );
  return store.mutate((state) => {
    state.sources = results.map((result) => result.source);
    const known = new Set(state.features.map((feature) => feature.id));
    for (const result of results)
      for (const feature of result.features)
        if (!known.has(feature.id)) {
          state.features.push(feature);
          known.add(feature.id);
        }
    state.lastCheck = new Date().toISOString();
    state.nextCheck = nextWeeklyRun(new Date(), state.settings);
    state.progress = 'Upstream check completed';
  });
}

/** Cache actual bounded commit evidence; unavailable patches never become silent approvals. */
export async function featureEvidence(store: StateStore, features: UpdateFeature[]): Promise<unknown[]> {
  const directory = path.join(store.root, 'evidence');
  fs.mkdirSync(directory, { recursive: true });
  const results: unknown[] = [];
  for (const feature of features) {
    if (feature.origin === 'self') {
      results.push({
        id: feature.id,
        source: 'Workbarn user request',
        request: feature.detail,
        plan: feature.plan,
        tests: feature.tests,
        replaces: feature.replaces,
      });
      continue;
    }
    const repository = store.read().sources.find((source) => source.id === feature.source)?.repository;
    if (!repository || !/^[a-f0-9]{40}$/.test(feature.commit)) throw new Error('Invalid upstream evidence source.');
    const file = path.join(directory, feature.id + '.json');
    if (fs.existsSync(file)) {
      results.push(JSON.parse(fs.readFileSync(file, 'utf8')));
      continue;
    }
    try {
      const commit = (await github('repos/' + repository + '/commits/' + feature.commit)) as {
        files?: { filename: string; status: string; additions: number; deletions: number; patch?: string }[];
      };
      const files = (commit.files || []).slice(0, 40).map((item) => ({
        path: item.filename,
        status: item.status,
        additions: item.additions,
        deletions: item.deletions,
        patch: item.patch?.slice(0, 1800) || '[patch unavailable: binary, large file, or omitted]',
      }));
      const evidence = {
        id: feature.id,
        source: feature.source,
        commit: feature.commit,
        title: feature.title,
        commitMessage: feature.detail,
        files,
        truncated: (commit.files?.length || 0) > files.length,
      };
      fs.writeFileSync(file, JSON.stringify(evidence));
      results.push(evidence);
    } catch (error) {
      results.push({
        id: feature.id,
        commitMessage: feature.detail,
        error: (error as Error).message,
        instruction: 'Actual changed-file evidence was unavailable; classify as unknown.',
      });
    }
  }
  return results;
}
