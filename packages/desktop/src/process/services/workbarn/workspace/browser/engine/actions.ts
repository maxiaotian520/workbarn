/**
 * Carries out the steps of `browser_act` on a page. Every step first waits until its element is there, visible,
 * enabled, at rest and not covered. Real input events are used when the page can take them; when it cannot (the page
 * is on no visible surface) or the click did not reach the element, the step falls back to a script-level action
 * and says so. Nothing here looks at pixels.
 */

import fs from 'node:fs';
import { isContextGone } from './cdp';
import { clip, diffDigest, urlMatches } from './format';
import { parseKey, type KeyStroke } from './keys';
import type { PageEngine } from './PageEngine';
import {
  StaleRefError,
  type ActResult,
  type ActStep,
  type ElementInfo,
  type FrameInfo,
  type Locator,
  type StepResult,
} from './types';

const DEFAULT_STEP_TIMEOUT_MS = 8000;
const MAX_STEP_TIMEOUT_MS = 60_000;
const INPUT_TIMEOUT_MS = 3000;
const HIGHLIGHT_WAIT_MS = 100;

type Check = {
  gone?: boolean;
  ok: boolean;
  reason?: string;
  hidden: boolean;
  secret: boolean;
  tag: string;
  type: string;
  editable: boolean;
  desc: string;
  name: string;
  role: string;
  x: number;
  y: number;
};
type Probe = { gone?: boolean; ref?: string; total?: number; others?: ElementInfo[]; check?: Check };
type Armed = { down: boolean; click: boolean; hit: boolean; key: boolean; move: boolean; other: string };
type Outcome = Pick<StepResult, 'target' | 'method' | 'note'>;
type Resolved = { frame: FrameInfo; ref: string; check: Check; others: ElementInfo[] };
type Need = { editable?: boolean; hit?: boolean; enabled?: boolean; attachedOnly?: boolean };

