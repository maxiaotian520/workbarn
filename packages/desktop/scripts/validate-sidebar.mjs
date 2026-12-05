import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(path.join(root, 'package.json'));
const { _electron } = require('playwright');
const release = fs.existsSync(path.join(root, 'current-release.json'))
  ? JSON.parse(fs.readFileSync(path.join(root, 'current-release.json'))).path
  : path.join(root, 'releases/initial');
const profile = path.join(root, 'reports/sidebar-profile-' + Date.now());
const env = {
  ...process.env,
  WORKBARN_PROJECT_ROOT: root,
  WORKBARN_APP_DATA_DIR: profile,
  WORKBARN_E2E_TEST: '1',
  WORKBARN_E2E_USER_DATA_DIR: profile,
  WORKBARN_SKIP_SCHEDULE: '1',
  WORKBARN_TEST_STATE_ROOT: path.join(profile, 'platform-state'),
  WORKBARN_DISABLE_AUTO_UPDATE: '1',
};
delete env.ELECTRON_RUN_AS_NODE;
delete env.CI;
const app = await _electron.launch({ executablePath: path.join(release, 'Workbarn.exe'), env, timeout: 60000 });
const child = app.process();
const result = { passed: false, checks: [], errors: [] };
try {
  const page = await app.firstWindow({ timeout: 60000 });
  await page.getByTestId('desktop-projects-entry').waitFor({ timeout: 60000 });
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window.isMaximized()) window.unmaximize();
    window.setSize(1280, 900);
  });
  await page.waitForTimeout(1000);
  async function measure() {
    const metrics = [];
    for (const label of ['新会话', '助手', '定时任务', '项目工作台', 'MCP 与连接', '更新中心']) {
      metrics.push(
        await page
          .getByText(label, { exact: true })
          .first()
          .evaluate((element) => {
            const row = element.closest('button') || element.parentElement;
            const text = element.getBoundingClientRect(),
              bounds = row.getBoundingClientRect(),
              icon = row.querySelector('svg').getBoundingClientRect();
            const style = getComputedStyle(element);
            return {
              label: element.textContent,
              labelLeft: text.x,
              labelCenterY: text.y + text.height / 2,
              rowHeight: bounds.height,
              rowCenterY: bounds.y + bounds.height / 2,
              iconCenterX: icon.x + icon.width / 2,
              iconCenterY: icon.y + icon.height / 2,
              fontSize: style.fontSize,
              fontWeight: style.fontWeight,
            };
          })
      );
    }
    const spread = (key) => Math.max(...metrics.map((row) => row[key])) - Math.min(...metrics.map((row) => row[key]));
    if (
      new Set(metrics.map((row) => row.fontSize)).size !== 1 ||
      new Set(metrics.map((row) => row.fontWeight)).size !== 1
    )
      throw Error('Sidebar typography differs: ' + JSON.stringify(metrics));
    if (spread('labelLeft') > 0.5 || spread('iconCenterX') > 0.5 || spread('rowHeight') > 0.5)
      throw Error('Sidebar columns or row heights differ: ' + JSON.stringify(metrics));
    if (
      metrics.some(
        (row) => Math.abs(row.iconCenterY - row.rowCenterY) > 0.5 || Math.abs(row.labelCenterY - row.rowCenterY) > 0.5
      )
    )
      throw Error('Sidebar icons or labels are vertically offset: ' + JSON.stringify(metrics));
    return metrics;
  }
  result.light = await measure();
  await page.screenshot({
    path: path.join(root, 'reports/sidebar-aligned-light.png'),
    clip: { x: 0, y: 42, width: 260, height: 550 },
  });
  result.checks.push(
    'aligned-label-column',
    'aligned-icon-column',
    'uniform-row-height',
    'vertical-centering',
    'uniform-typography'
  );
  for (const [id, target] of [
    ['desktop-projects-entry', 'workbarn-workspace'],
    ['desktop-updates-entry', 'workbarn-updates'],
  ]) {
    await page.getByTestId(id).click();
    await page.getByTestId(target).waitFor({ timeout: 30000 });
  }
  await page.getByTestId('theme-toggle').click();
  await page.evaluate(() => {
    location.hash = '/guid';
  });
  await page.getByTestId('desktop-projects-entry').waitFor();
  await page.waitForTimeout(600);
  result.dark = await measure();
  await page.screenshot({
    path: path.join(root, 'reports/sidebar-aligned-dark.png'),
    clip: { x: 0, y: 42, width: 260, height: 550 },
  });
  result.checks.push('sidebar-navigation', 'dark-theme-alignment');
  result.passed = true;
} catch (error) {
  result.errors.push(error.stack || error.message);
  process.exitCode = 1;
} finally {
  fs.writeFileSync(path.join(root, 'reports/sidebar-alignment-validation.json'), JSON.stringify(result, null, 2));
  let timer;
  await Promise.race([app.close().catch(() => {}), new Promise((resolve) => (timer = setTimeout(resolve, 8000)))]);
  clearTimeout(timer);
  if (child.exitCode === null) child.kill();
  console.log(JSON.stringify(result));
  process.exit(process.exitCode || 0);
}
