// Takes the README screenshots from a built release, with an empty throw-away profile (no personal data).
//
// KEEP: rerun after the interface changes.
//
//   node tools/docs/capture-screenshots.mjs [release folder] [--lang en-US,zh-CN] [--only home,fleet] [--theme dark|light]
//
// Images go to docs/images/<language>/<name>.png. The profile lives in .build-cache/screenshot-profile and is
// removed at the end. The app is started in its test mode, so it does not start the fleet server, the schedule
// or the update check.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(root, 'package.json'));
const { _electron } = require('playwright');

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const release = path.resolve(args[0] && !args[0].startsWith('--') ? args[0] : path.join(root, 'releases/initial'));
const languages = option('--lang', 'en-US,zh-CN').split(',');
const only = option('--only', '').split(',').filter(Boolean);
/** 'dark' (default, matches the README banner) or 'light'. */
const theme = option('--theme', 'dark');

/** name, route, and how long to let the page settle (ms). */
const PAGES = [
  ['home', '/guid', 5000],
  ['fleet', '/fleet', 2500],
  ['inbox', '/inbox', 2500],
  ['scheduled', '/scheduled', 2000],
  ['mcp', '/settings/tools', 9000],
  ['agents', '/settings/agent', 2500],
  ['improve', '/improvements', 3000],
];

/** How each language is written in the language selector of the settings page. */
const LANGUAGE_NAMES = { 'en-US': 'English', 'zh-CN': '简体中文' };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

for (const language of languages) {
  const profile = path.join(root, '.build-cache/screenshot-profile', language);
  fs.rmSync(profile, { recursive: true, force: true });
  fs.mkdirSync(profile, { recursive: true });
  const out = path.join(root, 'docs/images', language);
  fs.mkdirSync(out, { recursive: true });
  const env = {
    ...process.env,
    WORKBARN_PROJECT_ROOT: root,
    WORKBARN_APP_DATA_DIR: profile,
    WORKBARN_E2E_TEST: '1',
    WORKBARN_E2E_USER_DATA_DIR: profile,
    WORKBARN_TEST_STATE_ROOT: path.join(profile, 'state'),
    WORKBARN_SKIP_SCHEDULE: '1',
    WORKBARN_DISABLE_AUTO_UPDATE: '1',
    // Empty CLI homes: the connections page lists what Claude Code and Codex have set up, which is personal.
    CLAUDE_CONFIG_DIR: path.join(profile, 'claude-home'),
    CODEX_HOME: path.join(profile, 'codex-home'),
  };
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  fs.mkdirSync(env.CODEX_HOME, { recursive: true });
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({
    executablePath: path.join(release, 'Workbarn.exe'),
    env,
    timeout: 60000,
  });
  const child = app.process();
  try {
    const page = await app.firstWindow({ timeout: 60000 });
    await page.waitForFunction(() => document.body.innerText.length > 200, { timeout: 60000 });
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((item) => !item.isDestroyed() && item.isVisible());
      if (win) {
        win.unmaximize();
        win.setContentSize(1440, 900);
        win.center();
      }
    });
    await wait(1500);
    // The desktop app starts in zh-CN unless a language was saved, so pick the language in the settings page.
    await page.evaluate(() => {
      location.hash = '/settings/system';
    });
    const names = Object.values(LANGUAGE_NAMES);
    const select = page
      .locator('.arco-select')
      .filter({ hasText: new RegExp('^(' + names.join('|') + ')$') })
      .first();
    await select.waitFor({ timeout: 20000 });
    if ((await select.innerText()).trim() !== LANGUAGE_NAMES[language]) {
      await select.click();
      await page.locator('.arco-select-option', { hasText: LANGUAGE_NAMES[language] }).first().click();
      await wait(2000);
    }
    // A fresh profile starts in the light theme; pick the requested one in the appearance page.
    if (theme !== 'light') {
      await page.evaluate(() => {
        location.hash = '/settings/appearance';
      });
      const card = page.locator(`[data-testid="theme-card-${theme}"]`).first();
      await card.waitFor({ timeout: 20000 });
      await card.click();
      await page.waitForFunction((wanted) => document.documentElement.getAttribute('data-theme') === wanted, theme, {
        timeout: 10000,
      });
      await wait(1000);
    }
    for (const [name, route, settle] of PAGES) {
      if (only.length && !only.includes(name)) continue;
      await page.evaluate((target) => {
        location.hash = target;
      }, route);
      await wait(settle);
      await page.screenshot({ path: path.join(out, name + '.png') });
      console.log(language, name, 'ok');
    }
  } finally {
    await Promise.race([app.close().catch(() => {}), wait(8000)]);
    if (child.exitCode === null) child.kill();
    await wait(1500);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}
fs.rmSync(path.join(root, '.build-cache/screenshot-profile'), { recursive: true, force: true });
