import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error A plain script without type declarations.
import * as script from '../../../scripts/workbarn/tool-catalog.mjs';

const PATCHED = '# LOCAL PATCH (Workbarn, 2026-12-24): only a click on Allow grants control.';
const map = (section: string[]): string =>
  ['## 模块详情', '', '### 工具目录', ...section, '', '### 手机端', '- scrapling', ''].join('\n');

describe('tool catalogue', () => {
  let base: string;
  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-tool-catalog-'));
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  it('finds tool folders, runtime tools and global skills, not the parts of Workbarn itself', () => {
    const root = path.join(base, 'Workbarn');
    for (const dir of [
      'Tools/Blender',
      'Workbarn/runtime/gmail-mcp',
      'Workbarn/runtime/node_modules',
      'Workbarn/runtime/colab',
      'Workbarn/runtime/search/octocode',
      'Workbarn/data/cli-home/claude/skills/deep-search',
      'Workbarn/data/cli-home/claude/skills/empty',
    ])
      fs.mkdirSync(path.join(base, dir), { recursive: true });
    fs.writeFileSync(path.join(root, 'data/cli-home/claude/skills/deep-search/SKILL.md'), '');
    expect(script.installed(root, path.join(base, 'Tools'))).toEqual(['Blender', 'colab', 'deep-search', 'octocode']);
  });

  it('lists what the section does not mention, once, and clears the line when it is complete', () => {
    const names = ['Blender', 'scrapling'];
    const first = script.refresh(map(['- `T\\blender\\blender.exe`']), names);
    expect(first.missing).toEqual(['scrapling']);
    const again = script.refresh(first.map, names);
    expect(again.map).toBe(first.map);
    expect(again.map.match(/待登记（/g)).toHaveLength(1);
    const done = script.refresh(first.map.replace('- `T\\', '- scrapling\n- `T\\'), names);
    expect(done.missing).toEqual([]);
    expect(done.map).not.toContain('待登记（');
    expect(done.map).toContain('### 手机端\n- scrapling');
  });

  it('leaves a map without the catalogue alone', () => {
    expect(script.refresh('## 速查\n', ['Blender'])).toEqual({ map: '## 速查\n', missing: [] });
  });

  it('keeps desktop control always on only while its consent patch is in place', () => {
    const config = { always: ['argus', 'windows-mcp'], exclude: ['x'] };
    expect(script.guardDesktopControl(config, [PATCHED, PATCHED])).toBeNull();
    expect(script.guardDesktopControl(config, [PATCHED, 'granted = answer == "timeout"'])).toEqual({
      always: ['argus'],
      exclude: ['x'],
    });
    expect(script.guardDesktopControl({ always: ['argus'] }, ['', ''])).toBeNull();
  });
});
