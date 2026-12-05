import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(root, 'package.json'));
const { _electron } = require('playwright');
const release = path.resolve(process.argv[2] || path.join(root, 'releases/initial'));
const id = path.basename(release);
const profile = path.join(root, 'reports/gui-profile', id);
const stateRoot = path.join(root, 'reports/gui-state', id);
fs.mkdirSync(profile, { recursive: true });
fs.mkdirSync(stateRoot, { recursive: true });
const stateFile = path.join(stateRoot, 'updates.json');
if (fs.existsSync(stateFile)) {
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.busy = null;
  state.features = [];
  state.runs = [];
  fs.writeFileSync(stateFile, JSON.stringify(state));
}
const env = {
  ...process.env,
  WORKBARN_PROJECT_ROOT: root,
  WORKBARN_APP_DATA_DIR: profile,
  WORKBARN_E2E_TEST: '1',
  WORKBARN_E2E_USER_DATA_DIR: profile,
  WORKBARN_TEST_STATE_ROOT: stateRoot,
  WORKBARN_SKIP_SCHEDULE: '1',
  WORKBARN_DISABLE_AUTO_UPDATE: '1',
};
delete env.ELECTRON_RUN_AS_NODE;
const app = await _electron.launch({ executablePath: path.join(release, 'Workbarn.exe'), env, timeout: 60000 });
const child = app.process();
const result = { errors: [], pages: [], checks: [], release };
try {
  const page = await app.firstWindow({ timeout: 60000 });
  page.on('pageerror', (error) => result.errors.push(error.message));
  await page.waitForFunction(() => document.body.innerText.length > 200, { timeout: 60000 });
  await page.evaluate(() => {
    location.hash = '/updates';
  });
  await page.getByTestId('workbarn-updates').waitFor({ timeout: 30000 });
  const state = await page.evaluate(() => window.workbarnAPI.request('status'));
  if (state.sources.length !== 3) throw Error('Three upstreams were not configured');
  const fixture = {
    id: 'validation-replacement',
    source: 'workbarn',
    commit: 'a'.repeat(40),
    title: '验收用替代方案',
    url: 'https://example.com/upstream',
    detail: 'Only this isolated test state is changed.',
    kind: 'replacement',
    decision: 'pending',
    replaces: ['旧工作流 A', '旧工作流 B'],
    risks: ['Fixture'],
    plan: 'Fixture only',
    tests: ['Existing behavior preserved'],
    analysed: true,
    replacementApproved: false,
  };
  state.features = [
    fixture,
    {
      ...fixture,
      id: 'validation-rejected',
      title: '验收用放弃方案',
      kind: 'addition',
      replaces: [],
      decision: 'pending',
    },
  ];
  fs.writeFileSync(stateFile, JSON.stringify(state));
  await page.getByText(fixture.title, { exact: true }).click();
  const panel = page.getByTestId('feature-' + fixture.id);
  const accept = panel.getByRole('button', { name: /采纳此功能|Accept this feature/ });
  if (!(await accept.isDisabled())) throw Error('Replacement approval was not blocked initially');
  await panel.getByText('旧工作流 A', { exact: true }).click();
  if (!(await accept.isDisabled())) throw Error('A partial replacement approval enabled Accept');
  await panel.getByText('旧工作流 B', { exact: true }).click();
  await accept.click();
  await page.waitForFunction(() =>
    window.workbarnAPI
      .request('status')
      .then((state) => state.features.find((feature) => feature.id === 'validation-replacement').decision === 'accept')
  );
  await page.getByText('验收用放弃方案', { exact: true }).click();
  await page
    .getByTestId('feature-validation-rejected')
    .getByRole('button', { name: /放弃此功能|Discard this feature/ })
    .click();
  await page.waitForFunction(() =>
    window.workbarnAPI
      .request('status')
      .then((state) => state.features.find((feature) => feature.id === 'validation-rejected').decision === 'reject')
  );
  await page.reload();
  await page.getByTestId('workbarn-updates').waitFor({ timeout: 30000 });
  const reopened = await page.evaluate(() => window.workbarnAPI.request('status'));
  if (reopened.features[0].decision !== 'accept' || reopened.features[1].decision !== 'reject')
    throw Error('Feature decisions were not persisted across reload');
  const refusal = await page.evaluate(() =>
    window.workbarnAPI
      .request('prepare', { ids: ['validation-rejected'] })
      .then(() => false)
      .catch(() => true)
  );
  if (!refusal) throw Error('Rejected change was permitted to build');
  result.checks.push('individual-replacement-approval', 'accept-and-reject-persistence', 'rejected-build-refused');
  result.pages.push('updates');
  await page.screenshot({ path: path.join(root, 'reports/updates.png') });
  await page.evaluate(() => {
    location.hash = '/workspace';
  });
  await page.getByTestId('workbarn-workspace').waitFor({ timeout: 30000 });
  await page.waitForTimeout(2000);
  result.pages.push('workspace');
  const work = await page.evaluate(() => window.workbarnAPI.request('workspace'));
  if (!work.root || !Array.isArray(work.native)) throw Error('Native workspace did not load');
  result.nativeSessions = work.native.length;
  const command = await page.evaluate(() =>
    window.workbarnAPI.request('command', { command: "Write-Output 'Workbarn-workspace-ok'" })
  );
  if (!command.includes('Workbarn-workspace-ok')) throw Error('Workspace command failed');
  result.checks.push('native-session-discovery', 'workspace-command');
  await page.screenshot({ path: path.join(root, 'reports/workspace.png') });
  await page.evaluate(() => {
    location.hash = '/settings/agent';
  });
  await page.getByTestId('agent-management-page').waitFor({ timeout: 30000 });
  result.cli = [];
  for (const provider of ['Claude Code', 'Codex CLI']) {
    const row = page
      .locator('[data-testid^="agent-row-"]')
      .filter({ has: page.getByText(provider, { exact: true }) })
      .first();
    await row.getByRole('button', { name: /Test Connection|测试连接/ }).click();
    const badge = row.locator('[data-testid^="agent-row-status-"]');
    await page.waitForTimeout(1000);
    await badge
      .getByText(/Not Checked|未检查|检测中|Checking|Testing/)
      .waitFor({ state: 'hidden', timeout: 45000 })
      .catch(() => {});
    await page.waitForTimeout(1500);
    const status = await badge.innerText();
    result.cli.push({ provider, status });
    if (!/online|在线|可用/i.test(status)) throw Error(provider + ' connection failed: ' + status);
  }
  result.checks.push('claude-native-health', 'codex-native-health');
  await page.screenshot({ path: path.join(root, 'reports/cli-settings.png') });
  result.main = await app.evaluate(({ app }) => ({
    name: app.getName(),
    packaged: app.isPackaged,
    userData: app.getPath('userData'),
  }));
  if (result.errors.length) throw Error(result.errors.join('; '));
  result.passed = true;
} catch (error) {
  result.passed = false;
  result.errors.push(error.stack || error.message);
  process.exitCode = 1;
} finally {
  fs.writeFileSync(path.join(root, 'reports/gui-validation-' + id + '.json'), JSON.stringify(result, null, 2));
  let timer;
  await Promise.race([
    app.close().catch(() => {}),
    new Promise((resolve) => {
      timer = setTimeout(resolve, 8000);
    }),
  ]);
  clearTimeout(timer);
  if (child.exitCode === null) child.kill();
  console.log(
    JSON.stringify({
      passed: result.passed,
      pages: result.pages,
      checks: result.checks,
      cli: result.cli,
      errors: result.errors,
    })
  );
  process.exit(process.exitCode || 0);
}
