import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BrowserCore } from '@process/services/workbarn/workspace/browser/core/BrowserCore';
import {
  clip,
  diffItems,
  diffLines,
  normalizeUrl,
  urlMatches,
} from '@process/services/workbarn/workspace/browser/engine/format';
import {
  PHRASES,
  defaultSay,
  fillTemplate,
  say,
  setSay,
  type PhraseKey,
  type Say,
} from '@process/services/workbarn/workspace/browser/tools/phrases';
import { coreTools } from '@process/services/workbarn/workspace/browser/tools/registry';
import {
  MASK,
  actSummary,
  formSummary,
  looksSecret,
  shortUrl,
  stepSummary,
} from '@process/services/workbarn/workspace/browser/tools/summaries';

describe('the line the user sees for an agent operation', () => {
  it('never shows what is typed into a password-like field', () => {
    expect(stepSummary({ action: 'fill', field: 'Password', value: 'hunter2' })).toBe(`fill "Password" = ${MASK}`);
    expect(stepSummary({ action: 'type', selector: '#otp-code', value: '123456' })).toBe(`type #otp-code = ${MASK}`);
    expect(stepSummary({ action: 'fill', field: '密码', value: 'hunter2' })).not.toContain('hunter2');
    // A ref says nothing by itself: the tool remembers which refs are secret fields.
    expect(stepSummary({ action: 'fill', ref: 'e7', value: 'hunter2' }, (ref) => ref === 'e7')).toBe(
      `fill e7 = ${MASK}`
    );
    expect(stepSummary({ action: 'fill', ref: 'e3', value: 'Ada' }, (ref) => ref === 'e7')).toBe('fill e3 = "Ada"');
  });

  it('shortens ordinary values and whole lists of steps', () => {
    expect(stepSummary({ action: 'fill', field: 'Comment', value: 'x'.repeat(100) }).length).toBeLessThan(50);
    expect(stepSummary({ action: 'click', text: 'Sign in' })).toBe('click "Sign in"');
    expect(stepSummary({ action: 'wait', ms: 300 })).toBe('wait 300 ms');
    expect(stepSummary({ action: 'upload', field: 'Attachment', files: ['a', 'b'] })).toBe(
      'upload 2 file(s) to "Attachment"'
    );
    const many = Array.from({ length: 30 }, (_, index) => ({ action: 'click' as const, text: `Button ${index}` }));
    expect(actSummary(many).length).toBeLessThanOrEqual(141);
    expect(actSummary([])).toBe('act');
    expect(formSummary(1, false)).toBe('fill form (1 field)');
    expect(formSummary(3, true)).toBe('fill form (3 fields) and submit');
  });

  it('knows a secret field by its name and drops query values from addresses', () => {
    expect(looksSecret('Verification code')).toBe(true);
    expect(looksSecret('验证码')).toBe(true);
    expect(looksSecret('Full name', undefined)).toBe(false);
    expect(shortUrl('https://api.example.com/v1/orders?token=abc123')).toBe('api.example.com/v1/orders');
    expect(shortUrl('not a url')).toBe('not a url');
  });
});

/** The `{{name}}` places of a template, in a fixed order. */
const values = (line: string): string[] => (line.match(/\{\{\w+\}\}/g) ?? []).toSorted();

