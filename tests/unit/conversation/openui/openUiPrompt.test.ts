import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createParser } from '@openuidev/lang-core';
import { afterEach, describe, expect, it } from 'vitest';
import { OPENUI_ROOT, openUiSchemaLibrary } from '@/common/chat/openui/library';
import { buildOpenUiRules, OPENUI_PROMPT_EXAMPLES } from '@/common/chat/openui/prompt';
import {
  memoryContext,
  openUiRules,
  readOpenUiSettings,
  writeOpenUiSettings,
} from '@process/services/workbarn/memory/context';

const roots: string[] = [];
const dataRoot = (): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-openui-'));
  fs.mkdirSync(path.join(root, 'platform'));
  roots.push(root);
  return root;
};

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('OpenUI prompt', () => {
  it('lists every component and the Workbarn rules, without the stand-alone preamble', () => {
    const text = buildOpenUiRules();
    for (const name of [
      'Stack(',
      'Card(',
      'Text(',
      'Stat(',
      'Table(',
      'Chart(',
      'Buttons(',
      'Button(',
      'Form(',
      'Field(',
    ])
      expect(text).toContain(name);
    expect(text).toContain('openui-lang');
    expect(text).toContain('@ToAssistant');
    // The default preamble asks for a reply made only of openui-lang; inline mode talks about editing a dashboard.
    expect(text).not.toMatch(/ENTIRE response/);
    expect(text).not.toMatch(/Inline Mode/);
  });

  it('teaches examples that parse without errors', () => {
    const parser = createParser(openUiSchemaLibrary().toJSONSchema(), OPENUI_ROOT);
    for (const example of OPENUI_PROMPT_EXAMPLES) {
      const result = parser.parse(example);
      expect(result.meta.errors).toEqual([]);
      expect(result.meta.unresolved).toEqual([]);
      expect(result.root).toBeTruthy();
    }
  });

  it('reports an unknown component instead of drawing it', () => {
    const parser = createParser(openUiSchemaLibrary().toJSONSchema(), OPENUI_ROOT);
    const result = parser.parse('root = Stack([x])\nx = Script("alert(1)")');
    expect(result.meta.errors.map((error) => error.code)).toContain('unknown-component');
  });
});

describe('OpenUI setting', () => {
  it('is on by default and when the file is broken', () => {
    const root = dataRoot();
    expect(readOpenUiSettings(root)).toEqual({ enabled: true });
    fs.writeFileSync(path.join(root, 'platform', 'openui.json'), '{oops');
    expect(readOpenUiSettings(root)).toEqual({ enabled: true });
  });

  it('switched off, no rules go to the agents; on again, they do', () => {
    const root = dataRoot();
    expect(writeOpenUiSettings(root, { enabled: false })).toEqual({ enabled: false });
    expect(readOpenUiSettings(root)).toEqual({ enabled: false });
    expect(openUiRules(root)).toBe('');
    writeOpenUiSettings(root, { enabled: true });
    expect(openUiRules(root)).toContain('Workbarn OpenUI');
  });

  it('rides in the full memory block only', () => {
    const base = {
      scope: 'demo',
      notes: '',
      preferences: '',
      entries: [],
      artifacts: 'D:/x',
      openUi: 'Workbarn OpenUI marker',
    };
    expect(memoryContext({ ...base, full: true }).text).toContain('Workbarn OpenUI marker');
    expect(memoryContext({ ...base, full: false }).text).not.toContain('Workbarn OpenUI marker');
  });
});
