/**
 * Types of the page engine: what the tools ask of one page and what they get back. Everything here is plain data,
 * so the formatting and the tools can be tested without a browser.
 */

/** How a step names the element it works on. One of `ref`, `selector`, `text`, `field`. */
export type Locator = {
  /** Element id from a snapshot / find result, e.g. `e12` or `f1e3` (inside frame f1). */
  ref?: string;
  /** CSS selector; pierces open shadow roots. */
  selector?: string;
  /** Visible text or accessible name of the element. */
  text?: string;
  /** Form field by its label, placeholder, `name` or `id`. */
  field?: string;
  /** Narrows `text` to a role (`button`, `link`, `textbox`, …). */
  role?: string;
  /** `text` / `field` must match completely instead of "contains". */
  exact?: boolean;
  /** Which match to take when several fit (0 = first). */
  nth?: number;
};

export type ActAction =
  | 'click'
  | 'type'
  | 'fill'
  | 'select'
  | 'check'
  | 'press'
  | 'hover'
  | 'scroll'
  | 'wait'
  | 'upload'
  | 'submit';

export type ActStep = Locator & {
  action: ActAction;
  /** Text for `type` / `fill`, option value or label for `select`. */
  value?: string | string[];
  /** Wanted state for `check` (default true). */
  checked?: boolean;
  /** Key for `press`, e.g. `Enter`, `Control+A`. */
  key?: string;
  /** `click`: double click. */
  double?: boolean;
  /** `type`: send real key strokes one by one (for widgets that listen to keys). */
  slowly?: boolean;
  /** `scroll`: `top`, `bottom`, or pixels down (negative = up). */
  to?: 'top' | 'bottom';
  dy?: number;
  /** `wait`: a URL pattern (`*` wildcard), network idle, plain milliseconds, or — with a locator — the element. */
  url?: string;
  idle?: boolean;
  ms?: number;
  /** `wait`: wait until the text / element is gone instead. */
  gone?: boolean;
  /** `upload`: absolute file paths. */
  files?: string[];
  timeoutMs?: number;
};

/** One element as the page reports it. Password values never leave the page: `secret` + `filled` only. */
export type ElementInfo = {
  ref: string;
  role: string;
  name: string;
  tag: string;
  type?: string;
  value?: string;
  secret?: boolean;
  filled?: boolean;
  checked?: boolean | 'mixed';
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  required?: boolean;
  readonly?: boolean;
  focused?: boolean;
  href?: string;
  options?: string[];
  /** Nearest dialog / form / landmark, and table row, to tell equal names apart. */
  context?: string;
  offscreen?: boolean;
  /** Text of a non-interactive match (find by text). */
  text?: string;
};

/** One frame of the page. `key` is '' for the main frame and `f1`, `f2`… for the others (the prefix of their refs). */
export type FrameInfo = { key: string; frameId: string; sessionId?: string; url: string; parentId?: string };

export type SnapshotFrame = { key: string; url: string; items: ElementInfo[]; truncated: number };
export type Snapshot = { url: string; title: string; frames: SnapshotFrame[] };

export type ReadResult = {
  url: string;
  title: string;
  markdown: string;
  /** The page has more than was read (only the main content was taken). */
  mainOnly?: boolean;
  jsonLd?: string[];
  description?: string;
};

export type StepResult = {
  index: number;
  action: ActAction;
  /** What was acted on, already safe to show (no typed secrets). */
  target: string;
  ok: boolean;
  /** `input` = real input events, `js` = script-level fallback. */
  method?: 'input' | 'js';
  note?: string;
  error?: string;
  candidates?: ElementInfo[];
};

/** One line the page wrote to its console, or an error it threw. */
export type ConsoleEntry = {
  id: number;
  at: number;
  level: 'debug' | 'info' | 'warning' | 'error';
  text: string;
  source?: string;
};
export type DialogInfo = { type: string; message: string; handled: 'accepted' | 'dismissed' };

/** What the page looked like at one moment; two of them make the "what changed" report. */
export type PageDigest = {
  url: string;
  title: string;
  documentId: string;
  lines: string[];
  items: Map<string, string>;
};

export type PageChange = {
  /** The steps closed the tab's page. */
  closed?: boolean;
  navigated: boolean;
  url: string;
  title: string;
  urlChanged: boolean;
  titleChanged: boolean;
  addedText: string[];
  removedText: string[];
  addedItems: string[];
  removedItems: string[];
  changedItems: string[];
  dialogs: DialogInfo[];
};

export type ActResult = { steps: StepResult[]; change: PageChange; ok: boolean };

export type NetworkEntry = {
  id: string;
  requestId: string;
  sessionId?: string;
  method: string;
  url: string;
  type: string;
  status?: number;
  mimeType?: string;
  size?: number;
  startedAt: number;
  finishedAt?: number;
  failed?: string;
  postData?: string;
  body?: { text: string; base64: boolean; truncated: boolean };
};

export type NetworkFilter = {
  url?: string;
  method?: string;
  type?: string;
  /** Include images, fonts, styles, media (left out by default). */
  all?: boolean;
  /** Only requests after this entry id. */
  since?: string;
  limit?: number;
};

export type NavigateResult = { url: string; title: string; status?: number; loading: boolean; error?: string };

export type RequestOptions = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  maxBytes?: number;
  timeoutMs?: number;
};
export type RequestResult = {
  url: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  bytes: number;
  truncated: boolean;
  base64: boolean;
};

export class StaleRefError extends Error {
  constructor(ref: string) {
    super(
      `Element ${ref} is gone: the ref is no longer valid (the element was removed or the page changed). ` +
        'Call browser_snapshot or browser_find to get a current ref.'
    );
    this.name = 'StaleRefError';
  }
}
