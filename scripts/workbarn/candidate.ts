// Registers a validated Workbarn candidate through the platform's own code.
//
//   bun scripts/workbarn/candidate.ts register --run-id <id> --workspace <dir> --title <text> --detail <text>
//
// Mirrors IntegrationService.prepare: requires the build's validation receipt, writes the
// integrity seal and records an accepted feature plus a `ready` run.
// Activation and rollback are NOT done here: the data backup needs better-sqlite3, which only
// loads inside Electron. Install-Candidate.ps1 bundles IntegrationService and runs it with the
// candidate's own electron.exe in Node mode.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dir, '..', '..');
const args = process.argv.slice(2);
const command = args[0];
const option = (name: string, fallback?: string): string => {
  const index = args.indexOf('--' + name);
  const value = index >= 0 ? args[index + 1] : fallback;
  if (value === undefined) throw new Error(`Missing --${name}`);
  return value;
};

const workspace = path.resolve(option('workspace', root));
const source = (relative: string) =>
  import(pathToFileURL(path.join(workspace, 'packages/desktop/src/process/services/workbarn', relative)).href);

const { StateStore } = await source('stateStore.ts');
const store = new StateStore(path.join(root, 'data', 'platform'));

if (command === 'register') {
  const runId = option('run-id');
  const { releaseManifest, selectionDigest } = await source('releaseSafety.ts');
  const release = path.join(root, 'releases', runId);
  const receipt = JSON.parse(fs.readFileSync(path.join(release, 'validation.json'), 'utf8')) as { passed?: boolean };
  if (receipt.passed !== true) throw new Error('Candidate validation did not pass.');
  const changedFiles = execFileSync('git', ['-C', workspace, 'status', '--porcelain'], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.slice(3).trim())
    .filter(Boolean);
  const feature = {
    id: 'workbarn-' + runId,
    origin: 'self',
    requestId: runId,
    implementationEngine: 'claude',
    source: 'workbarn',
    commit: execFileSync('git', ['-C', workspace, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    title: option('title'),
    url: '',
    detail: option('detail'),
    kind: 'addition',
    decision: 'accept',
    replaces: [],
    replacementApproved: false,
    analysed: true,
    plan: 'Built from the active source workspace with Build-Platform -RunValidation and installed per the standing rebuild-and-install rule (Explanation.md).',
    risks: [
      'Takes effect when the user restarts Workbarn; the previous release and a data snapshot are kept for rollback.',
    ],
    tests: ['Build-Platform -RunValidation: full regression, typecheck, i18n, packaged desktop and native CLI checks.'],
  };
  const reports = path.join(root, '.updates', 'reports', runId);
  fs.mkdirSync(reports, { recursive: true });
  const seal = path.join(reports, 'release-seal.json');
  fs.writeFileSync(
    seal,
    JSON.stringify({ selection: selectionDigest([feature]), files: await releaseManifest(release) })
  );
  const state = await store.mutate((next: any) => {
    const active = next.runs.find((run: any) => run.status === 'active');
    next.features = next.features.filter((item: any) => item.id !== feature.id);
    next.features.push(feature);
    next.runs = next.runs.filter((run: any) => run.id !== runId);
    next.runs.push({
      id: runId,
      status: 'ready',
      featureIds: [feature.id],
      inheritedFeatureIds: [...(active?.featureIds || []), ...(active?.inheritedFeatureIds || [])],
      approvedReplacements: [],
      workspace,
      release,
      report: `Validation log: ${path.join(reports, 'validation.log')}`,
      createdAt: new Date().toISOString(),
      error: null,
      changedFiles,
      seal,
      approvalDigest: selectionDigest([feature]),
    });
    next.progress = 'Validated candidate ready for activation';
  });
  console.log(`registered ${runId}: ${state.runs.find((run: any) => run.id === runId)?.status}`);
} else {
  throw new Error('Usage: candidate.ts register ...');
}
