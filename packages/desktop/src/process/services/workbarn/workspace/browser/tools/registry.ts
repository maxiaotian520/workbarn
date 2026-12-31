/**
 * The browser tools agents call. Each tool works on a tab of the caller's own group (its conversation), goes through
 * the core's per-tab queue, and answers with structured text — page text, element refs, network data. Pictures are
 * a separate tool and a last resort.
 */

import type { BrowserCore } from '../core/BrowserCore';
import { hasLocator } from '../engine/actions';
import {
  actText,
  bodyText,
  clip,
  deltaText,
  elementLine,
  networkLine,
  normalizeUrl,
  page as pageOf,
  snapshotText,
} from '../engine/format';
import type { PageEngine } from '../engine/PageEngine';
import type { ActStep, ElementInfo, Locator } from '../engine/types';
import type { AttentionKind, TabInfo, ToolContext, ToolDef, ToolResult } from '../types';
import { say } from './phrases';
import { actSummary, formSummary, shortUrl, targetLabel } from './summaries';

type Args = Record<string, unknown>;
type Schema = Record<string, unknown>;

const DEFAULT_TEXT_CHARS = 20_000;
const MAX_TEXT_CHARS = 100_000;
const MAX_EVAL_CHARS = 50_000;
const MAX_SECRET_REFS = 2000;

const TAB_PROPERTY: Schema = {
  type: 'string',
  description: 'Tab id (e.g. "t3"). Omit to use the current tab of this conversation; one is opened if there is none.',
};
const LOCATOR_PROPERTIES: Record<string, Schema> = {
  ref: { type: 'string', description: 'Element ref from browser_snapshot / browser_find, e.g. "e12". Most reliable.' },
  text: { type: 'string', description: 'Visible text or accessible name of the element, e.g. "Sign in".' },
  role: {
    type: 'string',
    description: 'Narrows `text` to a role: button, link, textbox, checkbox, combobox, tab, menuitem…',
  },
  selector: { type: 'string', description: 'CSS selector (open shadow roots are searched too).' },
  exact: { type: 'boolean', description: '`text` must match completely instead of "contains".' },
  nth: { type: 'number', description: 'Which match to take when several fit (0 = first).' },
};

const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const number = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const flag = (value: unknown): boolean => value === true || value === 'true';
const ok = (body: string): ToolResult => ({ text: body });
const fail = (body: string): ToolResult => ({ text: body, isError: true });

const locatorOf = (args: Args): Locator => ({
  ref: text(args.ref),
  selector: text(args.selector),
  text: text(args.text),
  field: text(args.field) ?? text(args.name) ?? text(args.label),
  role: text(args.role),
  exact: flag(args.exact) || undefined,
  nth: number(args.nth),
});

/** `current`: the calling agent's tab; in a group chat that is not always the one on screen. */
const tabLine = (tab: TabInfo, context: ToolContext, current = tab.active): string => {
  const marks = [
    current ? 'current' : '',
    context.worker && tab.active ? 'on screen' : '',
    context.worker && tab.worker && tab.worker !== context.worker ? "another member's tab" : '',
    tab.asleep ? 'asleep' : '',
    tab.loading ? 'loading' : '',
    tab.busy ? `busy: ${tab.busy.label}` : '',
    tab.attention ? 'waiting for the user' : '',
    tab.openerId ? `opened by ${tab.openerId}` : '',
  ].filter(Boolean);
  return `${tab.id} ${tab.title ? `"${clip(tab.title, 80)}" ` : ''}${tab.url || 'about:blank'}${marks.length ? ` (${marks.join(', ')})` : ''}`;
};

export const BROWSER_INSTRUCTIONS = [
  "Workbarn's built-in browser. You work with pages as structured data, not as pictures.",
  'These tools are the way to use the web in Workbarn: for any page that needs a browser, use them. Do not open an outside browser window (Playwright, Chrome or Edge started from the shell, computer-use tools) unless the user asks for that.',
  '',
  'Order of work:',
  '1. Look first: browser_read (page text as Markdown: headings, tables, links), browser_find (locate an element by text / role), browser_snapshot (everything that can be clicked or filled, each with a ref).',
  '2. Then act: browser_act runs several steps in one call (click, fill, type, select, check, press, hover, scroll, wait). Each step waits by itself until its element is ready, and the answer already tells you what changed on the page — do not re-read the page after every step. browser_fill_form fills a whole form in one call.',
  "3. To get data, prefer browser_network (the JSON the page loaded), browser_request (call the site's API directly with the browser's sign-in) and browser_eval (run JavaScript) over reading rendered text.",
  '4. A sign-in page, captcha, QR code or two-factor prompt: for a sign-in first try browser_saved_logins / browser_login (a login the user saved; you never see the password), otherwise browser_ask_user — the user does it in the browser and you continue. Never ask the user to tell you a password. A device on the local network (firewall, router, NAS) with its own self-signed certificate: the browser itself asks the user whether to open it — wait for them, do not try to get around it.',
  '5. A page that misbehaves: browser_console shows its console output and script errors.',
  '6. browser_capture (a picture) is the last resort, only when the task truly needs to see pixels. Never use it to read text or to find something to click.',
  '',
  'Each conversation has its own tabs; they keep working when the browser panel is closed. Refs (e12, f1e3) stay valid while their element exists, also after other parts of the page change; when a ref is reported as gone, take a new browser_snapshot or browser_find.',
].join('\n');

