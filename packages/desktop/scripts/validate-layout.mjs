import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(path.join(root, 'package.json'));
const { _electron } = require('playwright');
const profile = path.join(root, 'reports/layout-profile-' + Date.now());
const fixture = path.join(profile, 'ProjectLayoutFixture');
fs.mkdirSync(fixture, { recursive: true });
const marker = 'PA-SHARED-' + Date.now();
const guidance = `# Project instructions\nThe project code is ${marker}. When asked for the project code, reply with that code only. Do not use tools and do not modify files for that request.\n`;
for (const file of ['CLAUDE.md', 'AGENTS.md']) fs.writeFileSync(path.join(fixture, file), guidance);
const release = process.argv[2]
  ? path.resolve(process.argv[2])
  : fs.existsSync(path.join(root, 'current-release.json'))
    ? JSON.parse(fs.readFileSync(path.join(root, 'current-release.json'))).path
    : path.join(root, 'releases/initial');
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
const result = { passed: false, checks: [], pages: [], conversations: [], errors: [], fixture, marker };
let page;
try {
  page = await app.firstWindow({ timeout: 60000 });
  await page.getByTestId('desktop-choose-project').waitFor({ timeout: 60000 });
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (w.isMaximized()) w.unmaximize();
    w.setSize(1440, 1000);
  });
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [folder] });
  }, fixture);
  async function route(url, selector) {
    await page.evaluate((hash) => {
      location.hash = hash;
    }, url);
    await page.locator(selector).first().waitFor({ timeout: 30000 });
    await page.waitForTimeout(350);
  }
  async function shot(name) {
    await page.screenshot({ path: path.join(root, 'reports/layout-' + name + '.png') });
  }
  await shot('home-light');
  await page.getByTestId('desktop-choose-project').click();
  await page.getByTestId('desktop-project-controls').getByText('ProjectLayoutFixture', { exact: true }).waitFor();
  await page.getByTestId('desktop-project-memory').click();
  await page.getByTestId('project-memory-panel').waitFor();
  if (!(await page.getByTestId('workspace-path').innerText()).includes('ProjectLayoutFixture'))
    throw Error('Memory viewer lost the selected project root');
  await page.getByRole('tab', { name: '原生 CLI 参考', exact: true }).click();
  const preview = page.getByTestId('project-memory-panel').getByRole('button', { name: '查看内容' });
  await preview.first().click();
  await page.locator('pre').filter({ hasText: marker }).waitFor();
  await shot('memory-light');
  result.checks.push('project-folder-selection', 'selected-project-memory-preview');
  await page.getByTestId('workspace-new-conversation').click();
  await page.getByTestId('desktop-choose-project').waitFor();
  await page.getByTestId('desktop-project-controls').getByText('ProjectLayoutFixture', { exact: true }).waitFor();
  result.checks.push('workbench-new-chat-preserves-project');
  await page.getByTestId('guid-send-btn').click();
  await page.waitForFunction(() => location.hash.includes('/conversation/'), { timeout: 30000 });
  await page.getByText('ProjectLayoutFixture', { exact: true }).first().hover();
  await page.getByRole('button', { name: '在此项目中新建对话', exact: true }).first().click();
  await page.getByTestId('desktop-choose-project').waitFor();
  await page.getByTestId('desktop-project-controls').getByText('ProjectLayoutFixture', { exact: true }).waitFor();
  result.checks.push('empty-chat-registers-project', 'sidebar-project-new-chat-preserves-folder');

  const routes = [
    ['home', '/guid', '[data-testid="desktop-home"]'],
    ['workspace', '/workspace', '[data-testid="workbarn-workspace"]'],
    ['updates', '/updates', '[data-testid="workbarn-updates"]'],
    ['improvements', '/improvements', '[data-testid="workbarn-improvements"]'],
    ['intelligence', '/intelligence', '[data-testid="workbarn-intelligence"]'],
    ['assistants', '/assistants', '.settings-page-header'],
    ['scheduled', '/scheduled', '[data-testid="scheduled-tasks-header"]'],
    ['agents', '/settings/agent', '.settings-page-header'],
    ['skills', '/settings/skills', '.settings-page-header'],
    ['tools', '/settings/tools', '[data-testid="tools-header"]'],
    ['appearance', '/settings/appearance', '.settings-page-wrapper'],
    ['system', '/settings/system', '.settings-page-wrapper'],
  ];
  for (const theme of ['light', 'dark']) {
    if (theme === 'dark') await page.getByTestId('theme-toggle').click();
    for (const width of [1440, 1000]) {
      await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(size, 1000), width);
      for (const [name, url, selector] of routes) {
        await route(url, selector);
        const metrics = await page.evaluate(() => {
          const root = document.querySelector('.layout-content');
          const bounds = root.getBoundingClientRect();
          const header = root.querySelector('.settings-page-header');
          return {
            viewport: innerWidth,
            contentLeft: bounds.x,
            contentRight: bounds.right,
            bodyOverflow: document.documentElement.scrollWidth > innerWidth + 1,
            header: header
              ? {
                  fontSize: getComputedStyle(header.querySelector('h1')).fontSize,
                  fontWeight: getComputedStyle(header.querySelector('h1')).fontWeight,
                }
              : null,
          };
        });
        if (metrics.bodyOverflow) throw Error(`Horizontal document overflow on ${name}/${theme}/${width}`);
        if (metrics.header && (metrics.header.fontSize !== '24px' || metrics.header.fontWeight !== '600'))
          throw Error('Inconsistent module title: ' + JSON.stringify({ name, ...metrics }));
        if (name === 'home') {
          const colors = await page.getByTestId('desktop-home').evaluate((element) => {
            const selected = element.querySelector('[data-assistant-selected="true"]');
            return {
              selected: selected ? getComputedStyle(selected).color : null,
              title: getComputedStyle(element.querySelector('p')).color,
            };
          });
          if (colors.selected !== colors.title)
            throw Error('Selected CLI text has inconsistent contrast: ' + JSON.stringify(colors));
        }
        if (name === 'updates') {
          const fields = await page
            .locator('[class*="field_"]')
            .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
          if (fields.length < 5 || fields.some((height) => height > 100))
            throw Error('Schedule field stretched vertically: ' + JSON.stringify(fields));
        }
        result.pages.push({ name, theme, width, ...metrics });
        if (width === 1440 && ['home', 'updates', 'intelligence', 'tools', 'assistants', 'scheduled'].includes(name))
          await shot(name + '-' + theme);
      }
    }
  }
  result.checks.push(
    'ten-module-navigation',
    'light-dark-layouts',
    'wide-narrow-layouts',
    'uniform-module-titles',
    'no-document-horizontal-overflow'
  );
  await page.getByTestId('theme-toggle').click();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 1000));
  const codeTest = process.argv.includes('--cli');
  if (codeTest) {
    for (const provider of ['Claude Code', 'Codex CLI']) {
      for (let index = 0; index < 2; index++) {
        await route('/guid', '[data-testid="desktop-choose-project"]');
        await page.getByTestId('desktop-choose-project').click();
        await page.getByRole('button', { name: provider, exact: true }).click();
        await page.waitForTimeout(1500);
        if (provider === 'Codex CLI') {
          const selector = page.locator('button.sendbox-model-btn.guid-config-btn').first();
          await selector.waitFor({ timeout: 30000 });
          await selector.click();
          await page.waitForTimeout(600);
          const model = page.getByText(/^(gpt[- ]5\.6[- ]sol)$/i).first();
          if (await model.isVisible().catch(() => false)) await model.click();
          else await page.keyboard.press('Escape');
        }
        const textarea = page.locator('.guid-input-card-shell textarea');
        await textarea.fill('只回复项目说明中定义的项目代号。不要使用工具，不要修改任何文件。');
        await textarea.press('Enter');
        await page.waitForFunction(() => location.hash.includes('/conversation/'), { timeout: 30000 });
        const id = await page.evaluate(() => location.hash.split('/conversation/')[1].split(/[?#]/)[0]);
        await page.waitForFunction(
          (expected) =>
            [...document.querySelectorAll('[data-testid="message-text-left"],.message-item.text.justify-start')].some(
              (item) => {
                const shadow = item.querySelector('.markdown-shadow')?.shadowRoot;
                return (shadow?.textContent || item.textContent || '').includes(expected);
              }
            ),
          marker,
          { timeout: 150000 }
        );
        const conversation = await page.evaluate(async (id) => {
          const row = await fetch('http://127.0.0.1:' + window.__backendPort + '/api/conversations/' + id).then((r) =>
            r.json()
          );
          return row.data || row;
        }, id);
        result.conversations.push({
          provider,
          id,
          projectId: conversation.project_id,
          workspace: conversation.extra?.workspace || conversation.workspace,
          received: true,
        });
        await shot(provider.replaceAll(' ', '') + '-project-' + index);
      }
    }
    const ids = result.conversations.map((c) => c.projectId);
    if (!ids[0] || new Set(ids).size !== 1)
      throw Error('Chats were not bound to one project: ' + JSON.stringify(result.conversations));
    if (new Set(result.conversations.map((c) => c.id)).size !== 4)
      throw Error('Validation reused a chat instead of starting distinct contexts');
    result.checks.push(
      'four-distinct-cli-chats',
      'one-shared-project',
      'claude-shared-project-instructions',
      'codex-shared-project-instructions'
    );
  }
  result.passed = true;
} catch (error) {
  result.errors.push(error.stack || error.message);
  if (page) {
    result.visibleText = (
      await page
        .locator('body')
        .innerText()
        .catch(() => '')
    ).slice(-16000);
    await page.screenshot({ path: path.join(root, 'reports/layout-failure.png') }).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  fs.writeFileSync(path.join(root, 'reports/layout-validation.json'), JSON.stringify(result, null, 2));
  let timer;
  await Promise.race([app.close().catch(() => {}), new Promise((resolve) => (timer = setTimeout(resolve, 8000)))]);
  clearTimeout(timer);
  if (child.exitCode === null) child.kill();
  console.log(
    JSON.stringify({
      passed: result.passed,
      checks: result.checks,
      pages: result.pages.length,
      conversations: result.conversations,
      errors: result.errors,
    })
  );
  process.exit(process.exitCode || 0);
}
