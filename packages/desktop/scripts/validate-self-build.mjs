import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(path.join(root, 'package.json'));
const proof = JSON.parse(fs.readFileSync(path.join(root, 'reports/knowledge-validation.json'), 'utf8'));
if (!proof.passed) throw Error('The real memory and detached planning validation must pass first.');
const profile = proof.profile;
const output = path.join(profile, 'self-build-runner.cjs');
await require('esbuild').build({
  stdin: {
    contents: `
import fs from 'node:fs';
import path from 'node:path';
import { StateStore } from './packages/desktop/src/process/services/workbarn/stateStore';
import { IntegrationService } from './packages/desktop/src/process/services/workbarn/IntegrationService';
async function main() {
  const root = process.env.WORKBARN_PROJECT_ROOT!;
  const profile = process.env.WORKBARN_VALIDATION_PROFILE!;
  const state = new StateStore(path.join(profile, 'build-state'));
  const original = JSON.parse(fs.readFileSync(path.join(profile, 'platform-state/updates.json'), 'utf8'));
  const feature = structuredClone(original.features[0]);
  feature.decision = 'accept';
  feature.title = 'Self-build acceptance: copyable task handoff paths';
  feature.detail = 'Implement this explicitly authorized acceptance change only in the isolated checkout: add the existing Arco Typography copy affordance to handoff file paths in self-improvement task cards once the platform path is loaded. Preserve existing wrapping and text selection. Preserve all current text, controls and functions. Do not modify other UI areas, governance, credentials or data. No production activation is authorized by this fixture.';
  feature.plan = 'Update only the existing handoff Typography.Paragraph in SelfImprovementPage/index.tsx to use its built-in copyable property when info is available. The copied content must be the existing handoff path. Preserve the current wrapping and text selection. Preserve the existing spacing, semantic color and all behavior. This reversible presentation-only change does not need a unit test that mirrors its CSS; existing regressions and real desktop acceptance must pass.';
  feature.tests = ['Full regression suite passes.', 'Typecheck and i18n validation pass.', 'Packaged desktop navigation works.', 'Both native CLIs give real replies.'];
  feature.replaces = []; feature.replacementApproved = false;
  await state.mutate(value => { value.features = [feature]; value.settings.codexModel = 'gpt-6.3-astra'; });
  const service = new IntegrationService(root, state, path.join(profile, 'storage'));
  const result = await service.prepare([feature.id]);
  const run = result.runs[0];
  const receipt = { passed: run.status === 'ready', isolatedFixtureOnly: true, productionActivated: false, run, state: state.root };
  fs.writeFileSync(path.join(root, 'reports/self-build-validation.json'), JSON.stringify(receipt, null, 2));
  if (!receipt.passed) throw Error(run.error || 'Self-build did not reach ready.');
  console.log(JSON.stringify(receipt));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
`,
    resolveDir: root,
    sourcefile: 'selfBuildValidation.ts',
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  external: ['better-sqlite3'],
  outfile: output,
  tsconfig: path.join(root, 'tsconfig.json'),
});
const env = { ...process.env, WORKBARN_PROJECT_ROOT: root, WORKBARN_VALIDATION_PROFILE: profile };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(path.join(root, 'runtime/node.exe'), [output], {
  cwd: root,
  env,
  windowsHide: true,
  stdio: 'inherit',
});
await new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('exit', (code) => (code === 0 ? resolve() : reject(Error('Self-build validation exited ' + code))));
});
