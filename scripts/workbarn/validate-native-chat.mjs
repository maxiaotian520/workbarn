import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(root, 'package.json'));
const { _electron } = require('playwright');
const release = path.resolve(process.argv[2] || path.join(root, 'releases/initial'));
if (!release.startsWith(path.join(root, 'releases') + path.sep)) throw Error('Invalid native validation release');
const profile = path.join(root, 'reports/native-chat-auto-' + Date.now());
const env = {
  ...process.env,
  WORKBARN_PROJECT_ROOT: root,
  WORKBARN_APP_DATA_DIR: profile,
  WORKBARN_E2E_TEST: '1',
  WORKBARN_E2E_USER_DATA_DIR: profile,
  WORKBARN_TEST_STATE_ROOT: path.join(root, 'reports/native-chat-state'),
  WORKBARN_SKIP_SCHEDULE: '1',
  WORKBARN_DISABLE_AUTO_UPDATE: '1',
};
delete env.ELECTRON_RUN_AS_NODE;
delete env.CI;
// The test profile runs Claude Code with the user's own ~/.claude. On a computer where only Workbarn's folder is signed in
// that one answers "Not logged in", so use Workbarn's; clean-test-traces.mjs removes the session from either.
const signedIn = (folder) => fs.existsSync(path.join(folder, '.credentials.json'));
const ownClaude = path.join(root, 'data/cli-home/claude');
if (!env.CLAUDE_CONFIG_DIR && !signedIn(path.join(os.homedir(), '.claude')) && signedIn(ownClaude))
  env.CLAUDE_CONFIG_DIR = ownClaude;
const app = await _electron.launch({ executablePath: path.join(release, 'Workbarn.exe'), env, timeout: 60000 });
const child = app.process();
const result = { passed: false, replies: [], errors: [] };
try {
  const page = await app.firstWindow({ timeout: 60000 });
  await page.waitForFunction(() => document.body.innerText.length > 200, { timeout: 60000 });
  // The override must point at this platform's own launcher, wherever the platform folder lives.
  const runtimeFolder = path.join(root, 'runtime').replaceAll('\\', '/').toLowerCase() + '/';
  result.nativeOverride = await page.evaluate(async (runtime) => {
    const base = 'http://127.0.0.1:' + window.__backendPort;
    for (let attempt = 0; attempt < 100; attempt++) {
      const catalog = await fetch(base + '/api/agents/management').then((response) => response.json());
      const rows = catalog.data || catalog;
      const codex = rows.find((agent) => String(agent.name).includes('Codex'));
      if (codex) {
        const response = await fetch(base + '/api/agents/' + encodeURIComponent(codex.id) + '/overrides').then(
          (response) => response.json()
        );
        const config = response.data || response;
        const command = (config.command_override || '').replaceAll('\\', '/').toLowerCase();
        if (command.startsWith(runtime) && /^codex(?:-memory)?\.exe$/.test(command.slice(runtime.length)))
          return { id: codex.id, automatic: true };
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw Error('Automatic native CLI setup did not complete.');
  }, runtimeFolder);
  for (const [provider, marker] of [
    ['Claude Code', 'Workbarn-Claude-OK'],
    ['Codex CLI', 'Workbarn-Codex-OK'],
  ]) {
    await page.evaluate(() => {
      location.hash = '/guid';
    });
    await page.getByRole('button', { name: provider, exact: true }).click();
    await page.waitForTimeout(1500);
    if (provider === 'Codex CLI') {
      const selector = page.locator('button.sendbox-model-btn.guid-config-btn').first();
      await selector.waitFor({ state: 'visible', timeout: 30000 });
      await selector.click();
      await page.waitForTimeout(1000);
      const model = page.getByText(/^(gpt[- ]5\.6[- ]sol)$/i).first();
      result.availableModels = (await page.locator('body').innerText()).slice(-14000);
      if (await model.isVisible().catch(() => false)) await model.click();
      else await page.keyboard.press('Escape');
    }
    const textarea = page.locator('.guid-input-card-shell textarea');
    await textarea.fill('不要调用工具，也不要修改任何文件。请只回复这个校验码：' + marker);
    await textarea.press('Enter');
    await page.waitForFunction(() => location.hash.includes('/conversation/'), { timeout: 30000 });
    await page.waitForFunction(
      (expected) => {
        const items = document.querySelectorAll('[data-testid="message-text-left"],.message-item.text.justify-start');
        return [...items].some((item) => {
          const shadow = item.querySelector('.markdown-shadow')?.shadowRoot;
          return (shadow?.textContent || item.textContent || '').includes(expected);
        });
      },
      marker,
      { timeout: 150000 }
    );
    result.replies.push({ provider, marker, received: true });
    await page.screenshot({ path: path.join(root, 'reports/native-' + provider.replaceAll(' ', '') + '.png') });
  }
  result.passed = true;
} catch (error) {
  result.errors.push(error.stack || error.message);
  const window = app.windows().at(-1);
  result.visibleText = await window
    .locator('body')
    .innerText()
    .catch(() => '');
  await window.screenshot({ path: path.join(root, 'reports/native-chat-failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  fs.writeFileSync(path.join(root, 'reports/native-chat-validation.json'), JSON.stringify(result, null, 2));
  let timer;
  await Promise.race([
    app.close().catch(() => {}),
    new Promise((resolve) => {
      timer = setTimeout(resolve, 8000);
    }),
  ]);
  clearTimeout(timer);
  if (child.exitCode === null) child.kill();
  // Leave no test traces: this run's throw-away profile and test state, and the CLI sessions it started.
  try {
    const { cleanTestTraces } = await import('./clean-test-traces.mjs');
    cleanTestTraces({
      tokens: [path.basename(profile)],
      profiles: [profile, path.join(root, 'reports/native-chat-state')],
    });
  } catch (error) {
    console.log('test trace cleanup skipped: ' + error.message);
  }
  console.log(JSON.stringify(result));
  process.exit(process.exitCode || 0);
}