describe('the words of the activity lines', () => {
  afterEach(() => setSay());

  /** A translator that knows a few phrases only, as an interface language that is not complete would. */
  const chinese: Partial<Record<PhraseKey, string>> = {
    read: '读取页面',
    click: '点击 {{target}}',
    fill: '填写 {{target}} = {{value}}',
    press: '按 {{key}}',
    waitMs: '等待 {{ms}} 毫秒',
    fillFormOne: '填写表单（1 项）',
    fillFormSubmit: '填写表单（{{count}} 项）并提交',
  };
  const translate: Say = (key, params) => (chinese[key] ? fillTemplate(chinese[key], params) : '');

  it('are the English ones, unchanged, when no translator is installed', () => {
    expect(say('read')).toBe('read page');
    expect(say('open', { url: '127.0.0.1:52824' })).toBe('open 127.0.0.1:52824');
    expect(say('send', { method: 'POST', url: 'api.example.com/v1/orders' })).toBe(
      'send POST api.example.com/v1/orders (may change data)'
    );
    expect(say('askUser', { prompt: 'please sign in' })).toBe('ask the user: please sign in');
    expect(say('signIn', { account: 'alice' })).toBe('sign in as alice (saved login)');
    expect(stepSummary({ action: 'click', text: '确认发货' })).toBe('click "确认发货"');
    expect(stepSummary({ action: 'click' })).toBe('click');
    expect(stepSummary({ action: 'select', field: 'Country', value: 'France' })).toBe('select "France" in "Country"');
    expect(stepSummary({ action: 'check', field: 'Agree', checked: false })).toBe('uncheck "Agree"');
    expect(stepSummary({ action: 'press', key: 'Enter' })).toBe('press Enter');
    expect(stepSummary({ action: 'press', key: 'Enter', field: 'Search' })).toBe('press Enter on "Search"');
    expect(stepSummary({ action: 'scroll', to: 'bottom' })).toBe('scroll bottom');
    expect(stepSummary({ action: 'scroll', dy: 300 })).toBe('scroll 300px');
    expect(stepSummary({ action: 'scroll' })).toBe('scroll page');
    expect(stepSummary({ action: 'wait', text: 'Saved', gone: true })).toBe('wait for "Saved" to go away');
    expect(stepSummary({ action: 'wait', url: '*/done*' })).toBe('wait for URL */done*');
    expect(stepSummary({ action: 'wait', idle: true })).toBe('wait for the network');
    expect(stepSummary({ action: 'submit', field: 'Email' })).toBe('submit "Email"');
  });

  it('come from the installed translator, with the values put in', () => {
    setSay(translate);
    expect(say('read')).toBe('读取页面');
    expect(stepSummary({ action: 'click', text: '确认发货' })).toBe('点击 "确认发货"');
    expect(stepSummary({ action: 'fill', field: 'Name', value: 'Ada' })).toBe('填写 "Name" = "Ada"');
    expect(stepSummary({ action: 'wait', ms: 300 })).toBe('等待 300 毫秒');
    expect(
      actSummary([
        { action: 'click', text: '确认发货' },
        { action: 'press', key: 'Enter' },
      ])
    ).toBe('点击 "确认发货", 按 Enter');
    expect(formSummary(1, false)).toBe('填写表单（1 项）');
    expect(formSummary(3, true)).toBe('填写表单（3 项）并提交');
  });

  it('still hide a secret value when a translator is installed', () => {
    setSay(translate);
    expect(stepSummary({ action: 'fill', field: 'Password', value: 'hunter2' })).toBe(`填写 "Password" = ${MASK}`);
    expect(stepSummary({ action: 'fill', field: '密码', value: 'hunter2' })).toBe(`填写 "密码" = ${MASK}`);
    expect(stepSummary({ action: 'fill', ref: 'e7', value: 'hunter2' }, (ref) => ref === 'e7')).toBe(
      `填写 e7 = ${MASK}`
    );
    // The translator is given the dots, never the value.
    const seen: unknown[] = [];
    setSay((key, params) => {
      seen.push(params);
      return translate(key, params);
    });
    stepSummary({ action: 'type', selector: '#otp-code', value: '123456' });
    expect(JSON.stringify(seen)).not.toContain('123456');
    expect(JSON.stringify(seen)).toContain(MASK);
  });

  it('fall back to English for a phrase the translator does not have, or when it fails', () => {
    setSay(translate);
    expect(say('snapshot')).toBe('list page elements');
    expect(stepSummary({ action: 'hover', text: 'Menu' })).toBe('hover "Menu"');
    expect(formSummary(3, false)).toBe('fill form (3 fields)');
    setSay(() => {
      throw new Error('i18n is not ready');
    });
    expect(say('read')).toBe('read page');
    setSay();
    expect(say('read')).toBe(defaultSay('read'));
  });

  it('never read a value as a template', () => {
    expect(say('eval', { code: 'render("{{code}} {{target}}")' })).toBe('run script: render("{{code}} {{target}}")');
    expect(fillTemplate('{{a}} and {{ b }} and {{missing}}', { a: '{{b}}', b: 2 })).toBe('{{b}} and 2 and ');
  });

  it('exist in every interface language, with the same values as the English line', () => {
    const locales = path.resolve(__dirname, '../../../../packages/desktop/src/renderer/services/i18n/locales');
    const stepsOf = (language: string): Record<string, string> =>
      JSON.parse(fs.readFileSync(path.join(locales, language, 'preview.json'), 'utf8')).nativeBrowser.step;
    // The interface's English is the built-in English: one wording, whether a translator is installed or not.
    expect(stepsOf('en-US')).toEqual(PHRASES);
    const languages = fs.readdirSync(locales).filter((name) => fs.existsSync(path.join(locales, name, 'preview.json')));
    expect(languages.length).toBeGreaterThanOrEqual(13);
    for (const language of languages) {
      const steps = stepsOf(language);
      expect(Object.keys(steps).toSorted(), language).toEqual(Object.keys(PHRASES).toSorted());
      for (const key of Object.keys(PHRASES) as PhraseKey[])
        expect(values(steps[key]), `${language} ${key}`).toEqual(values(PHRASES[key]));
    }
  });
});

