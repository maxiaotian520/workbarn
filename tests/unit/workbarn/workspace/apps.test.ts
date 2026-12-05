import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import { AppsService } from '@/process/services/workbarn/workspace/AppsService';
import { appBounds, appLaunch, appNavigation, localAppUrl } from '@/process/services/workbarn/workspace/policy';
import { formatLaunchArgs, parseLaunchArgs } from '@/common/platformTypes';

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
function fixture(): { store: MemoryStore; service: AppsService; workspace: string } {
  const root = fs.mkdtempSync(path.join(process.cwd(), 'reports/apps-unit-'));
  const workspace = path.join(root, 'sources');
  fs.mkdirSync(workspace);
  const store = new MemoryStore(root);
  stores.push(store);
  return { store, service: new AppsService(store), workspace };
}
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}
describe('local app integration', () => {
  it('creates one isolated project and persists integration without modifying source', async () => {
    const { store, service, workspace } = fixture();
    fs.writeFileSync(path.join(workspace, 'source.txt'), 'ORIGINAL');
    const app = await service.install({ name: 'Test', workspace, url: 'http://127.0.0.1:8787/lab' }, (value) => value);
    expect(store.project(app.projectId)).toMatchObject({ workspace, sidebar: true });
    expect(new AppsService(store).get(app.id).url).toBe('http://127.0.0.1:8787/lab');
    expect(fs.readFileSync(path.join(workspace, 'source.txt'), 'utf8')).toBe('ORIGINAL');
  });
  it('deduplicates the same application and keeps trusted launch settings when editing', async () => {
    const { service, workspace } = fixture();
    const app = await service.install({ name: 'Test', workspace, url: 'http://127.0.0.1:8787/lab' }, (value) => value);
    await service.install({ name: 'Renamed', workspace, url: 'http://127.0.0.1:8787/other' }, (value) => value);
    expect(service.list().map((row) => row.id)).toEqual([app.id]);
    expect(service.get(app.id).name).toBe('Renamed');
  });
  it('removes only an app entry and preserves its project and memory', async () => {
    const { store, service, workspace } = fixture();
    const app = await service.install({ name: 'Test', workspace, url: 'http://localhost:4567' }, (value) => value);
    await store.remember(app.projectId, { title: 'Decision', text: 'KEEP_THIS' });
    await service.remove(app.id);
    expect(service.list()).toEqual([]);
    expect(store.context(app.projectId, 'decision')).toContain('KEEP_THIS');
  });
  it('requires a previously authorized source folder', async () => {
    const { service, workspace } = fixture();
    await expect(
      service.install({ name: 'Test', workspace, url: 'http://localhost:4567' }, () => {
        throw Error('Choose folder first');
      })
    ).rejects.toThrow('Choose folder');
  });
  it('reports an unavailable service instead of claiming it is running', async () => {
    const { service, workspace } = fixture();
    const app = await service.install({ name: 'Test', workspace, url: 'http://127.0.0.1:1' }, (value) => value);
    expect(await service.health(app.id)).toEqual({ online: false });
    await expect(service.start(app.id)).rejects.toThrow('offline');
  });
  it('rejects shells and script hosts as launchers so no command text is executed', async () => {
    const { service, workspace } = fixture();
    const shell = path.join(path.dirname(workspace), 'cmd.exe');
    fs.writeFileSync(shell, '');
    await expect(
      service.install(
        {
          name: 'Test',
          workspace,
          url: 'http://localhost:1234',
          launch: { command: shell, args: ['/c', 'malicious'] },
        },
        (value) => value
      )
    ).rejects.toThrow('Shells');
    await expect(
      service.install(
        { name: 'Test', workspace, url: 'http://localhost:1234', launch: { command: 'cmd.exe', args: [] } },
        (value) => value
      )
    ).rejects.toThrow('full path');
    expect(service.list()).toEqual([]);
  });
  it('saves a validated launcher, keeps it on edits without one and clears it on request', async () => {
    const { service, workspace } = fixture();
    const program = path.join(path.dirname(workspace), 'server.exe');
    fs.writeFileSync(program, '');
    const launch = { command: program, args: ['-X', 'utf8', 'server.py', '--port', '8767'] };
    const app = await service.install(
      { name: 'Test', workspace, url: 'http://localhost:1234', launch },
      (value) => value
    );
    expect(service.get(app.id).launch).toEqual({ command: fs.realpathSync(program), args: launch.args });
    await service.install({ name: 'Renamed', workspace, url: 'http://localhost:1234' }, (value) => value);
    expect(service.get(app.id).launch?.args).toEqual(launch.args);
    await service.install({ name: 'Renamed', workspace, url: 'http://localhost:1234', launch: null }, (value) => value);
    expect(service.get(app.id).launch).toBeUndefined();
  });
  it('keeps 「随 Workbarn 启动」 only for apps with a launcher', async () => {
    const { service, workspace } = fixture();
    const program = path.join(path.dirname(workspace), 'server.exe');
    fs.writeFileSync(program, '');
    const base = { name: 'Test', workspace, url: 'http://localhost:1234' };
    const app = await service.install({ ...base, launch: { command: program, args: [] }, autoStart: true }, (v) => v);
    expect(service.get(app.id).autoStart).toBe(true);
    await service.install(base, (v) => v);
    expect(service.get(app.id).autoStart).toBe(true);
    await service.install({ ...base, launch: null, autoStart: true }, (v) => v);
    expect(service.get(app.id).autoStart).toBeUndefined();
  });
  it('starts an offline app, waits until it answers and reuses it afterwards', async () => {
    const { service, workspace } = fixture();
    const port = await freePort();
    const server = `require('http').createServer((q, s) => s.end('ok')).listen(${port}, '127.0.0.1')`;
    const app = await service.install(
      {
        name: 'Test',
        workspace,
        url: `http://127.0.0.1:${port}/`,
        // A short delay stands for a slow cold start.
        launch: { command: process.execPath, args: ['-e', `setTimeout(() => { ${server} }, 1500)`] },
      },
      (v) => v
    );
    const [first, second] = await Promise.all([service.start(app.id), service.start(app.id)]);
    try {
      expect(first).toMatchObject({ started: true });
      expect(second).toBe(first);
      expect(await service.health(app.id)).toMatchObject({ online: true });
      expect(await service.start(app.id)).toEqual({ reused: true });
    } finally {
      if ('pid' in first && first.pid) process.kill(first.pid);
    }
  }, 20_000);
  it('reports a service that exits before answering, with its log', async () => {
    const { service, workspace } = fixture();
    const port = await freePort();
    const app = await service.install(
      {
        name: 'Test',
        workspace,
        url: `http://127.0.0.1:${port}/`,
        launch: { command: process.execPath, args: ['-e', "console.error('BOOT_FAILED'); process.exit(3)"] },
      },
      (v) => v
    );
    await expect(service.start(app.id)).rejects.toThrow(/exited \(code 3\)[\s\S]*BOOT_FAILED/);
  }, 20_000);
  it('validates launcher files and arguments', () => {
    const { workspace } = fixture();
    const script = path.join(path.dirname(workspace), 'start.cmd');
    fs.writeFileSync(script, '');
    expect(() => appLaunch({ command: script, args: [] }, 'win32')).toThrow('.exe');
    expect(() => appLaunch({ command: path.join(workspace, 'missing.exe'), args: [] })).toThrow('not found');
    expect(() => appLaunch({ command: workspace, args: [] })).toThrow('must be a file');
    expect(() => appLaunch({ command: script, args: 'a b' }, 'linux')).toThrow('arguments');
    expect(appLaunch({ command: script, args: ['x'] }, 'linux').args).toEqual(['x']);
  });
  it('round-trips launch arguments with quoted spaces', () => {
    expect(parseLaunchArgs('-X utf8 "C:\\My Apps\\server.py"  --port 8767')).toEqual([
      '-X',
      'utf8',
      'C:\\My Apps\\server.py',
      '--port',
      '8767',
    ]);
    const args = ['-m', 'trader.dashboard', 'two words', ''];
    expect(parseLaunchArgs(formatLaunchArgs(args))).toEqual(args);
  });
  it('fails closed for unknown app ids', async () => {
    expect(() => fixture().service.get('../other')).toThrow('Unknown');
  });
});
describe('app view boundaries', () => {
  it.each([
    'file:///C:/test',
    'javascript:alert(1)',
    'http://127.0.0.1.evil.test:1234',
    'https://example.com',
    'http://user:pass@localhost:1234',
  ])('rejects nonlocal or credential URLs: %s', (url) => {
    expect(() => localAppUrl(url)).toThrow();
  });
  it('preserves paths and route hashes', () => {
    expect(localAppUrl('http://127.0.0.1:8766/#resume-edit')).toContain('#resume-edit');
  });
  it('keeps app navigation within its installed origin', () => {
    expect(appNavigation('http://localhost:1234/a', 'http://localhost:1234/b')).toBe(true);
    expect(appNavigation('http://localhost:1234', 'http://localhost:2345')).toBe(false);
  });
  it('clamps a view to the containing desktop window', () => {
    expect(appBounds({ x: 100, y: 50, width: 999, height: 999 }, [800, 600])).toEqual({
      x: 100,
      y: 50,
      width: 700,
      height: 550,
    });
  });
  it('rejects invalid bounds', () => {
    expect(() => appBounds({ x: 0, y: 0, width: -1, height: 200 }, [800, 600])).toThrow('Invalid');
  });
});
