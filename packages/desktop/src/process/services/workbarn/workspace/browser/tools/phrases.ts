/**
 * The words of the one-line activity summaries (`click "Sign in"`, `read page`), by key. The browser's tools only
 * name a phrase and its values; which language it comes out in is decided by the translator the app installs
 * (`setSay`). Without one — unit tests, the standalone build check — the lines are the English ones below.
 *
 * This file imports nothing, so everything that makes a summary (tools, core, vault) can use it.
 */

/** English templates. The interface's translations live under `preview.nativeBrowser.step.<key>`. */
export const PHRASES = {
  // What a tool does on a page.
  read: 'read page',
  snapshot: 'list page elements',
  find: 'find {{target}}',
  open: 'open {{url}}',
  reload: 'reload the page',
  back: 'go back',
  forward: 'go forward',
  stop: 'stop loading',
  networkList: 'list network requests',
  networkRead: 'read response {{id}}',
  console: 'read the page console',
  request: 'request {{method}} {{url}}',
  send: 'send {{method}} {{url}} (may change data)',
  eval: 'run script: {{code}}',
  download: 'download {{target}}',
  downloadVia: 'download via {{target}}',
  askUser: 'ask the user: {{prompt}}',
  capture: 'take a picture of the page',
  // The steps of browser_act.
  act: 'act',
  click: 'click {{target}}',
  hover: 'hover {{target}}',
  fill: 'fill {{target}} = {{value}}',
  type: 'type {{target}} = {{value}}',
  select: 'select {{value}} in {{target}}',
  check: 'check {{target}}',
  uncheck: 'uncheck {{target}}',
  press: 'press {{key}}',
  pressOn: 'press {{key}} on {{target}}',
  scroll: 'scroll {{target}}',
  scrollTop: 'scroll top',
  scrollBottom: 'scroll bottom',
  scrollPage: 'scroll page',
  waitFor: 'wait for {{target}}',
  waitGone: 'wait for {{target}} to go away',
  waitUrl: 'wait for URL {{url}}',
  waitIdle: 'wait for the network',
  waitMs: 'wait {{ms}} ms',
  upload: 'upload {{count}} file(s) to {{target}}',
  // browser_fill_form.
  fillForm: 'fill form ({{count}} fields)',
  fillFormOne: 'fill form (1 field)',
  fillFormSubmit: 'fill form ({{count}} fields) and submit',
  fillFormOneSubmit: 'fill form (1 field) and submit',
  // Vault and tabs.
  signIn: 'sign in as {{account}} (saved login)',
  close: 'close {{title}}',
  closeTab: 'close tab',
} as const;

export type PhraseKey = keyof typeof PHRASES;
export type PhraseParams = Record<string, string | number>;
/** Gives the line for a phrase. An empty answer means "not translated": the English line is used. */
export type Say = (key: PhraseKey, params?: PhraseParams) => string;

/**
 * Puts the values into the `{{name}}` places of a template. One pass over the template only: a value (page text,
 * an address, a script) is never read as a template itself.
 */
export function fillTemplate(template: string, params: PhraseParams = {}): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, name: string) => String(params[name] ?? ''));
}

export const defaultSay: Say = (key, params) => fillTemplate(PHRASES[key], params);

let translator: Say = defaultSay;

/** Installs the translator of the running app; without an argument the English lines are back. */
export function setSay(next: Say = defaultSay): void {
  translator = next;
}

/** The line for a phrase in the installed language, in English when the translator has none or fails. */
export const say: Say = (key, params) => {
  try {
    const line = translator(key, params);
    if (typeof line === 'string' && line !== '') return line;
  } catch {
    // A broken translation must never break a browser operation.
  }
  return defaultSay(key, params);
};