describe('the line each tool reports for its operation', () => {
  afterEach(() => setSay());

  /** A core that only notes the line of each operation; the page work itself is not part of this. */
  const record = (): { lines: string[]; call: (name: string, args: Record<string, unknown>) => Promise<void> } => {
    const lines: string[] = [];
    const tab = { id: 't1', groupId: 'g1', url: 'https://example.com/', title: 'Example', active: true };
    const note = async (_target: string, meta: { summary: string }): Promise<undefined> => {
      lines.push(meta.summary);
      return undefined;
    };
    const core = {
      tab: () => tab,
      activeTab: () => tab,
      currentTab: () => tab,
      workTab: async () => tab,
      tabs: () => [tab],
      on: () => () => undefined,
      run: note,
      request: async (_group: string, meta: { summary: string }) => {
        lines.push(meta.summary);
        return { url: '', status: 200, statusText: 'OK', headers: {}, body: '', bytes: 0, truncated: false };
      },
    } as unknown as BrowserCore;
    const tools = new Map(coreTools({ core, dataDir: 'unused' }).map((tool) => [tool.name, tool]));
    return {
      lines,
      call: async (name, args) => {
        await tools.get(name)!.handler(args, { groupId: 'g1' });
      },
    };
  };

  const calls: Array<[string, Record<string, unknown>]> = [
    ['browser_read', {}],
    ['browser_snapshot', {}],
    ['browser_find', { text: 'Sign  in', role: 'button' }],
    ['browser_navigate', { url: 'http://127.0.0.1:52824/?token=abc' }],
    ['browser_navigate', { action: 'reload' }],
    ['browser_navigate', { action: 'back' }],
    ['browser_navigate', { action: 'forward' }],
    ['browser_network', {}],
    ['browser_network', { id: 'n1' }],
    ['browser_console', {}],
    ['browser_request', { url: 'https://api.example.com/v1/orders?token=abc' }],
    ['browser_request', { url: 'https://api.example.com/v1/orders', method: 'post', body: { id: 7 } }],
    ['browser_eval', { code: 'document.title' }],
    ['browser_download', { url: 'https://example.com/files/report.pdf?key=abc' }],
    ['browser_download', { text: 'Export' }],
    ['browser_ask_user', { prompt: 'please sign in' }],
    ['browser_capture', {}],
    ['browser_act', { steps: [{ action: 'click', text: '确认发货' }] }],
    ['browser_fill_form', { fields: [{ name: 'Password', value: 'hunter2' }], submit: true }],
  ];

  it('is the English line, unchanged, when no translator is installed', async () => {
    const { lines, call } = record();
    for (const [name, args] of calls) await call(name, args);
    expect(lines).toEqual([
      'read page',
      'list page elements',
      'find button "Sign in"',
      'open 127.0.0.1:52824',
      'reload the page',
      'go back',
      'go forward',
      'list network requests',
      'read response n1',
      'read the page console',
      'request GET api.example.com/v1/orders',
      'send POST api.example.com/v1/orders (may change data)',
      'run script: document.title',
      'download example.com/files/report.pdf',
      'download via "Export"',
      'ask the user: please sign in',
      'take a picture of the page',
      'click "确认发货"',
      'fill form (1 field) and submit',
    ]);
  });

  it('is worded by the installed translator, phrase by phrase', async () => {
    setSay((key, params) => `<${key}${params ? ` ${Object.values(params).join(' | ')}` : ''}>`);
    const { lines, call } = record();
    for (const [name, args] of calls) await call(name, args);
    expect(lines).toEqual([
      '<read>',
      '<snapshot>',
      '<find button "Sign in">',
      '<open 127.0.0.1:52824>',
      '<reload>',
      '<back>',
      '<forward>',
      '<networkList>',
      '<networkRead n1>',
      '<console>',
      '<request GET | api.example.com/v1/orders>',
      '<send POST | api.example.com/v1/orders>',
      '<eval document.title>',
      '<download example.com/files/report.pdf>',
      '<downloadVia "Export">',
      '<askUser please sign in>',
      '<capture>',
      '<click "确认发货">',
      '<fillFormOneSubmit>',
    ]);
    expect(JSON.stringify(lines)).not.toContain('hunter2');
  });
});

