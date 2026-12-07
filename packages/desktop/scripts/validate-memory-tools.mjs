import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(path.join(root, 'package.json'));
// Usage: node validate-memory-tools.mjs [release] [--tools-only] [--source]
//   --tools-only  only the tool-list check below (no Workbarn window);
//   --source      check the memory worker built from this checkout instead of the release's copy.
const flags = new Set(process.argv.slice(2).filter((arg) => arg.startsWith('--')));
const positional = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const release = path.resolve(positional[0] || path.join(root, 'releases/memory-0.3.0'));

/** Sends initialize + tools/list to a memory MCP worker and returns the tool list. */
function listTools(node, worker, scratch, caller) {
  return new Promise((resolve, reject) => {
    const args = [worker, '--mcp', '--root', scratch, '--data', scratch, '--scope', 'mail', '--engine', 'codex'];
    const child = spawn(node, [...args, ...(caller ? ['--caller', caller] : []), '--state', scratch], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', WORKBARN_E2E_TEST: '1' },
      windowsHide: true,
    });
    let buffer = '';
    let errors = '';
    let tools = null;
    const timer = setTimeout(() => child.kill(), 60000);
    child.stderr.on('data', (chunk) => (errors += chunk));
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const NL = String.fromCharCode(10);
      for (const line of buffer.split(NL).slice(0, -1)) {
        const message = JSON.parse(line);
        if (message.id !== 2) continue;
        tools = message.result.tools;
        // End of input: the worker closes its memory database and exits by itself.
        child.stdin.end();
      }
      buffer = buffer.slice(buffer.lastIndexOf(NL) + 1);
    });
    child.on('error', reject);
    child.on('close', () => {
      clearTimeout(timer);
      if (tools) resolve(tools);
      else reject(new Error('The memory worker did not answer tools/list: ' + errors.slice(-1000)));
    });
    const send = (message) => child.stdin.write(JSON.stringify(message) + String.fromCharCode(10));
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  });
}