export function coreTools(options: { core: BrowserCore; dataDir: string }): ToolDef[] {
  const { core } = options;
  /** Refs known to be password-like fields, per tab, so activity lines can hide what is typed into them. */
  const secretRefs = new Map<string, Set<string>>();

  const remember = (tabId: string, items: ElementInfo[]): void => {
    for (const item of items) {
      if (!item.secret) continue;
      let known = secretRefs.get(tabId);
      if (!known) {
        known = new Set();
        secretRefs.set(tabId, known);
      }
      if (known.size < MAX_SECRET_REFS) known.add(item.ref);
    }
    for (const id of secretRefs.keys()) if (!core.tab(id)) secretRefs.delete(id);
  };
  const isSecretRef =
    (tabId: string) =>
    (ref: string): boolean =>
      secretRefs.get(tabId)?.has(ref) ?? false;

  const allowed = (tab: TabInfo | undefined, context: ToolContext): tab is TabInfo =>
    !!tab && tab.groupId === context.groupId;

  /** The tab a call works on: the named one (of the caller's own group only), else the group's current, else a new one. */
  const tabFor = async (args: Args, context: ToolContext, navigate = false): Promise<TabInfo> => {
    const wanted = text(args.tab);
    if (wanted) {
      const tab = core.tab(wanted);
      if (!allowed(tab, context))
        throw new Error(`There is no tab ${wanted} in this conversation. Call browser_tabs to list the open tabs.`);
      return tab;
    }
    return core.workTab(context.groupId, context.worker, navigate);
  };

  const line = (tab: TabInfo, context: ToolContext): string =>
    tabLine(tab, context, core.currentTab(context.groupId, context.worker)?.id === tab.id);

  const onPage = async <T>(
    args: Args,
    context: ToolContext,
    tool: string,
    summary: string | ((tab: TabInfo) => string),
    operation: (page: PageEngine, tab: TabInfo) => Promise<T>
  ): Promise<T> => {
    const tab = await tabFor(args, context, tool === 'browser_navigate' && !!text(args.url));
    return core.run(
      tab.id,
      { actor: 'agent', tool, summary: typeof summary === 'string' ? summary : summary(tab) },
      (page) => operation(page, tab)
    );
  };

  /** Runs steps and adds what happened around the page: tabs that opened, files that were downloaded. */
  const act = async (
    args: Args,
    context: ToolContext,
    tool: string,
    steps: ActStep[],
    summary: (tab: TabInfo) => string
  ): Promise<ToolResult> => {
    const before = new Set(core.tabs(context.groupId).map((tab) => tab.id));
    const notes: string[] = [];
    const stop = core.on((event) => {
      if (event.type === 'notice' && event.code === 'download-done' && event.params?.file)
        notes.push(`Downloaded: ${event.params.file}`);
    });
    try {
      const { result, tab } = await onPage(args, context, tool, summary, async (page, used) => {
        page.dialogAnswer = args.dialog === 'dismiss' ? 'dismiss' : 'accept';
        try {
          return { result: await page.act(steps), tab: used };
        } finally {
          page.dialogAnswer = 'accept';
        }
      });
      for (const opened of core.tabs(context.groupId))
        // In a group chat, other members may have opened tabs meanwhile.
        if (!before.has(opened.id) && (!context.worker || opened.openerId === tab.id))
          notes.push(
            `A new tab opened: ${line(opened, context)}. ${core.currentTab(context.groupId, context.worker)?.id === opened.id ? 'It is now the current tab; pass tab="' + tab.id + '" to go on in the previous one.' : ''}`.trim()
          );
      const body = actText(result, steps.length) + (notes.length ? `\n\n${notes.join('\n')}` : '');
      return result.ok ? ok(body) : fail(body);
    } finally {
      stop();
    }
  };

  const tools: ToolDef[] = [
    {
      name: 'browser_read',
      description:
        'Read the page as clean Markdown text: title, headings, paragraphs, lists, tables, links, form values, plus JSON-LD structured data. ' +
        'This is the first tool to use to understand a page. Give `ref` or `selector` to read only one element (e.g. a table). ' +
        'Long pages come in parts: call again with the `offset` named at the end of the answer. Never needs the page to be visible.',
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB_PROPERTY,
          ref: { type: 'string', description: 'Read only this element (ref from browser_snapshot / browser_find).' },
          selector: { type: 'string', description: 'Read only the first element matching this CSS selector.' },
          full: { type: 'boolean', description: 'Read the whole page even when a main content area was detected.' },
          links: { type: 'boolean', description: 'Include link addresses (default true).' },
          offset: { type: 'number', description: 'Continue a long text from this character position.' },
          maxChars: { type: 'number', description: `Characters per call (default ${DEFAULT_TEXT_CHARS}).` },
        },
      },
      handler: (args, context) =>
        onPage(args, context, 'browser_read', say('read'), async (page) => {
          const offset = Math.max(0, number(args.offset) ?? 0);
          const max = Math.min(Math.max(500, number(args.maxChars) ?? DEFAULT_TEXT_CHARS), MAX_TEXT_CHARS);
          const key = JSON.stringify([
            page.webContents.getURL(),
            args.ref ?? '',
            args.selector ?? '',
            flag(args.full),
            args.links !== false,
          ]);
          let body = offset > 0 ? page.cachedRead(key) : undefined;
          if (body === undefined) {
            const read = await page.read({
              ref: text(args.ref),
              selector: text(args.selector),
              full: flag(args.full),
              links: args.links !== false,
            });
            const parts = [`# ${read.title || '(no title)'}`, `URL: ${read.url}`];
            if (read.description) parts.push(`Description: ${read.description}`);
            if (read.mainOnly)
              parts.push('(Main content only. Pass full=true for the whole page, including navigation and footer.)');
            parts.push('', read.markdown || '(the page shows no text)');
            if (read.jsonLd?.length) parts.push('', 'Structured data (JSON-LD):', ...read.jsonLd);
            body = parts.join('\n');
            page.cacheRead(key, body);
          }
          return ok(pageOf(body, offset, max, 'browser_read'));
        }),
    },
    {
      name: 'browser_snapshot',
      description:
        'List everything on the page that can be clicked or filled — buttons, links, fields, check boxes, selects — each with a ref, role, name and state, ' +
        'including elements inside iframes and shadow DOM. Use the refs with browser_act. From the second call on, only what changed since the last snapshot is returned ' +
        '(old refs stay valid); pass full=true for the complete list. To look for one specific element, browser_find is cheaper.',
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB_PROPERTY,
          full: {
            type: 'boolean',
            description: 'Return the complete list instead of the changes since the last snapshot.',
          },
          ref: { type: 'string', description: 'Only elements inside this element.' },
          selector: {
            type: 'string',
            description: 'Only elements inside the first element matching this CSS selector.',
          },
          viewport: { type: 'boolean', description: 'Only elements currently in the visible part of the page.' },
        },
      },
      handler: (args, context) =>
        onPage(args, context, 'browser_snapshot', say('snapshot'), async (page, tab) => {
          const { snapshot, delta } = await page.snapshot({
            full: flag(args.full),
            ref: text(args.ref),
            selector: text(args.selector),
            viewport: flag(args.viewport),
          });
          remember(
            tab.id,
            snapshot.frames.flatMap((frame) => frame.items)
          );
          return ok(delta ? deltaText(snapshot, delta) : snapshotText(snapshot));
        }),
    },
    {
      name: 'browser_find',
      description:
        'Find elements by visible text / accessible name, by role, or by CSS selector, and get their refs for browser_act. ' +
        'Cheaper than a full snapshot when you know what you are looking for (e.g. text="Sign in", role="button").',
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB_PROPERTY,
          text: { type: 'string', description: 'Text or name to look for (case-insensitive, "contains").' },
          role: {
            type: 'string',
            description: 'Role to look for: button, link, textbox, checkbox, radio, combobox, tab, menuitem…',
          },
          selector: { type: 'string', description: 'CSS selector instead of text / role.' },
          exact: { type: 'boolean', description: 'The text must match completely.' },
          limit: { type: 'number', description: 'Most matches to return (default 20).' },
        },
      },
      handler: (args, context) => {
        const query = locatorOf(args);
        if (!query.text && !query.role && !query.selector)
          return Promise.resolve(fail('browser_find needs text, role or selector.'));
        return onPage(
          args,
          context,
          'browser_find',
          say('find', { target: `${query.role ?? ''} ${targetLabel(query)}`.replace(/\s+/g, ' ').trim() }),
          async (page, tab) => {
            const found = await page.find({
              ...query,
              field: undefined,
              limit: Math.min(number(args.limit) ?? 20, 100),
            });
            remember(tab.id, found.items);
            if (!found.items.length)
              return ok(
                'No matching element. Try other words, a role, or browser_snapshot to see what is on the page.'
              );
            const lines = found.items.map(elementLine);
            if (found.total > found.items.length)
              lines.push(`… ${found.total - found.items.length} more matches not shown.`);
            return ok(lines.join('\n'));
          }
        );
      },
    },
    {
      name: 'browser_act',
      description:
        'Do one or several steps on the page in a single call. Each step: {action, target, …}. Target an element by `ref` (best), or by `text` (+ optional `role`), or `selector`. ' +
        "Actions: click · fill (replace a field's value) · type (add text at the end; slowly=true sends single key strokes) · select (option by label or value) · check (checked=false to uncheck) · " +
        'press (key: "Enter", "Tab", "Escape", "Control+A"…) · hover · scroll (to an element, or to="top"/"bottom", or dy pixels) · upload (files=[absolute paths]) · ' +
        'wait (text="Saved" / a target / url="*/done*" / idle=true / ms=500; gone=true waits for it to disappear). ' +
        'Every step waits by itself until its element exists, is visible, enabled, has stopped moving and is not covered — do not add waits before clicks. ' +
        "The answer lists each step's result and what changed on the page (address, title, new and removed text and elements, dialogs), so you normally do not need to read the page again. " +
        'A failing step stops the run and says why, with the closest matching elements.',
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB_PROPERTY,
          steps: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              properties: {
                action: {
                  type: 'string',
                  enum: ['click', 'fill', 'type', 'select', 'check', 'press', 'hover', 'scroll', 'wait', 'upload'],
                },
                ...LOCATOR_PROPERTIES,
                value: { description: 'Text for fill / type; option label or value (or a list of them) for select.' },
                checked: { type: 'boolean', description: 'check: wanted state (default true).' },
                key: { type: 'string', description: 'press: the key, e.g. "Enter" or "Control+A".' },
                double: { type: 'boolean', description: 'click: double click.' },
                slowly: { type: 'boolean', description: 'type: one key stroke at a time.' },
                to: { type: 'string', enum: ['top', 'bottom'], description: 'scroll: jump to the top or bottom.' },
                dy: { type: 'number', description: 'scroll: pixels down (negative = up).' },
                url: {
                  type: 'string',
                  description: 'wait: until the address matches (substring, or with * wildcards).',
                },
                idle: { type: 'boolean', description: 'wait: until the network is quiet.' },
                ms: { type: 'number', description: 'wait: plain milliseconds (rarely needed).' },
                gone: { type: 'boolean', description: 'wait: until the text / element is gone.' },
                files: { type: 'array', items: { type: 'string' }, description: 'upload: absolute file paths.' },
                timeoutMs: {
                  type: 'number',
                  description: 'How long this step may wait for its element (default 8000).',
                },
              },
              required: ['action'],
            },
          },
          dialog: {
            type: 'string',
            enum: ['accept', 'dismiss'],
            description: 'How to answer alert / confirm dialogs the steps trigger (default accept).',
          },
        },
        required: ['steps'],
      },
      handler: (args, context) => {
        const steps = (Array.isArray(args.steps) ? args.steps : []).filter(
          (step): step is ActStep => !!step && typeof step === 'object' && typeof (step as ActStep).action === 'string'
        );
        if (!steps.length)
          return Promise.resolve(fail('browser_act needs steps: a list like [{"action":"click","text":"Sign in"}].'));
        if (steps.some((step) => step.action === 'submit'))
          return Promise.resolve(
            fail('Unknown action "submit": click the submit button, or use browser_fill_form with submit=true.')
          );
        return act(args, context, 'browser_act', steps, (tab) => actSummary(steps, isSecretRef(tab.id)));
      },
    },
    {
      name: 'browser_fill_form',
      description:
        "Fill a whole form in one call. `fields` is a list of {name, value}: `name` is the field's label, placeholder, name or id (or give `ref`). " +
        'Text fields are filled, selects choose the option, check boxes take true / false, radio groups take the label of the choice. ' +
        "submit=true then presses the form's submit button. The answer says what each field did and what changed on the page.",
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB_PROPERTY,
          fields: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Label, placeholder, name or id of the field.' },
                ref: { type: 'string', description: 'Field ref from browser_snapshot, instead of name.' },
                selector: { type: 'string', description: 'CSS selector of the field, instead of name.' },
                value: {
                  description: 'Text, option label, true / false for a check box, or the choice of a radio group.',
                },
              },
              required: ['value'],
            },
          },
          submit: { type: 'boolean', description: 'Press the submit button of the form afterwards.' },
        },
        required: ['fields'],
      },
      handler: (args, context) => {
        // A list of { name, value }; a plain { label: value } object is accepted too.
        const rows: Args[] = Array.isArray(args.fields)
          ? (args.fields as Args[])
          : args.fields && typeof args.fields === 'object'
            ? Object.entries(args.fields as Args).map(([name, value]): Args => ({ name, value }))
            : [];
        const steps: ActStep[] = [];
        for (const row of rows) {
          if (!row || typeof row !== 'object') continue;
          const target = locatorOf({ ref: row.ref, selector: row.selector, field: row.name ?? row.field ?? row.label });
          if (!hasLocator(target))
            return Promise.resolve(fail('Every field needs a name (its label), a ref or a selector.'));
          const value = row.value;
          steps.push({
            ...target,
            action: 'fill',
            value: Array.isArray(value) ? value.map(String) : String(value ?? ''),
            ...(typeof value === 'boolean' ? { checked: value } : {}),
          });
        }
        if (!steps.length)
          return Promise.resolve(
            fail('browser_fill_form needs fields: a list like [{"name":"Email","value":"a@b.c"}].')
          );
        const submit = flag(args.submit);
        if (submit) {
          const last = steps[steps.length - 1];
          steps.push({ action: 'submit', ref: last.ref, selector: last.selector, field: last.field });
        }
        return act(args, context, 'browser_fill_form', steps, () => formSummary(rows.length, submit));
      },
    },
    {
      name: 'browser_navigate',
      description:
        'Open an address in the tab, or go back / forward / reload. Waits for the page to load and returns the final address, title and HTTP status. ' +
        'Then use browser_read or browser_find to look at the page.',
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB_PROPERTY,
          url: { type: 'string', description: 'Address to open (http / https).' },
          action: { type: 'string', enum: ['back', 'forward', 'reload'], description: 'Instead of url.' },
        },
      },
      handler: (args, context) => {
        const url = text(args.url);
        const action = text(args.action);
        if (!url && !(action === 'back' || action === 'forward' || action === 'reload'))
          return Promise.resolve(fail('browser_navigate needs url, or action = back / forward / reload.'));
        const target = url ? normalizeUrl(url, 'agent') : undefined;
        if (url && !target)
          return Promise.resolve(fail(`"${url}" is not an address that can be opened (only http and https pages).`));
        const summary = target ? say('open', { url: shortUrl(target) }) : say(action as 'back' | 'forward' | 'reload');
        return onPage(args, context, 'browser_navigate', summary, async (page, tab) => {
          const done = await page.navigate(target ? { type: 'url', url: target } : { type: action as 'back' });
          const lines = [`Tab ${tab.id}: ${done.title || '(no title)'}`, `URL: ${done.url}`];
          if (done.status !== undefined) lines.push(`HTTP status: ${done.status}`);
          if (done.loading)
            lines.push('The page is still loading; a wait step in browser_act can wait for what you need.');
          if (done.error) lines.push(`Problem: ${done.error}`);
          return done.error ? fail(lines.join('\n')) : ok(lines.join('\n'));
        });
      },
    },
    {
      name: 'browser_tabs',
      description:
        'Manage the tabs of this conversation: list them, open a new one (optionally with a url), activate one (make it the current tab), or close one. ' +
        'Popups a page opens appear here as child tabs. Tabs keep working when the browser panel is closed.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'open', 'activate', 'close'], description: 'Default: list.' },
          tab: { type: 'string', description: 'Tab id for activate / close.' },
          url: { type: 'string', description: 'Address for open.' },
        },
      },
      handler: async (args, context) => {
        const action = text(args.action) ?? 'list';
        const list = (): string => {
          // Only the caller's own tabs: the person's tabs and other conversations' tabs are not an agent's business.
          const own = core.tabs(context.groupId).map((tab) => line(tab, context));
          return own.join('\n') || 'No tabs are open. browser_navigate or browser_tabs action=open opens one.';
        };
        if (action === 'list') return ok(list());
        if (action === 'open') {
          const tab = await core.openTab(context.groupId, {
            url: text(args.url),
            activate: true,
            actor: 'agent',
            worker: context.worker,
          });
          return ok(`Opened ${line(tab, context)}\n\nAll tabs:\n${list()}`);
        }
        const wanted = text(args.tab);
        const tab = wanted ? core.tab(wanted) : undefined;
        if (!allowed(tab, context)) return fail(`${action} needs the id of a tab of this conversation.\n${list()}`);
        if (action === 'activate') {
          core.activateTab(tab.id, context.worker);
          return ok(`Current tab: ${line(core.tab(tab.id) ?? tab, context)}`);
        }
        if (action === 'close') {
          if (context.worker && tab.worker && tab.worker !== context.worker)
            return fail('Another member of this group chat works in that tab; it is not yours to close.');
          await core.closeTab(tab.id, 'agent');
          return ok(`Closed ${tab.id}.\n${list()}`);
        }
        return fail('Unknown action. Use list, open, activate or close.');
      },
    },
    {
      name: 'browser_network',
      description:
        'The network requests of the tab, recorded all the time. Without `id`: list recent requests (method, status, type, size, address) — data requests (XHR / fetch) and documents by default. ' +
        'With `id`: return that response body as it came (JSON stays JSON). This is the best way to get the data behind a page: find the API call the page made and take its JSON.',
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB_PROPERTY,
          id: { type: 'string', description: 'Request id from the list (e.g. "n42") to get its response body.' },
          url: { type: 'string', description: 'List only requests whose address contains this.' },
          method: { type: 'string', description: 'List only this HTTP method.' },
          type: { type: 'string', description: 'List only this type: xhr, fetch, document, script, image…' },
          all: { type: 'boolean', description: 'Include images, fonts, styles and scripts in the list.' },
          since: { type: 'string', description: 'List only requests after this id.' },
          limit: { type: 'number', description: 'Most requests to list (default 50, newest last).' },
          offset: { type: 'number', description: 'Continue a long body from this character position.' },
          maxChars: { type: 'number', description: `Characters of body per call (default ${DEFAULT_TEXT_CHARS}).` },
        },
      },
      handler: (args, context) => {
        const id = text(args.id);
        return onPage(
          args,
          context,
          'browser_network',
          id ? say('networkRead', { id }) : say('networkList'),
          async (page) => {
            if (!id) {
              const { entries, total } = page.network.list({
                url: text(args.url),
                method: text(args.method),
                type: text(args.type),
                all: flag(args.all),
                since: text(args.since),
                limit: Math.min(number(args.limit) ?? 50, 200),
              });
              if (!entries.length) return ok('No matching requests recorded for this tab yet.');
              const head =
                total > entries.length ? [`Showing the newest ${entries.length} of ${total} matching requests.`] : [];
              return ok([...head, ...entries.map(networkLine), '', 'Pass id to get a response body.'].join('\n'));
            }
            const entry = page.network.get(id);
            if (!entry)
              return fail(`No request ${id} in the record. Call browser_network without id to list requests.`);
            const body = await page.network.body(id);
            const max = Math.min(Math.max(500, number(args.maxChars) ?? DEFAULT_TEXT_CHARS), MAX_TEXT_CHARS);
            const head = [networkLine(entry)];
            if (entry.postData) head.push(`Request body: ${clip(entry.postData, 1000)}`);
            if (body.base64) head.push('(binary body, base64)');
            if (body.truncated) head.push('(body cut off at the size limit of the record)');
            const content = body.base64 ? body.text : bodyText(body.text, entry.mimeType);
            return ok(
              `${head.join('\n')}\n\n${pageOf(content, Math.max(0, number(args.offset) ?? 0), max, 'browser_network')}`
            );
          }
        );
      },
    },
    {
      name: 'browser_console',
      description:
        'What the page wrote to its console and the errors it threw (script errors, failed requests, blocked content), recorded all the time. ' +
        'Use it to find out why a page misbehaves. Each line: id, level, text, source.',
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB_PROPERTY,
          level: {
            type: 'string',
            enum: ['debug', 'info', 'warning', 'error'],
            description: 'Lowest level to list (default info).',
          },
          since: { type: 'number', description: 'List only entries after this id.' },
          limit: { type: 'number', description: 'Most entries to list (default 50, newest last).' },
          clear: { type: 'boolean', description: 'Empty the record after listing.' },
        },
      },
      handler: (args, context) =>
        onPage(args, context, 'browser_console', say('console'), async (page) => {
          const wanted = text(args.level);
          const level = wanted === 'debug' || wanted === 'warning' || wanted === 'error' ? wanted : 'info';
          const { entries, total } = page.console({
            level,
            since: number(args.since),
            limit: Math.min(number(args.limit) ?? 50, 200),
            clear: flag(args.clear),
          });
          if (!entries.length) return ok('The page has written nothing to its console at this level.');
          const head = total > entries.length ? [`Showing the newest ${entries.length} of ${total} entries.`] : [];
          const lines = entries.map(
            (entry) =>
              `c${entry.id} ${entry.level}: ${clip(entry.text, 600)}${entry.source ? ` (${shortUrl(entry.source)})` : ''}`
          );
          return ok([...head, ...lines].join('\n'));
        }),
    },
    {
      name: 'browser_request',
      description:
        "Send an HTTP request straight to a website with the browser's sign-in state (its cookies), without opening a page, and get the response. " +
        'Use it to call the JSON APIs a site uses (see browser_network for which ones). GET by default; other methods are carried out as asked, so only send requests that change data when the task calls for it.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'http / https address.' },
          method: { type: 'string', description: 'GET (default), POST, PUT, PATCH, DELETE…' },
          headers: { type: 'object', description: 'Extra request headers.' },
          body: { description: 'Request body: a string, or an object that is sent as JSON.' },
          maxChars: {
            type: 'number',
            description: `Most characters of the response body to return (default ${DEFAULT_TEXT_CHARS}).`,
          },
        },
        required: ['url'],
      },
      handler: async (args, context) => {
        const url = text(args.url);
        if (!url || !/^https?:\/\//i.test(url)) return fail('browser_request needs an http or https url.');
        const method = (text(args.method) ?? 'GET').toUpperCase();
        const headers: Record<string, string> = {};
        if (args.headers && typeof args.headers === 'object')
          for (const [key, value] of Object.entries(args.headers as Args)) headers[key] = String(value);
        let body: string | undefined;
        if (typeof args.body === 'string') body = args.body;
        else if (args.body !== undefined && args.body !== null) {
          body = JSON.stringify(args.body);
          if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type'))
            headers['content-type'] = 'application/json';
        }
        const changes = !/^(GET|HEAD|OPTIONS)$/.test(method);
        const max = Math.min(Math.max(500, number(args.maxChars) ?? DEFAULT_TEXT_CHARS), MAX_TEXT_CHARS);
        const summary = say(changes ? 'send' : 'request', { method, url: shortUrl(url) });
        const answer = await core.request(
          context.groupId,
          { actor: 'agent', tool: 'browser_request', summary },
          { url, method, headers, body, maxBytes: max * 4 }
        );
        const type = answer.headers['content-type'] ?? '';
        const content = answer.base64 ? answer.body : bodyText(answer.body, type);
        return {
          text: [
            `${method} ${answer.url}`,
            `Status: ${answer.status} ${answer.statusText}`.trim(),
            `Content-Type: ${type || '(none)'}`,
            ...(answer.base64 ? ['(binary body, base64)'] : []),
            ...(answer.truncated ? ['(response cut off at the size limit)'] : []),
            '',
            content.length > max
              ? `${content.slice(0, max)}\n\n[Cut at ${max} of ${content.length} characters; raise maxChars for more.]`
              : content,
          ].join('\n'),
          isError: answer.status >= 400,
        };
      },
    },
    {
      name: 'browser_eval',
      description:
        'Run JavaScript in the page and get the result as JSON. Give an expression (`document.title`) or a function body with `return`; `await` works. ' +
        'Good for pulling exactly the data you need out of the page (`[...document.querySelectorAll("tr")].map(...)`) or reading app state. The result is limited in size.',
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB_PROPERTY,
          code: { type: 'string', description: 'JavaScript expression, or statements with a return.' },
          timeoutMs: { type: 'number', description: 'Time limit (default 15000).' },
        },
        required: ['code'],
      },
      handler: (args, context) => {
        const code = text(args.code);
        if (!code) return Promise.resolve(fail('browser_eval needs code.'));
        return onPage(args, context, 'browser_eval', say('eval', { code: clip(code, 60) }), async (page) => {
          const result = await page.evaluate(code, Math.min(Math.max(1000, number(args.timeoutMs) ?? 15_000), 60_000));
          let out: string;
          if (result.value === undefined)
            out =
              result.type === 'undefined'
                ? 'undefined'
                : `(a ${result.type} that cannot be returned as JSON; return plain data instead)`;
          else out = typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 1);
          return ok(
            out.length > MAX_EVAL_CHARS
              ? `${out.slice(0, MAX_EVAL_CHARS)}\n\n[Cut at ${MAX_EVAL_CHARS} of ${out.length} characters; return less data.]`
              : out
          );
        });
      },
    },
    {
      name: 'browser_download',
      description:
        "Download a file with the browser's sign-in state and get its path on disk. Give `url`, or the element to click that starts the download (`ref` / `text` / `selector`). " +
        "Saved to `dir`, or the browser's downloads folder by default.",
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB_PROPERTY,
          url: { type: 'string', description: 'Address of the file.' },
          ...LOCATOR_PROPERTIES,
          dir: { type: 'string', description: 'Folder to save into (absolute path).' },
          filename: { type: 'string', description: 'File name to save as (default: the name the site gives).' },
          timeoutMs: { type: 'number', description: 'Time limit (default 120000).' },
        },
      },
      handler: (args, context) => {
        const url = text(args.url);
        const target = locatorOf(args);
        if (!url && !hasLocator(target))
          return Promise.resolve(fail('browser_download needs url, or the element that starts the download.'));
        const summary = url
          ? say('download', { target: shortUrl(url) })
          : say('downloadVia', { target: targetLabel(target) });
        return onPage(args, context, 'browser_download', summary, async (page, tab) => {
          const file = await core.download(tab.id, {
            url,
            dir: text(args.dir),
            filename: text(args.filename),
            timeoutMs: number(args.timeoutMs),
            trigger: url
              ? undefined
              : async () => {
                  const done = await page.act([{ ...target, action: 'click' }]);
                  if (!done.ok)
                    throw new Error(done.steps.find((step) => !step.ok)?.error ?? 'The element could not be clicked.');
                },
          });
          return ok(
            `Downloaded to: ${file.path}\nSize: ${file.bytes} bytes\nType: ${file.mimeType || 'unknown'}\nFrom: ${file.url}`
          );
        });
      },
    },
    {
      name: 'browser_ask_user',
      description:
        'Hand the page to the user when only a person can go on: signing in, a captcha, scanning a QR code, a two-factor code, or a decision that is theirs. ' +
        'The tab is shown to the user with your `prompt`; the call returns when they say they are done (or cancel, or time runs out). Then continue — look at the page again first. ' +
        'The user answers with a "Done" / "Cancel" button Workbarn shows above the page, so the prompt should say what to do on the page and not name any button. ' +
        'Never ask the user to type a password into the chat.',
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB_PROPERTY,
          prompt: {
            type: 'string',
            description: "What the user should do, in one or two short sentences, in the user's language.",
          },
          kind: {
            type: 'string',
            enum: ['login', 'captcha', 'confirm', 'other'],
            description: 'What kind of help (default other).',
          },
          timeoutSeconds: { type: 'number', description: 'How long to wait (default 300, at most 1800).' },
        },
        required: ['prompt'],
      },
      handler: (args, context) => {
        const prompt = text(args.prompt);
        if (!prompt) return Promise.resolve(fail('browser_ask_user needs a prompt for the user.'));
        const kind =
          (['login', 'captcha', 'confirm', 'other'] as const).find((item) => item === args.kind) ??
          ('other' as AttentionKind);
        return onPage(
          args,
          context,
          'browser_ask_user',
          say('askUser', { prompt: clip(prompt, 80) }),
          async (page, tab) => {
            const outcome = await core.ask(tab.id, {
              prompt,
              kind,
              timeoutMs: (number(args.timeoutSeconds) ?? 300) * 1000,
            });
            const where = `Tab ${tab.id} is now at: ${page.webContents.getTitle() || '(no title)'} — ${page.webContents.getURL()}`;
            if (outcome === 'done')
              return ok(
                `The user says it is done. ${where}\nLook at the page (browser_read / browser_find) before you continue.`
              );
            if (outcome === 'cancelled')
              return fail(
                `The user declined. ${where}\nDo not retry; tell the user what is needed or go on without it.`
              );
            return fail(
              `The user did not respond in time. ${where}\nTell the user in your reply what you need them to do, then try again when they answer.`
            );
          }
        );
      },
    },
    {
      name: 'browser_capture',
      description:
        'Take a picture of the page (or of one element with `ref`). Use this ONLY when the task truly needs to see pixels (a chart, a layout, an image). ' +
        'Do NOT use it to read text or to find something to click — browser_read, browser_find and browser_snapshot do that faster, cheaper and more reliably. ' +
        'Fails when the tab is not on a visible surface.',
      inputSchema: {
        type: 'object',
        properties: {
          tab: TAB_PROPERTY,
          ref: { type: 'string', description: 'Capture only this element.' },
          fullPage: { type: 'boolean', description: 'Capture the whole page, not only the visible part.' },
        },
      },
      handler: (args, context) =>
        onPage(args, context, 'browser_capture', say('capture'), async (page) => {
          const image = await page.capture({ ref: text(args.ref), fullPage: flag(args.fullPage) });
          return { text: `Picture of ${page.webContents.getURL()}`, images: [image] };
        }),
    },
  ];

  // A thrown error becomes an error answer the agent can read, never a broken call.
  return tools.map((tool) => ({
    ...tool,
    handler: async (args, context) => {
      try {
        return await tool.handler(args ?? {}, context);
      } catch (error) {
        return fail((error as Error)?.message ?? String(error));
      }
    },
  }));
}