/** A step failure with, when it helps, the elements the agent may have meant. */
export class ActError extends Error {
  constructor(
    message: string,
    readonly candidates?: ElementInfo[]
  ) {
    super(message);
    this.name = 'ActError';
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const noop = (): undefined => undefined;

const timeoutOf = (step: ActStep): number =>
  Math.min(Math.max(0, step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS), MAX_STEP_TIMEOUT_MS);

export const hasLocator = (step: Locator): boolean =>
  !!(step.ref || step.selector || step.text !== undefined || step.field !== undefined);

/** A locator in words, for messages. */
export function locatorText(locator: Locator): string {
  if (locator.ref) return locator.ref;
  if (locator.selector) return `selector ${locator.selector}`;
  if (locator.field !== undefined) return `field "${clip(locator.field, 60)}"`;
  if (locator.text !== undefined) return `${locator.role ?? 'element'} "${clip(locator.text, 60)}"`;
  return locator.role ?? '';
}

const targetText = (check: Check): string => (check.secret ? `password field "${check.name}"` : check.desc);

const truthy = (value: unknown): boolean => !/^(false|0|no|off|unchecked|)$/i.test(String(value ?? '').trim());

/**
 * Finds the element of a locator and waits until it can be used. A ref that is gone fails at once (it never comes
 * back); anything else is polled until the time is up.
 */
async function resolve(engine: PageEngine, locator: Locator, timeoutMs: number, need: Need = {}): Promise<Resolved> {
  const deadline = Date.now() + timeoutMs;
  const query = {
    ref: locator.ref,
    selector: locator.selector,
    text: locator.text,
    field: locator.field,
    role: locator.role,
    exact: locator.exact,
    nth: locator.nth,
    hidden: need.attachedOnly,
  };
  let last: Resolved | undefined;
  for (let round = 0; ; round += 1) {
    try {
      const frames = await engine.frames();
      const targets = locator.ref
        ? [engine.frameOfRef(locator.ref, frames)]
        : locator.selector
          ? frames.slice(0, 1)
          : frames;
      for (const frame of targets) {
        const probe = await engine.call<Probe>(frame, 'probe', [query, need]);
        if (probe.gone) throw new StaleRefError(locator.ref ?? '');
        if (!probe.ref || !probe.check || probe.check.gone) continue;
        const found = { frame, ref: probe.ref, check: probe.check, others: probe.others ?? [] };
        if (probe.check.ok || need.attachedOnly) return found;
        last = found;
        break;
      }
    } catch (error) {
      if (error instanceof StaleRefError || !isContextGone(error)) throw error;
    }
    if (Date.now() >= deadline) break;
    await delay(round < 4 ? 50 : 100);
  }
  const waited = `waited ${(timeoutMs / 1000).toFixed(1)} s`;
  if (last)
    throw new ActError(
      `${targetText(last.check)} cannot be used: ${last.check.reason ?? 'it is not ready'} (${waited}).`
    );
  const near = await candidates(engine, locator);
  throw new ActError(
    `No element matches ${locatorText(locator)} (${waited}).${near.length ? '' : ' Call browser_snapshot to see what is on the page.'}`,
    near
  );
}

/** Looser matches to offer when a locator found nothing. */
async function candidates(engine: PageEngine, locator: Locator): Promise<ElementInfo[]> {
  const text = locator.text ?? locator.field;
  try {
    if (text) {
      const words = text.split(/\s+/).filter((word) => word.length > 2);
      for (const attempt of [text, ...words]) {
        const found = await engine.find({ text: attempt, limit: 5 });
        if (found.items.length) return found.items;
      }
    }
    if (locator.role) return (await engine.find({ role: locator.role, limit: 5 })).items;
  } catch {
    // Candidates are a courtesy.
  }
  return [];
}

const show = (engine: PageEngine, target: Resolved): Promise<unknown> =>
  Promise.race([engine.highlight(target.frame, target.ref), delay(HIGHLIGHT_WAIT_MS)]);

const input = (engine: PageEngine, method: string, params: Record<string, unknown>): Promise<unknown> =>
  engine.cdp.sendTo(undefined, method, params, INPUT_TIMEOUT_MS);

/** Reads what the armed listener saw; `null` when the frame went away (the click navigated). */
async function armedResult(
  engine: PageEngine,
  frame: FrameInfo,
  done: (state: Armed) => boolean
): Promise<Armed | null> {
  const deadline = Date.now() + 250;
  for (;;) {
    let state: Armed | null;
    try {
      state = await engine.call<Armed | null>(frame, 'armedState', [], 2000);
    } catch {
      return null;
    }
    if (!state) return null;
    if (done(state) || Date.now() >= deadline) {
      await engine.call(frame, 'disarm', [], 2000).catch(noop);
      return state;
    }
    await delay(25);
  }
}

/** Clicks with real mouse events when possible; reports which way was used. */
async function click(engine: PageEngine, target: Resolved, double = false): Promise<Pick<Outcome, 'method' | 'note'>> {
  const { frame, ref, check } = target;
  await show(engine, target);
  let note: string | undefined;
  if (!check.hidden) {
    const origin = await engine.frameOrigin(frame);
    const armed = origin ? await engine.call<{ ok?: boolean }>(frame, 'arm', [ref]).catch((): null => null) : null;
    if (origin && armed?.ok) {
      const zoom = engine.zoom();
      const point = { x: (origin.x + check.x) * zoom, y: (origin.y + check.y) * zoom };
      try {
        await input(engine, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
        for (let count = 1; count <= (double ? 2 : 1); count += 1) {
          await input(engine, 'Input.dispatchMouseEvent', {
            type: 'mousePressed',
            ...point,
            button: 'left',
            buttons: 1,
            clickCount: count,
          });
          await input(engine, 'Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            ...point,
            button: 'left',
            clickCount: count,
          });
        }
      } catch {
        // No answer from the page: decided below by what the page saw.
      }
      const seen = await armedResult(engine, frame, (state) => state.click || (state.down && !state.hit));
      if (!seen || (seen.hit && (seen.click || seen.down))) return { method: 'input' };
      if (seen.down)
        note = `the real click landed on ${seen.other || 'another element'}, so the element was clicked by script`;
    }
  }
  const done = await engine
    .call<{ gone?: boolean }>(frame, 'jsClick', [ref, { double }])
    .catch((error: unknown): { gone?: boolean } => {
      // The page went away under the click (it navigated): the click did its job.
      if (isContextGone(error)) return {};
      throw error;
    });
  if (done.gone) throw new StaleRefError(ref);
  return { method: 'js', note };
}

async function insertText(engine: PageEngine, text: string): Promise<boolean> {
  try {
    await engine.cdp.sendTo(undefined, 'Input.insertText', { text }, 5000);
    return true;
  } catch {
    return false;
  }
}

type ValueState = { gone?: boolean; same: boolean; empty: boolean; has: boolean; value?: string };

/** Puts a value into a field: check boxes, radio groups and selects are handled as what they are. */
async function fill(engine: PageEngine, step: ActStep, append: boolean): Promise<Outcome> {
  const value = Array.isArray(step.value) ? step.value.join(', ') : String(step.value ?? '');
  const target = await resolve(engine, step, timeoutOf(step), { editable: true, hit: false });
  const { frame, ref, check } = target;
  if (check.tag === 'select') return choose(engine, target, step.value ?? '');
  if (check.type === 'checkbox') return setChecked(engine, target, step.checked ?? truthy(step.value));
  if (check.type === 'radio') {
    if (step.value === undefined || /^(true|false|on|off)$/i.test(value)) return setChecked(engine, target, true);
    const pick = await engine.call<{ ref?: string; error?: string; options?: string[] }>(frame, 'radio', [ref, value]);
    if (!pick.ref)
      throw new ActError(`${pick.error ?? 'No such choice'}. Choices: ${(pick.options ?? []).join(' | ')}`);
    const choice = await resolve(engine, { ref: pick.ref }, timeoutOf(step), {});
    return setChecked(engine, choice, true);
  }
  await show(engine, target);
  const typed =
    /^(|text|search|url|tel|email|password|number)$/.test(check.type) || check.tag === 'textarea' || check.editable;
  let method: 'input' | 'js' = 'js';
  if (typed && value !== '') {
    const focus = await engine.call<{ focused?: boolean }>(frame, 'focus', [ref, { all: !append }]);
    if (focus.focused && (await insertText(engine, value))) {
      const state = await engine.call<ValueState>(frame, 'valueState', [ref, value]);
      if (state.same || (append && state.has)) method = 'input';
    }
  }
  if (method === 'js') {
    const done = await engine.call<{ gone?: boolean; error?: string }>(frame, 'setValue', [ref, value, { append }]);
    if (done.gone) throw new StaleRefError(ref);
    if (done.error) throw new ActError(done.error);
  }
  const after = await engine.call<ValueState>(frame, 'valueState', [ref, value]).catch((): null => null);
  const note =
    after && !after.same && !append && !check.secret && after.value !== undefined
      ? `the field now shows "${after.value}"`
      : undefined;
  return { target: targetText(check), method, note };
}

async function choose(engine: PageEngine, target: Resolved, value: string | string[]): Promise<Outcome> {
  await show(engine, target);
  const done = await engine.call<{ gone?: boolean; error?: string; options?: string[]; picked?: string[] }>(
    target.frame,
    'choose',
    [target.ref, value]
  );
  if (done.gone) throw new StaleRefError(target.ref);
  if (done.error) throw new ActError(`${done.error}${done.options ? `. Options: ${done.options.join(' | ')}` : ''}`);
  return { target: targetText(target.check), method: 'js', note: `selected ${(done.picked ?? []).join(', ')}` };
}

async function setChecked(engine: PageEngine, target: Resolved, want: boolean): Promise<Outcome> {
  const { frame, ref, check } = target;
  const read = (): Promise<{ checked: boolean; native: boolean }> => engine.call(frame, 'checkedState', [ref]);
  const before = await read();
  const name = targetText(check);
  if (before.checked === want) return { target: name, note: `already ${want ? 'checked' : 'not checked'}` };
  const ready = await resolve(engine, { ref }, DEFAULT_STEP_TIMEOUT_MS, {});
  const clicked = await click(engine, ready);
  if ((await read()).checked === want) return { target: name, ...clicked };
  if (!before.native) throw new ActError(`${name} did not change when clicked.`);
  const forced = await engine.call<{ error?: string }>(frame, 'setChecked', [ref, want]);
  if (forced.error) throw new ActError(forced.error);
  return { target: name, method: 'js' };
}

/** Sends a key with real key events; when the page does not see them, with synthetic ones. */
async function pressKey(
  engine: PageEngine,
  stroke: KeyStroke,
  frames: FrameInfo[],
  hidden: boolean
): Promise<'input' | 'js'> {
  if (!hidden) {
    await Promise.all(frames.map((frame) => engine.call(frame, 'arm', [null]).catch(noop)));
    const base = {
      key: stroke.key,
      code: stroke.code,
      windowsVirtualKeyCode: stroke.keyCode,
      nativeVirtualKeyCode: stroke.keyCode,
      modifiers: stroke.modifiers,
    };
    try {
      await input(engine, 'Input.dispatchKeyEvent', {
        ...base,
        type: stroke.text ? 'keyDown' : 'rawKeyDown',
        ...(stroke.text ? { text: stroke.text, unmodifiedText: stroke.text } : {}),
      });
      await input(engine, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
    } catch {
      // Decided below by what the page saw.
    }
    const seen = await Promise.all(
      frames.map((frame) => engine.call<Armed | null>(frame, 'disarm', [], 2000).catch((): 'gone' => 'gone'))
    );
    if (seen.some((state) => state === 'gone' || state?.key)) return 'input';
  }
  const focused = await Promise.all(
    frames.map((frame) =>
      engine.call<{ ready: string }>(frame, 'state').then(
        () => frame,
        (): null => null
      )
    )
  );
  // The frame that holds the focus is not known from outside; the main frame's active element leads to it.
  const frame = focused.find(Boolean);
  if (frame) await engine.call(frame, 'jsKey', [stroke]).catch(noop);
  return 'js';
}

async function pageHidden(engine: PageEngine): Promise<boolean> {
  try {
    return (await engine.call<{ hidden: boolean }>(await engine.mainFrame(), 'state')).hidden;
  } catch {
    return true;
  }
}

async function wait(engine: PageEngine, step: ActStep): Promise<Outcome> {
  const timeoutMs = step.timeoutMs === undefined ? 15_000 : timeoutOf(step);
  const deadline = Date.now() + timeoutMs;
  const until = async (label: string, test: () => Promise<boolean>): Promise<Outcome> => {
    for (;;) {
      if (await test().catch(() => false)) return { target: label };
      if (Date.now() >= deadline)
        throw new ActError(`Waited ${(timeoutMs / 1000).toFixed(1)} s for ${label}; it did not happen.`);
      await delay(100);
    }
  };
  if (step.ms !== undefined && !hasLocator(step) && !step.url && !step.idle) {
    await delay(Math.min(Math.max(0, step.ms), 30_000));
    return { target: `${step.ms} ms` };
  }
  if (step.url) return until(`URL ${step.url}`, async () => urlMatches(step.url ?? '', engine.webContents.getURL()));
  if (step.idle)
    return until(
      'the network to go quiet',
      async () => !engine.webContents.isLoading() && engine.network.quietFor() >= 500
    );
  if (step.text !== undefined && !step.role && !step.ref && !step.selector) {
    const text = step.text;
    return until(`text "${clip(text, 60)}"${step.gone ? ' to go away' : ''}`, async () => {
      const frames = await engine.frames();
      const seen = await Promise.all(
        frames.map((frame) => engine.call<boolean>(frame, 'hasText', [text]).catch(() => false))
      );
      return seen.some(Boolean) !== !!step.gone;
    });
  }
  if (!hasLocator(step)) throw new ActError('wait needs one of: text, ref, selector, url, idle, ms.');
  if (step.gone)
    return until(`${locatorText(step)} to go away`, async () => {
      try {
        const frames = await engine.frames();
        const targets = step.ref ? [engine.frameOfRef(step.ref, frames)] : frames;
        const probes = await Promise.all(targets.map((frame) => engine.call<Probe>(frame, 'locate', [step])));
        return probes.every((probe) => !probe.ref);
      } catch (error) {
        if (error instanceof StaleRefError) return true;
        throw error;
      }
    });
  const found = await resolve(engine, step, timeoutMs, { hit: false, enabled: false });
  return { target: targetText(found.check) };
}

async function runStep(engine: PageEngine, step: ActStep): Promise<Outcome> {
  switch (step.action) {
    case 'click': {
      const target = await resolve(engine, step, timeoutOf(step));
      const done = await click(engine, target, step.double);
      const others =
        target.others.length && !step.ref ? `${target.others.length} other element(s) also matched` : undefined;
      return {
        target: targetText(target.check),
        ...done,
        note: [done.note, others].filter(Boolean).join('; ') || undefined,
      };
    }
    case 'fill':
      return fill(engine, step, false);
    case 'type': {
      if (!hasLocator(step)) {
        const text = String(step.value ?? '');
        if (!(await insertText(engine, text)))
          throw new ActError('The page did not accept the text; give the field as ref or text.');
        return { target: 'the focused field', method: 'input' };
      }
      if (!step.slowly) return fill(engine, step, true);
      const target = await resolve(engine, step, timeoutOf(step), { editable: true, hit: false });
      await show(engine, target);
      await engine.call(target.frame, 'focus', [target.ref, {}]);
      const hidden = target.check.hidden;
      let method: 'input' | 'js' = 'input';
      for (const char of String(step.value ?? '')) {
        const typed = hidden ? false : await insertText(engine, char);
        if (!typed) {
          method = 'js';
          await engine.call(target.frame, 'setValue', [target.ref, char, { append: true }]);
        }
        await delay(15);
      }
      return { target: targetText(target.check), method };
    }
    case 'select': {
      const target = await resolve(engine, step, timeoutOf(step), { hit: false });
      return choose(engine, target, step.value ?? '');
    }
    case 'check': {
      const target = await resolve(engine, step, timeoutOf(step), { hit: false });
      return setChecked(engine, target, step.checked !== false);
    }
    case 'press': {
      if (!step.key) throw new ActError('press needs a key, e.g. "Enter".');
      let stroke: KeyStroke;
      try {
        stroke = parseKey(step.key);
      } catch (error) {
        throw new ActError((error as Error).message);
      }
      let hidden: boolean;
      let frames: FrameInfo[];
      let label = step.key;
      if (hasLocator(step)) {
        const target = await resolve(engine, step, timeoutOf(step), { hit: false });
        await engine.call(target.frame, 'focus', [target.ref, {}]);
        hidden = target.check.hidden;
        frames = [target.frame];
        label = `${step.key} on ${targetText(target.check)}`;
      } else {
        hidden = await pageHidden(engine);
        frames = await engine.frames();
      }
      return { target: label, method: await pressKey(engine, stroke, frames, hidden) };
    }
    case 'hover': {
      const target = await resolve(engine, step, timeoutOf(step));
      await show(engine, target);
      const origin = target.check.hidden ? null : await engine.frameOrigin(target.frame);
      if (
        origin &&
        (await engine.call<{ ok?: boolean }>(target.frame, 'arm', [target.ref]).catch((): null => null))?.ok
      ) {
        const zoom = engine.zoom();
        await input(engine, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: (origin.x + target.check.x) * zoom,
          y: (origin.y + target.check.y) * zoom,
        }).catch(noop);
        const seen = await armedResult(engine, target.frame, (state) => state.move);
        if (!seen || seen.move) return { target: targetText(target.check), method: 'input' };
      }
      await engine.call(target.frame, 'jsHover', [target.ref]);
      return { target: targetText(target.check), method: 'js' };
    }
    case 'scroll': {
      const options = { to: step.to, dy: step.dy };
      if (!hasLocator(step)) {
        const done = await engine.call<{ y: number; max: number }>(await engine.mainFrame(), 'scroll', [null, options]);
        return {
          target: step.to ?? (step.dy !== undefined ? `${step.dy} px` : 'page'),
          note: `now at ${done.y} of ${done.max} px`,
        };
      }
      const target = await resolve(engine, step, timeoutOf(step), { attachedOnly: true, hit: false, enabled: false });
      const done = await engine.call<{ gone?: boolean; y: number; max: number }>(target.frame, 'scroll', [
        target.ref,
        options,
      ]);
      if (done.gone) throw new StaleRefError(target.ref);
      return { target: targetText(target.check) };
    }
    case 'upload': {
      const files = step.files ?? [];
      if (!files.length) throw new ActError('upload needs files: a list of absolute file paths.');
      const missing = files.find((file) => !fs.existsSync(file));
      if (missing) throw new ActError(`File not found: ${missing}`);
      const target = await resolve(engine, step, timeoutOf(step), { attachedOnly: true, hit: false, enabled: false });
      if (target.check.type !== 'file') throw new ActError(`${targetText(target.check)} is not a file field.`);
      const objectId = await engine.objectId(target.frame, target.ref);
      if (!objectId) throw new StaleRefError(target.ref);
      await engine.cdp.sendTo(target.frame.sessionId, 'DOM.setFileInputFiles', { files, objectId });
      return { target: targetText(target.check), note: `${files.length} file(s) attached` };
    }
    case 'submit': {
      const target = await resolve(engine, step, timeoutOf(step), { attachedOnly: true, hit: false, enabled: false });
      const form = await engine.call<{ gone?: boolean; ref?: string; error?: string; direct?: boolean }>(
        target.frame,
        'submit',
        [target.ref]
      );
      if (form.gone) throw new StaleRefError(target.ref);
      if (form.error) throw new ActError(form.error);
      if (!form.ref) return { target: 'the form', method: 'js' };
      const button = await resolve(engine, { ref: form.ref }, timeoutOf(step));
      return { target: targetText(button.check), ...(await click(engine, button)) };
    }
    case 'wait':
      return wait(engine, step);
    default:
      throw new ActError(
        `Unknown action "${String((step as { action?: unknown }).action)}". Use click, type, fill, select, check, press, hover, scroll, wait or upload.`
      );
  }
}

/** Actions after which the page is given a moment to react before the next step looks for its element. */
const REACTIVE = new Set(['click', 'press', 'select', 'check', 'submit', 'fill', 'type']);

export async function runSteps(engine: PageEngine, steps: ActStep[]): Promise<ActResult> {
  engine.drainDialogs();
  const before = await engine.digest();
  const results: StepResult[] = [];
  for (const [index, step] of steps.entries()) {
    try {
      const outcome = await runStep(engine, step);
      results.push({ index, action: step.action, ok: true, ...outcome });
      if (index < steps.length - 1 && REACTIVE.has(step.action)) await engine.settle(1500);
    } catch (error) {
      results.push({
        index,
        action: step.action,
        target: locatorText(step),
        ok: false,
        error: (error as Error)?.message ?? String(error),
        candidates: error instanceof ActError ? error.candidates : undefined,
      });
      break;
    }
  }
  const ok = results.every((step) => step.ok);
  if (engine.webContents.isDestroyed()) {
    // The steps closed the page (a popup that closes itself after its button is pressed).
    const change = diffDigest(before, { ...before, lines: [], items: new Map() }, engine.drainDialogs());
    return { steps: results, change: { ...change, closed: true, removedText: [], removedItems: [] }, ok };
  }
  await engine.settle();
  const after = await engine.digest();
  return { steps: results, change: diffDigest(before, after, engine.drainDialogs()), ok };
}