describe('addresses', () => {
  it('lets agents open web pages only', () => {
    expect(normalizeUrl('example.com/a')).toBe('https://example.com/a');
    expect(normalizeUrl('localhost:8787/x')).toBe('http://localhost:8787/x');
    expect(normalizeUrl('http://127.0.0.1:8765/')).toBe('http://127.0.0.1:8765/');
    expect(normalizeUrl('about:blank')).toBe('about:blank');
    for (const bad of [
      'file:///C:/Users/me/secret.txt',
      'javascript:alert(1)',
      'chrome://settings',
      'data:text/html,x',
      '',
    ])
      expect(normalizeUrl(bad)).toBeNull();
    // The person may open a local file in their own browser.
    expect(normalizeUrl('file:///C:/report.html', 'user')).toBe('file:///C:/report.html');
    expect(normalizeUrl('javascript:alert(1)', 'user')).toBeNull();
  });

  it('matches by substring or by * pattern', () => {
    expect(urlMatches('/orders', 'https://shop.example/orders/7')).toBe(true);
    expect(urlMatches('https://shop.example/*/done', 'https://shop.example/orders/done')).toBe(true);
    expect(urlMatches('https://shop.example/*/done', 'https://shop.example/orders/open')).toBe(false);
    expect(urlMatches('a.b*', 'aXb')).toBe(false);
  });
});

describe('what changed on a page', () => {
  it('tells added, removed and changed elements apart', () => {
    const before = new Map([
      ['e1', 'button "Save"'],
      ['e2', 'textbox "Name" = ""'],
      ['e3', 'link "Old"'],
    ]);
    const after = new Map([
      ['e1', 'button "Save"'],
      ['e2', 'textbox "Name" = "Ada"'],
      ['e4', 'link "New"'],
    ]);
    const delta = diffItems(before, after);
    expect(delta.unchanged).toBe(1);
    expect(delta.added.join(' ')).toContain('New');
    expect(delta.removed.join(' ')).toContain('Old');
    expect(delta.changed.join(' ')).toContain('Ada');
    expect(diffLines(['a', 'b'], ['b', 'c'])).toEqual({ added: ['c'], removed: ['a'] });
    expect(clip('abcdef', 4).length).toBeLessThanOrEqual(4);
  });
});
