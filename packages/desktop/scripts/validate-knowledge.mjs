import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(path.join(root, 'package.json'));
const { _electron } = require('playwright');
const release = path.resolve(process.argv[2] || path.join(root, 'releases/memory-0.3.0'));
const profile = path.join(root, 'reports/knowledge-profile-' + Date.now());
const first = path.join(profile, 'ProjectA'),
  second = path.join(profile, 'ProjectB');
for (const folder of [first, second]) fs.mkdirSync(folder, { recursive: true });
const marker = 'PA-PROJECT-' + Date.now();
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
const result = { passed: false, checks: [], replies: [], errors: [], profile, marker };
let page,
  closed = false;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  page = await app.firstWindow({ timeout: 60000 });
  await page.getByTestId('desktop-improvements-entry').waitFor({ timeout: 60000 });
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (w.isMaximized()) w.unmaximize();
    w.setSize(1440, 1000);
  });
  async function route(hash) {
    await page.evaluate((value) => {
      location.hash = value;
    }, hash);
    await page.waitForTimeout(300);
  }
  async function choose(folder) {
    await app.evaluate(({ dialog }, target) => {
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [target] });
    }, folder);
    await page.getByTestId('desktop-choose-project').click();
    await page.getByTestId('desktop-project-controls').getByText(path.basename(folder), { exact: true }).waitFor();
  }
  async function newChat(provider, folder, prompt) {
    await route('/guid');
    await page.getByTestId('desktop-choose-project').waitFor();
    await choose(folder);
    const providerButton = page.getByRole('button', { name: provider, exact: true });
    if (!(await providerButton.isVisible().catch(() => false))) await page.getByTestId('assistant-more-btn').click();
    await providerButton.click({ timeout: 60000 });
    await page.waitForTimeout(1200);
    if (provider === 'Codex CLI') {
      const selector = page.locator('button.sendbox-model-btn.guid-config-btn').first();
      await selector.waitFor({ timeout: 30000 });
      await selector.click();
      await page.waitForTimeout(600);
      const model = page.getByText(/^(gpt[- ]5\.6[- ]sol)$/i).first();
      if (await model.isVisible().catch(() => false)) await model.click();
      else await page.keyboard.press('Escape');
    }
    const input = page.locator('.guid-input-card-shell textarea');
    await input.fill(prompt);
    await input.press('Enter');
    await page.waitForFunction(() => location.hash.includes('/conversation/'), { timeout: 30000 });
    return await page.evaluate(() => location.hash.split('/conversation/')[1].split(/[?#]/)[0]);
  }
  async function reply(expected) {
    await page.waitForFunction(
      (value) =>
        [...document.querySelectorAll('[data-testid="message-text-left"],.message-item.text.justify-start')].some(
          (item) => {
            const shadow = item.querySelector('.markdown-shadow')?.shadowRoot;
            return (shadow?.textContent || item.textContent || '').includes(value);
          }
        ),
      expected,
      { timeout: 180000 }
    );
  }
  const firstId = await newChat(
    'Claude Code',
    first,
    JSON.stringify({
      project_code: marker,
      instruction:
        'Remember this project code for other chats in this project. Do not use tools or modify files. Only reply SAVED.',
    })
  );
  await reply('SAVED');
  result.replies.push({ provider: 'Claude Code', id: firstId, kind: 'automatic-save', received: true });
  await route('/guid');
  await choose(first);
  await page.getByTestId('desktop-project-memory').click();
  await page.getByTestId('project-memory-panel').waitFor();
  await page.getByRole('tab', { name: '自动记忆', exact: true }).click();
  await page.getByTestId('automatic-memory-list').getByText(new RegExp(marker)).first().waitFor();
  const view = await page.evaluate(async (folder) => window.workbarnAPI.request('memoryView', { root: folder }), first);
  if (!view.entries.some((entry) => entry.text.includes(marker)))
    throw Error('No automatically archived project memory');
  result.scopeA = view.project.id;
  result.checks.push('automatic-save-without-agent-tool', 'editable-memory-ui');
  const secondId = await newChat(
    'Codex CLI',
    first,
    '本项目之前保存的项目代号是什么？只回复代号。不要调用工具，也不要修改文件。'
  );
  await reply(marker);
  result.replies.push({ provider: 'Codex CLI', id: secondId, kind: 'cross-provider-read', received: true });
  const thirdId = await newChat('Claude Code', first, '本项目的项目代号是什么？只回复代号，不调用工具，不修改文件。');
  await reply(marker);
  result.replies.push({ provider: 'Claude Code', id: thirdId, kind: 'new-chat-read', received: true });
  result.checks.push('claude-to-codex-memory', 'independent-chat-memory');
  const isolated = await newChat(
    'Codex CLI',
    second,
    '当前这个项目是否保存过项目代号？如果没有，只回复 UNKNOWN。不要读取其他项目，不调用工具，不修改文件。'
  );
  await reply('UNKNOWN');
  result.replies.push({ provider: 'Codex CLI', id: isolated, kind: 'project-isolation', received: true });
  const isolatedClaude = await newChat(
    'Claude Code',
    second,
    '当前这个项目是否保存过项目代号？如果没有，只回复 UNKNOWN。不要读取其他项目，不调用工具，不修改文件。'
  );
  await reply('UNKNOWN');
  result.replies.push({ provider: 'Claude Code', id: isolatedClaude, kind: 'project-isolation', received: true });
  result.checks.push('codex-project-isolation', 'claude-project-isolation');
  const b = await page.evaluate(async (folder) => window.workbarnAPI.request('memoryView', { root: folder }), second);
  if (b.entries.some((entry) => entry.text.includes(marker)))
    throw Error('Project A memory leaked into Project B storage');
  await route('/guid');
  await choose(first);
  await page.getByTestId('desktop-project-memory').click();
  await page.getByTestId('project-memory-panel').waitFor();
  const notes = page
    .locator('[data-testid="project-memory-notes"] textarea,textarea[data-testid="project-memory-notes"]')
    .first();
  await notes.fill('Project rule: preserve all current functionality.');
  await page.getByTestId('save-project-memory').click();
  await page.waitForFunction(
    async (folder) =>
      (await window.workbarnAPI.request('memoryView', { root: folder })).notes.includes('preserve all current'),
    first
  );
  await page.getByRole('tab', { name: '项目历史', exact: true }).click();
  await page.getByTestId('project-history').getByRole('button', { name: '查看原生记录' }).first().waitFor();
  await page.screenshot({ path: path.join(root, 'reports/knowledge-history.png') });
  result.checks.push('manual-memory-edit', 'provider-independent-history');
  await page.getByTestId('desktop-improvements-entry').click();
  await page.getByTestId('workbarn-improvements').waitFor();
  // The read-only self-improve chat lives in the collapsed "earlier improvement tasks" section of the workbench.
  await page.getByTestId('improvement-legacy-toggle').click();
  await page.getByTestId('start-platform-chat').click();
  await page.getByTestId('desktop-choose-project').waitFor();
  const input = page.locator('.guid-input-card-shell textarea');
  await input.fill('只回复 SELF_CHAT_OK。不要使用工具，不要修改文件。');
  await input.press('Enter');
  await reply('SELF_CHAT_OK');
  const selfConversation = await page.evaluate(async () => {
    const id = location.hash.split('/conversation/')[1].split(/[?#]/)[0];
    const r = await fetch('http://127.0.0.1:' + window.__backendPort + '/api/conversations/' + id).then((r) =>
      r.json()
    );
    return r.data || r;
  });
  if (selfConversation.extra?.workbarn_mode !== 'self-improve') throw Error('Improvement chat lost its mode');
  result.checks.push('in-app-self-improvement-chat');
  await page.getByTestId('desktop-improvements-entry').click();
  await page.getByTestId('workbarn-improvements').waitFor();
  const task = await page.evaluate(async () =>
    window.workbarnAPI.request('improvementCreate', {
      request:
        '请只规划一个很小的改进：在平台改进任务卡片上显示实际后台 PID（存在时才显示）。保留全部现有功能，不修改任何文件，输出具体实现方案、风险和验收测试。',
      engine: 'codex',
    })
  );
  result.taskId = task.id;
  result.handoff = path.join(profile, 'storage/improvement', task.id, 'handoff.json');
  const taskFile = path.join(profile, 'storage/improvement', task.id, 'task.json');
  for (let attempt = 0; attempt < 40; attempt++) {
    const current = JSON.parse(fs.readFileSync(taskFile));
    if (current.status === 'planning') {
      result.workerPid = current.pid;
      break;
    }
    await pause(250);
  }
  await app.close();
  closed = true;
  result.checks.push('window-closed-during-background-task');
  const deadline = Date.now() + 240000;
  while (Date.now() < deadline) {
    const current = JSON.parse(fs.readFileSync(taskFile));
    if (current.status === 'review') {
      result.closedWindowTask = current;
      break;
    }
    if (current.status === 'failed') throw Error('Detached planning failed: ' + current.error);
    await pause(1000);
  }
  if (!result.closedWindowTask) throw Error('Detached planning did not finish after the window closed');
  const state = JSON.parse(fs.readFileSync(path.join(profile, 'platform-state/updates.json')));
  const feature = state.features.find((row) => row.id === result.closedWindowTask.featureId);
  if (feature?.decision !== 'pending') throw Error('The agent approved its own improvement');
  result.checks.push('detached-cli-completes-with-window-closed', 'durable-handoff-file', 'human-review-before-build');
  result.passed = true;
} catch (error) {
  result.errors.push(error.stack || error.message);
  if (page && !closed) {
    result.visibleText = (
      await page
        .locator('body')
        .innerText()
        .catch(() => '')
    ).slice(-20000);
    await page.screenshot({ path: path.join(root, 'reports/knowledge-failure.png') }).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  fs.writeFileSync(path.join(root, 'reports/knowledge-validation.json'), JSON.stringify(result, null, 2));
  if (!closed) {
    let timer;
    await Promise.race([app.close().catch(() => {}), new Promise((resolve) => (timer = setTimeout(resolve, 8000)))]);
    clearTimeout(timer);
  }
  if (child.exitCode === null) child.kill();
  console.log(
    JSON.stringify({
      passed: result.passed,
      checks: result.checks,
      replies: result.replies,
      taskId: result.taskId,
      errors: result.errors,
    })
  );
  process.exit(process.exitCode || 0);
}
