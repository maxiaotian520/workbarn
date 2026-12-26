import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ALERT, discover, withAlert } from '../../../../scripts/workbarn/supply-chain/audit.mjs';
import { withHook } from '../../../../scripts/workbarn/supply-chain/setup.mjs';

it('finds packages, environments and programs, and leaves build output out', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'workbarn-audit-'));
  try {
    for (const dir of ['a/node_modules', 'b/.venv', 'releases/old/node_modules'])
      mkdirSync(path.join(root, dir), { recursive: true });
    writeFileSync(path.join(root, 'b/.venv/pyvenv.cfg'), '');
    writeFileSync(path.join(root, 'a/tool.exe'), '');
    const found = discover([root]);
    expect(found.npm).toEqual([path.join(root, 'a', 'node_modules')]);
    expect(found.python).toEqual([path.join(root, 'b', '.venv')]);
    expect(found.programs).toEqual([path.join(root, 'a', 'tool.exe')]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('puts the alert first in the quick section and takes it away again', () => {
  const map = '# 地图\n\n## 速查\n\n- **甲**：一\n\n## 模块详情\n';
  const alerted = withAlert(map, '某个包有问题');
  expect(alerted.split('\n')[4]).toBe(`${ALERT}某个包有问题`);
  expect(withAlert(alerted, '')).toBe(map);
});

it('adds the hook once and keeps the other settings', () => {
  const command = '"node" "x/supply-chain/guard.mjs" --hook';
  const other = { matcher: 'Edit', hooks: [{ type: 'command', command: 'mine' }] };
  const first = withHook({ theme: 'dark', hooks: { PreToolUse: [other], Stop: [] } }, command);
  expect(first).toMatchObject({ theme: 'dark', hooks: { Stop: [] } });
  expect(first?.hooks.PreToolUse).toHaveLength(2);
  expect(withHook(first ?? {}, command)).toBeNull();
  expect(withHook(first ?? {}, command.replace('x/', 'y/'))?.hooks.PreToolUse).toHaveLength(2);
});
