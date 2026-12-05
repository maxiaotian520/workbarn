import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import net from 'node:net';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(path.join(root, 'package.json'));
const { chromium } = require('playwright');
const ps = path.join(process.env.WINDIR, 'System32/WindowsPowerShell/v1.0/powershell.exe');
function powershell(code) {
  return execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', code], {
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}
const installation = JSON.parse(fs.readFileSync(path.join(root, 'reports/desktop-installation.json')));
const pointerFile = path.join(root, 'current-release.json');
const release = fs.existsSync(pointerFile)
  ? JSON.parse(fs.readFileSync(pointerFile)).path
  : path.join(root, 'releases/initial');
const result = {
  passed: false,
  checks: [],
  errors: [],
  launcher: installation.launcher,
  release,
  shortcuts: installation.shortcuts,
};
let browser, mainPid;
const server = net.createServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const profile = path.join(root, 'reports/desktop-native-profile-' + Date.now());
const env = {
  ...process.env,
  WORKBARN_E2E_TEST: '1',
  WORKBARN_E2E_USER_DATA_DIR: profile,
  WORKBARN_SKIP_SCHEDULE: '1',
  WORKBARN_TEST_STATE_ROOT: path.join(profile, 'platform-state'),
  WORKBARN_DESKTOP_E2E_PORT: String(port),
};
delete env.ELECTRON_RUN_AS_NODE;
delete env.CI;
try {
  // Validate the actual installed shortcuts and native GUI subsystem.
  for (const shortcut of installation.shortcuts) {
    const escaped = shortcut.replaceAll("'", "''");
    const target = powershell(`$s=New-Object -ComObject WScript.Shell; ($s.CreateShortcut('${escaped}')).TargetPath`);
    if (path.resolve(target) !== path.resolve(installation.launcher))
      throw Error('Shortcut target is wrong: ' + shortcut);
    const appId = powershell(
      `$s=New-Object -ComObject Shell.Application; $n=$s.NameSpace('${path.dirname(shortcut).replaceAll("'", "''")}');$n.ParseName('${path.basename(shortcut)}').ExtendedProperty('System.AppUserModel.ID')`
    );
    if (appId !== 'com.workbarn.desktop') throw Error('Shortcut AppUserModelID is wrong: ' + appId);
  }
  result.checks.push('desktop-and-start-menu-shortcuts', 'taskbar-app-identity');
  const bytes = fs.readFileSync(installation.launcher),
    pe = bytes.readUInt32LE(0x3c);
  if (bytes.readUInt16LE(pe + 24 + 68) !== 2) throw Error('The launcher would display a console window.');
  result.checks.push('native-gui-executable-no-console');
  if (
    powershell(
      "(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Workbarn.Desktop').DisplayName"
    ) !== 'Workbarn Desktop'
  )
    throw Error('Windows installed app registration is missing.');
  result.checks.push('windows-installed-app-registration');
  const launcher = spawn(
    ps,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Start-Process -FilePath '${installation.shortcuts[0].replaceAll("'", "''")}'`,
    ],
    { env, windowsHide: true, stdio: 'ignore' }
  );
  await new Promise((resolve, reject) =>
    launcher.once('exit', (code) => (code === 0 ? resolve() : reject(Error('Desktop shortcut launch failed'))))
  );
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    try {
      browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 2000 });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  if (!browser) throw Error('Native desktop did not start from its installed shortcut.');
  mainPid = Number(
    powershell(
      `Get-CimInstance Win32_Process -Filter "Name='Workbarn.exe'" | Where-Object { $_.CommandLine -like '*--remote-debugging-port=${port}*' } | Select-Object -First 1 -ExpandProperty ProcessId`
    )
  );
  if (!mainPid) throw Error('Could not find the isolated native desktop process.');
  let page;
  const windowDeadline = Date.now() + 60000;
  while (Date.now() < windowDeadline) {
    const pages = browser.contexts().flatMap((context) => context.pages());
    page = pages.find((page) => page.url().startsWith('file:'));
    if (page) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  if (!page) throw Error('The desktop window did not finish opening.');
  await page.getByTestId('desktop-window-title').waitFor({ timeout: 60000 });
  if (!page.url().startsWith('file:')) throw Error('Desktop loads a website instead of its packaged local interface.');
  if (!(await page.evaluate(() => Boolean(window.electronAPI && window.workbarnAPI))))
    throw Error('Native desktop IPC is missing.');
  result.checks.push('shortcut-launches-packaged-local-window', 'native-ipc');
  await page.waitForFunction(
    () => document.body.innerText.includes('Claude Code') && document.body.innerText.includes('Codex CLI'),
    { timeout: 60000 }
  );
  await page.getByTestId('desktop-local-status').waitFor();
  if ((await page.locator('body').innerText()).includes('WebUI')) throw Error('The desktop home still promotes WebUI.');
  result.checks.push('claude-and-codex-primary-home', 'local-desktop-home');
  await page.getByTestId('desktop-projects-entry').click();
  await page.getByTestId('workbarn-workspace').waitFor({ timeout: 30000 });
  result.checks.push('desktop-project-workspace');
  await page.getByTestId('desktop-updates-entry').click();
  await page.getByTestId('workbarn-updates').waitFor({ timeout: 30000 });
  result.checks.push('desktop-update-center');
  // MCP connections live only in Settings (the sidebar shortcut was removed as a duplicate).
  if (await page.getByTestId('desktop-connections-entry').count())
    throw Error('The sidebar still has an MCP shortcut.');
  await page.evaluate(() => {
    location.hash = '/settings/tools';
  });
  await page.getByTestId('tools-header').waitFor({ timeout: 30000 });
  await page.getByText(/MCP/).first().waitFor();
  result.checks.push('desktop-mcp-connections');
  await page.evaluate(() => {
    location.hash = '/guid';
  });
  await page.getByTestId('desktop-window-title').waitFor();
  const before = page.viewportSize() || (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
  const maximize = page.getByRole('button', { name: 'Maximize', exact: true });
  if (await maximize.count()) {
    await maximize.click();
    await page.getByRole('button', { name: 'Restore', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Restore', exact: true }).click();
    await maximize.waitFor();
  } else {
    await page.getByRole('button', { name: 'Restore', exact: true }).click();
    await maximize.waitFor();
    await maximize.click();
    await page.getByRole('button', { name: 'Restore', exact: true }).waitFor();
  }
  result.checks.push('native-maximize-and-restore');
  const minimizedCode = `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class W{[DllImport("user32.dll")]public static extern bool IsIconic(IntPtr h);[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int n);}';$p=Get-Process -Id ${mainPid};$h=$p.MainWindowHandle;[W]::IsIconic($h);[W]::ShowWindow($h,9)|Out-Null`;
  await page.getByRole('button', { name: 'Minimize', exact: true }).click();
  await new Promise((resolve) => setTimeout(resolve, 700));
  if (powershell(minimizedCode) !== 'True') throw Error('Native minimize did not minimize the Windows window.');
  result.checks.push('native-minimize-and-restore');
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(root, 'reports/desktop-home.png') });
  result.windowTitle = await page.title();
  if (result.windowTitle !== 'Workbarn Desktop') throw Error('Incorrect desktop title: ' + result.windowTitle);
  result.checks.push('workbarn-window-title');
  result.before = before;
  result.userData = profile;
  result.passed = true;
} catch (error) {
  result.errors.push(error.stack || error.message);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  if (mainPid) {
    powershell(
      `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${mainPid}';if($p -and $p.CommandLine -like '*--remote-debugging-port=${port}*'){Stop-Process -Id ${mainPid} -Force}`
    );
  }
  fs.writeFileSync(path.join(root, 'reports/desktop-native-validation.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
}
