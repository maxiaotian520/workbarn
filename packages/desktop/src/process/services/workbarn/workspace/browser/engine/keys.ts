/** Key names an agent may press (`Enter`, `Control+A`, `ArrowDown`…) as the DevTools protocol wants them. */

export type KeyStroke = {
  key: string;
  code: string;
  keyCode: number;
  /** Text the key types, if any. */
  text?: string;
  /** Protocol bit mask: Alt 1, Control 2, Meta 4, Shift 8. */
  modifiers: number;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
};

const NAMED: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

const MODIFIERS: Record<string, 'ctrl' | 'shift' | 'alt' | 'meta'> = {
  control: 'ctrl',
  ctrl: 'ctrl',
  shift: 'shift',
  alt: 'alt',
  option: 'alt',
  meta: 'meta',
  cmd: 'meta',
  command: 'meta',
};

/** Parses `Enter`, `a`, `Control+Shift+K`, `F5`. Throws a readable error for an unknown key. */
export function parseKey(input: string): KeyStroke {
  const parts = input === '+' ? ['+'] : input.split('+').map((part) => part.trim());
  if (input.endsWith('++')) parts.splice(-2, 2, '+');
  const name = parts.pop() ?? '';
  const flags = { ctrl: false, shift: false, alt: false, meta: false };
  for (const part of parts) {
    const modifier = MODIFIERS[part.toLowerCase()];
    if (!modifier) throw new Error(`Unknown modifier "${part}" in key "${input}". Use Control, Shift, Alt or Meta.`);
    flags[modifier] = true;
  }
  const modifiers = (flags.alt ? 1 : 0) | (flags.ctrl ? 2 : 0) | (flags.meta ? 4 : 0) | (flags.shift ? 8 : 0);
  const typing = !flags.ctrl && !flags.alt && !flags.meta;
  const named = NAMED[name.toLowerCase()];
  if (named) return { ...named, text: typing ? named.text : undefined, modifiers, ...flags };
  const functionKey = /^f([1-9]|1[0-2])$/i.exec(name);
  if (functionKey) {
    const number = Number(functionKey[1]);
    return { key: `F${number}`, code: `F${number}`, keyCode: 111 + number, modifiers, ...flags };
  }
  if ([...name].length === 1) {
    const upper = name.toUpperCase();
    const letter = /^[a-z]$/i.test(name);
    const digit = /^[0-9]$/.test(name);
    const key = letter && flags.shift ? upper : name;
    return {
      key,
      code: letter ? `Key${upper}` : digit ? `Digit${name}` : '',
      keyCode: letter || digit ? upper.charCodeAt(0) : 0,
      text: typing ? key : undefined,
      modifiers,
      ...flags,
    };
  }
  throw new Error(
    `Unknown key "${input}". Use names like Enter, Tab, Escape, Backspace, ArrowDown, PageDown, F5, a single character, or a combination like Control+A.`
  );
}
