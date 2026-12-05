import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(root, 'package.json'));
const { _electron } = require('playwright');
const release = path.join(root, 'releases/initial');
const helper = path.join(root, 'reports/sqlite-backup-helper.cjs');
await require('esbuild').build({
  entryPoints: [path.join(root, 'packages/desktop/src/process/services/workbarn/releaseSafety.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: helper,
  tsconfig: path.join(root, 'tsconfig.json'),
  plugins: [
    {
      name: 'packaged-native-sqlite',
      setup(build) {
        build.onResolve({ filter: /^better-sqlite3$/ }, () => ({
          path: pathToFileURL(path.join(release, 'resources/app/node_modules/better-sqlite3/lib/index.js')).href,
          external: true,
        }));
      },
    },
  ],
});
const env = {
  ...process.env,
  WORKBARN_PROJECT_ROOT: root,
  WORKBARN_APP_DATA_DIR: path.join(root, 'data/desktop'),
  WORKBARN_DISABLE_AUTO_UPDATE: '1',
};
for (const key of [
  'ELECTRON_RUN_AS_NODE',
  'CI',
  'WORKBARN_E2E_TEST',
  'WORKBARN_E2E_USER_DATA_DIR',
  'WORKBARN_TEST_STATE_ROOT',
  'WORKBARN_SKIP_SCHEDULE',
])
  delete env[key];
const app = await _electron.launch({ executablePath: path.join(release, 'Workbarn.exe'), env, timeout: 60000 });
const child = app.process();
const result = { passed: false, errors: [], checks: [] };
try {
  const page = await app.firstWindow({ timeout: 60000 });
  page.on('pageerror', (error) => result.errors.push(error.message));
  await page.waitForFunction(() => document.body.innerText.length > 200, { timeout: 60000 });
  result.sqliteSnapshot = await app.evaluate(
    async ({ app }, args) => {
      const { createRequire } = process.getBuiltinModule('module');
      const load = createRequire(app.getAppPath() + '/package.json');
      const fs = load('node:fs'),
        path = load('node:path');
      const Database = load('better-sqlite3');
      const { backupDesktop } = load(args.helper);
      const folder = path.join(args.root, 'reports', 'wal-fixture-' + Date.now());
      fs.mkdirSync(path.join(folder, 'data/desktop/workbarn'), { recursive: true });
      const database = path.join(folder, 'data/desktop/workbarn/fixture.db');
      const writer = new Database(database);
      writer.pragma('journal_mode=WAL');
      writer.exec(
        'CREATE TABLE sample(id INTEGER PRIMARY KEY); INSERT INTO sample VALUES(1); INSERT INTO sample VALUES(2)'
      );
      const walBytes = fs.statSync(database + '-wal').size;
      const backup = await backupDesktop(folder, 'online-backup');
      const snapshot = new Database(path.join(backup, 'workbarn/fixture.db'), { readonly: true });
      const rows = snapshot.prepare('SELECT COUNT(*) AS count FROM sample').get().count;
      snapshot.close();
      writer.close();
      if (walBytes <= 0 || rows !== 2) throw Error('Online SQLite WAL backup lost committed rows');
      const migrated = new Database(path.join(args.root, 'data/desktop/workbarn/workbarn-backend.db'), {
        readonly: true,
      });
      const tables = migrated.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().length;
      migrated.close();
      return { rows, walBytes, migratedTables: tables };
    },
    { root, helper }
  );
  result.checks.push('sqlite-online-wal-backup', 'migrated-database-readable');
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
    await page.waitForTimeout(3000);
    const status = await row.locator('[data-testid^="agent-row-status-"]').innerText();
    if (!/online|在线|可用/i.test(status)) throw Error(provider + ': ' + status);
    result.cli.push({ provider, status });
  }
  result.checks.push('migrated-claude-and-codex-health');
  await page.evaluate(() => {
    location.hash = '/settings/tools';
  });
  await page.getByTestId('tools-header').waitFor({ timeout: 30000 });
  await page.waitForTimeout(1500);
  result.checks.push('mcp-settings-page');
  await page.screenshot({ path: path.join(root, 'reports/mcp-live.png') });
  await page.evaluate(() => {
    location.hash = '/updates';
  });
  await page.getByTestId('workbarn-updates').waitFor({ timeout: 30000 });
  const state = await page.evaluate(() => window.workbarnAPI.request('status'));
  if (!state.scheduler.installed || state.sources.length !== 3)
    throw Error('Live scheduler or repositories are missing');
  result.candidates = state.features.length;
  result.analysed = state.features.filter((feature) => feature.analysed).length;
  result.scheduler = state.scheduler;
  result.nextCheck = state.nextCheck;
  if (state.features.some((feature) => feature.id.startsWith('validation-')))
    throw Error('Test features leaked into real state');
  if (state.features.some((feature) => feature.decision === 'accept'))
    throw Error('No upstream change has been approved by the user');
  result.checks.push('real-update-state-isolated-from-tests', 'three-upstreams', 'weekly-scheduler-registered');
  await page.screenshot({ path: path.join(root, 'reports/updates-live.png') });
  const work = await page.evaluate(() => window.workbarnAPI.request('workspace'));
  result.nativeSessions = work.native.length;
  if (result.errors.length) throw Error(result.errors.join('; '));
  result.passed = true;
} catch (error) {
  result.errors.push(error.stack || error.message);
  process.exitCode = 1;
} finally {
  fs.writeFileSync(
    path.join(
      root,
      'reports',
      process.argv[2] === 'after-cleanup' ? 'live-after-cleanup.json' : 'live-before-cleanup.json'
    ),
    JSON.stringify(result, null, 2)
  );
  let timer;
  await Promise.race([
    app.close().catch(() => {}),
    new Promise((resolve) => {
      timer = setTimeout(resolve, 8000);
    }),
  ]);
  clearTimeout(timer);
  if (child.exitCode === null) child.kill();
  console.log(JSON.stringify(result));
  process.exit(process.exitCode || 0);
}