/** Auto agent phase 2: the dispatcher tools are listed (with their schema) only for a server that knows its caller. */
async function checkAutoTools() {
  const scratch = fs.mkdtempSync(path.join(root, 'reports', 'memory-tools-list-'));
  const result = { passed: false, worker: '', errors: [] };
  try {
    let worker = path.join(release, 'resources', 'workbarn', 'knowledge-worker.cjs');
    if (flags.has('--source')) {
      worker = path.join(scratch, 'knowledge-worker.cjs');
      const build = spawnSync(
        'bun',
        [
          'x',
          'esbuild',
          'packages/desktop/src/process/services/workbarn/memory/worker.ts',
          '--bundle',
          '--platform=node',
          '--format=cjs',
          '--target=node22',
          '--external:better-sqlite3',
          '--outfile=' + worker,
          '--tsconfig=tsconfig.json',
          '--log-level=warning',
        ],
        { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' }
      );
      if (build.status !== 0) throw Error('Building the memory worker failed: ' + build.stderr);
    }
    result.worker = worker;
    const node = fs.existsSync(path.join(root, 'runtime', 'node.exe'))
      ? path.join(root, 'runtime', 'node.exe')
      : process.execPath;
    const withCaller = await listTools(node, worker, scratch, 'conv-validate');
    const names = withCaller.map((tool) => tool.name);
    const expected = ['auto_dispatch', 'auto_status', 'auto_wait', 'auto_result', 'auto_merge', 'auto_cancel'];
    const missing = expected.filter((name) => !names.includes(name));
    if (missing.length) throw Error('Missing dispatcher tools: ' + missing.join(', '));
    const dispatch = withCaller.find((tool) => tool.name === 'auto_dispatch').inputSchema;
    for (const field of ['title', 'brand', 'model', 'prompt', 'kind'])
      if (!dispatch.required.includes(field)) throw Error('auto_dispatch does not require ' + field);
    if (String(dispatch.properties.brand.enum) !== 'claude,codex') throw Error('auto_dispatch brand enum is wrong');
    if (!names.includes('memory_search') || !names.includes('plan_update')) throw Error('Memory tools are missing');
    const withoutCaller = (await listTools(node, worker, scratch, '')).map((tool) => tool.name);
    if (withoutCaller.some((name) => name.startsWith('auto_')))
      throw Error('A server without --caller must not list the dispatcher tools');
    result.tools = names.length;
    result.passed = true;
  } catch (error) {
    result.errors.push(error.stack || error.message);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return result;
}

const toolList = await checkAutoTools();
console.log(JSON.stringify({ toolList }));
if (flags.has('--tools-only')) process.exit(toolList.passed ? 0 : 1);
if (!toolList.passed) {
  fs.writeFileSync(
    path.join(root, 'reports/memory-tools-validation.json'),
    JSON.stringify({ passed: false, toolList }, null, 2)
  );
  process.exit(1);
}
const { _electron } = require('playwright');
const profile = path.join(root, 'reports/memory-tools-profile-' + Date.now());
fs.mkdirSync(profile, { recursive: true });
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
const result = { passed: false, profile, checks: [], errors: [] };
let page;
try {
  page = await app.firstWindow({ timeout: 60000 });
  await page.getByTestId('desktop-improvements-entry').waitFor({ timeout: 60000 });
  for (const engine of ['codex', 'claude']) {
    await page.getByTestId('desktop-improvements-entry').click();
    await page.getByTestId('workbarn-improvements').waitFor();
    await page.waitForTimeout(800);
    // The read-only self-improve chat lives in the collapsed "earlier improvement tasks" section of the workbench.
    if (
      !(await page
        .getByTestId('workbarn-improvements-legacy')
        .isVisible()
        .catch(() => false))
    )
      await page.getByTestId('improvement-legacy-toggle').click();
    await page.getByTestId('workbarn-improvements-legacy').waitFor();
    if (engine === 'claude') {
      await page.locator('[data-testid="workbarn-improvements-legacy"] .arco-select').first().click();
      await page.locator('.arco-select-option').filter({ hasText: 'Claude Code' }).click();
    }
    await page.getByTestId('start-platform-chat').click();
    await page.getByTestId('desktop-choose-project').waitFor();
    if (engine === 'codex') {
      await page.waitForTimeout(1000);
      await page.locator('button.sendbox-model-btn.guid-config-btn').first().click();
      await page.waitForTimeout(600);
      const model = page.getByText(/^(gpt[- ]5\.6[- ]sol)$/i).first();
      if (await model.isVisible().catch(() => false)) await model.click();
      else await page.keyboard.press('Escape');
    }
    const marker = 'PA-TOOLS-' + engine + '-' + Date.now();
    const prompt =
      'This is an isolated acceptance test. Use only the workbarn_project_memory MCP tools. First call memory_remember with title and text "' +
      marker +
      '". Then call platform_propose_change with request and title "' +
      marker +
      '", plan "Add optional local task search while preserving existing UI", risks [], replaces [], tests ["Existing task cards remain visible"]. Do not read files, run commands, edit code, approve anything, or build. This only saves a fact and a pending proposal. If a tool fails, report its exact error. Reply TOOLS_OK when both calls succeed.';
    const input = page.locator('.guid-input-card-shell textarea');
    await input.fill(prompt);
    await input.press('Enter');
    const deadline = Date.now() + 180000;
    let task;
    while (Date.now() < deadline) {
      const tasks = await page.evaluate(() => window.workbarnAPI.request('improvementList'));
      task = tasks.find((item) => item.request === marker);
      if (task) break;
      for (const card of await page
        .locator('[data-testid="message-permission-card"],[data-testid="message-acp-permission-card"]')
        .all()) {
        const allow = card.getByRole('button', { name: 'Allow', exact: true });
        if (!(await allow.isVisible().catch(() => false))) continue;
        const text = await card.innerText();
        const scopedTool =
          text.includes('Allow the workbarn_project_memory MCP server') ||
          text.includes('mcp__workbarn_project_memory__memory_remember') ||
          text.includes('mcp__workbarn_project_memory__platform_propose_change');
        const scopedPlan =
          text.includes('ExitPlanMode') &&
          text.includes(marker) &&
          text.includes('memory_remember') &&
          text.includes('platform_propose_change');
        if (!scopedTool && !scopedPlan) throw Error('An unexpected tool requested approval: ' + text.slice(0, 500));
        await allow.click();
      }
      await page.waitForTimeout(1000);
    }
    if (!task) throw Error(engine + ' did not submit its MCP proposal');
    if (task.engine !== engine) throw Error('Proposal lost its selected CLI: ' + task.engine + ' instead of ' + engine);
    const view = await page.evaluate((folder) => window.workbarnAPI.request('memoryView', { root: folder }), root);
    if (!view.entries.some((entry) => entry.title === marker && entry.kind === 'fact'))
      throw Error('The MCP memory fact was not persisted');
    const state = JSON.parse(fs.readFileSync(path.join(profile, 'platform-state/updates.json')));
    if (state.features.find((feature) => feature.id === task.featureId)?.decision !== 'pending')
      throw Error('MCP proposal was not pending review');
    result.checks.push({ engine, marker, taskId: task.id, remembered: true, proposed: true, decision: 'pending' });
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
    ).slice(-18000);
    await page.screenshot({ path: path.join(root, 'reports/memory-tools-failure.png') }).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  fs.writeFileSync(path.join(root, 'reports/memory-tools-validation.json'), JSON.stringify(result, null, 2));
  await app.close().catch(() => {});
  console.log(JSON.stringify(result));
  process.exit(process.exitCode || 0);
}
