/**
 * The one short line the user sees for each agent operation (`click "Sign in"`, `read page`). A line never contains
 * a secret: typed values are cut short, and a value headed for a password-like field is replaced by dots. The words
 * come from `phrases.ts` (the interface language in the app, English otherwise); the values are put in as they are.
 */

import { clip } from '../engine/format';
import type { ActStep, Locator } from '../engine/types';
import { say } from './phrases';

export const MASK = '••••';
const VALUE_CHARS = 24;
const SUMMARY_CHARS = 140;
const SECRET_HINT =
  /pass(word|wd|code|phrase)?\b|passw|pwd|secret|token|otp|pin\b|cvv|cvc|security.?code|verification|验证码|密码|口令/i;

/** True when the words that name a field suggest its value is a secret. */
export const looksSecret = (...hints: Array<string | undefined>): boolean =>
  hints.some((hint) => !!hint && SECRET_HINT.test(hint));

export function targetLabel(locator: Locator): string {
  if (locator.field !== undefined) return `"${clip(locator.field, 40)}"`;
  if (locator.text !== undefined) return `"${clip(locator.text, 40)}"`;
  if (locator.selector) return clip(locator.selector, 40);
  return locator.ref ?? '';
}

/** A typed value as it may be shown: shortened, or dots when the target is (or may be) a secret field. */
export function shownValue(value: unknown, secret: boolean): string {
  if (secret) return MASK;
  const text = Array.isArray(value) ? value.join(', ') : String(value ?? '');
  return `"${clip(text, VALUE_CHARS)}"`;
}

export function stepSummary(step: ActStep, isSecretRef: (ref: string) => boolean = () => false): string {
  const target = targetLabel(step);
  const secret = looksSecret(step.field, step.text, step.selector) || (!!step.ref && isSecretRef(step.ref));
  switch (step.action) {
    case 'type':
    case 'fill':
      return say(step.action, { target, value: shownValue(step.value, secret) }).replace('  ', ' ');
    case 'select':
      return say('select', { target, value: shownValue(step.value, false) });
    case 'check':
      return say(step.checked === false ? 'uncheck' : 'check', { target });
    case 'press':
      return target ? say('pressOn', { key: step.key ?? '', target }) : say('press', { key: step.key ?? '' });
    case 'scroll':
      if (target) return say('scroll', { target });
      if (step.to === 'top') return say('scrollTop');
      if (step.to === 'bottom') return say('scrollBottom');
      if (step.to) return say('scroll', { target: step.to });
      return step.dy !== undefined ? say('scroll', { target: `${step.dy}px` }) : say('scrollPage');
    case 'wait':
      if (step.url) return say('waitUrl', { url: clip(step.url, 40) });
      if (step.idle) return say('waitIdle');
      if (step.ms !== undefined && !target) return say('waitMs', { ms: step.ms });
      return say(step.gone ? 'waitGone' : 'waitFor', { target });
    case 'upload':
      return say('upload', { count: (step.files ?? []).length, target });
    case 'click':
    case 'hover':
      return say(step.action, { target }).trim();
    default:
      return `${step.action} ${target}`.trim();
  }
}

export function actSummary(steps: ActStep[], isSecretRef?: (ref: string) => boolean): string {
  return clip(steps.map((step) => stepSummary(step, isSecretRef)).join(', '), SUMMARY_CHARS) || say('act');
}

export function formSummary(count: number, submit: boolean): string {
  if (count === 1) return say(submit ? 'fillFormOneSubmit' : 'fillFormOne');
  return say(submit ? 'fillFormSubmit' : 'fillForm', { count });
}

/** Host and path of an address, without query values (they may carry tokens). */
export function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return clip(`${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`, 60);
  } catch {
    return clip(url, 60);
  }
}
