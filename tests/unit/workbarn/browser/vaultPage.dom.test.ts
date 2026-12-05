import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HELD_CHECK_MS,
  TENTATIVE_CHECKS_MS,
  VAULT_ADOPT_FUNCTION,
  VAULT_FILL_FUNCTION,
  VAULT_UNFILL_FUNCTION,
  VAULT_WIPE_FUNCTION,
  vaultPageScript,
} from '@process/services/workbarn/workspace/browser/vault/pageScript';

type Recipe = Record<string, unknown>;
type Message = {
  t: string;
  u?: string;
  p?: string;
  k?: unknown;
  v?: string;
  o?: string;
  r?: Recipe;
  s?: { u: string; p: string; k: string; r: Recipe };
  sure?: boolean;
  pw?: boolean;
  held?: boolean;
};
type PageApi = { dispose(): void };
type FillResult = { status: 'filled' | 'username' | 'none' | 'unsafe' };
type Globals = { __paiVault?: PageApi; __testBinding?: (payload: string) => void };

const globals = globalThis as unknown as Globals;
const messages: Message[] = [];
const ORIGIN = window.location.origin;
const PAGE = window.location.origin + window.location.pathname;
const LAST_CHECK = TENTATIVE_CHECKS_MS.at(-1)!;

/** Runs the script the way a page's isolated world does: as source text, with the binding as a global. */
function install(): PageApi {
  globals.__testBinding = (payload) => messages.push(JSON.parse(payload) as Message);
  (0, eval)(vaultPageScript('__testBinding'));
  return globals.__paiVault!;
}
const page = (html: string): void => {
  document.body.innerHTML = html;
};
const field = (selector: string): HTMLInputElement => document.querySelector<HTMLInputElement>(selector)!;
/** Typing as a user does: the value, then the input event. */
const type = (selector: string, value: string): void => {
  const input = field(selector);
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
};
const click = (selector: string): void => {
  document
    .querySelector<HTMLElement>(selector)!
    .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
};
const submitForm = (selector = 'form'): void => {
  document.querySelector(selector)!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
};
const of = (kind: string): Message[] => messages.filter((message) => message.t === kind);
/** Sign-ins the script is sure about. */
const credentials = (): Message[] => of('cred').filter((message) => message.sure);
const guesses = (): Message[] => of('cred').filter((message) => !message.sure);
const call = <T>(declaration: string, self: unknown, ...args: unknown[]): T =>
  ((0, eval)(`(${declaration})`) as (...rest: unknown[]) => T).apply(self, args);
const fill = (username: string, password: string, submit: boolean, stage = 1, recipe?: Recipe): FillResult =>
  call(VAULT_FILL_FUNCTION, undefined, username, password, submit, stage, recipe);

beforeEach(() => {
  vi.useFakeTimers();
  messages.length = 0;
  install();
});
afterEach(() => {
  globals.__paiVault?.dispose();
  delete globals.__testBinding;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('capture', () => {
  it('reports account and password when a sign-in form is submitted', () => {
    page(`<form><input type="search" name="q" value="shoes">
      <input type="text" name="user"><input type="password" name="pass"><button>Sign in</button></form>`);
    type('[name=user]', ' alice@example.com ');
    type('[name=pass]', 'S3cret!pass');
    submitForm();
    expect(credentials()).toHaveLength(1);
    expect(credentials()[0]).toMatchObject({ u: 'alice@example.com', p: 'S3cret!pass', k: 'login', o: ORIGIN });
  });

  it('reports on Enter in a form with a password field, and on a click on its submit button', () => {
    page(`<form><input type="email" id="mail"><input type="password" id="pw"><button id="go">Sign in</button></form>`);
    type('#mail', 'bob@example.com');
    type('#pw', 'hunter22');
    field('#pw').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(credentials()).toHaveLength(1);
    // A page that handles the click itself never fires a submit event.
    document.querySelector('form')!.addEventListener('submit', (event) => event.preventDefault());
    document.querySelector('#go')!.addEventListener('click', (event) => event.preventDefault());
    click('#go');
    expect(credentials()).toHaveLength(2);
    expect(credentials()[1]).toMatchObject({ u: 'bob@example.com', p: 'hunter22', k: 'login' });
  });

  it('prefers autocomplete=username over the nearest text field', () => {
    page(`<form><input type="text" autocomplete="username" id="login"><input type="text" id="company">
      <input type="password" id="pw"></form>`);
    type('#login', 'carol');
    type('#company', 'ACME');
    type('#pw', 'pass-1234');
    submitForm();
    expect(credentials()[0]).toMatchObject({ u: 'carol', p: 'pass-1234' });
  });

  it('reports only the account on the first step of a two-step sign-in', () => {
    page(`<form><input type="email" name="identifier"><button id="next">Next</button></form>`);
    type('[name=identifier]', 'dave@example.com');
    submitForm();
    expect(of('user')).toEqual([
      {
        t: 'user',
        u: 'dave@example.com',
        o: ORIGIN,
        r: {
          page: PAGE,
          username: { type: 'email', name: 'identifier', index: 0 },
          submit: { tag: 'BUTTON', id: 'next', text: 'Next' },
        },
      },
    ]);
    // A search box is not an account.
    messages.length = 0;
    page(`<form><input type="text" name="q"></form>`);
    type('[name=q]', 'cheap flights');
    submitForm();
    expect(of('user')).toEqual([]);
  });

  it('takes the account from a hidden field on the password step', () => {
    page(`<form><input type="hidden" name="csrf" value="tok"><input type="hidden" name="username" value="erin">
      <input type="password" id="pw"></form>`);
    type('#pw', 'step-two-pass');
    submitForm();
    expect(credentials()[0]).toMatchObject({ u: 'erin', p: 'step-two-pass' });
    // The hidden carrier is not a field to fill next time.
    expect(credentials()[0].r).not.toHaveProperty('username');
  });

  it('saves the new password of a change-password or sign-up form', () => {
    page(`<form><input type="password" id="old"><input type="password" id="new"><input type="password" id="again">
      </form>`);
    type('#old', 'old-password');
    type('#new', 'new-password-1');
    type('#again', 'new-password-1');
    submitForm();
    expect(credentials()[0]).toMatchObject({ p: 'new-password-1', k: 'new', u: '' });

    messages.length = 0;
    page(`<form><input type="email" id="mail"><input type="password" autocomplete="current-password" id="old">
      <input type="password" autocomplete="new-password" id="new"></form>`);
    type('#mail', 'frank@example.com');
    type('#old', 'old-password');
    type('#new', 'fresh-password');
    submitForm();
    expect(credentials()[0]).toMatchObject({ u: 'frank@example.com', p: 'fresh-password', k: 'new' });
  });

  it('ignores one-time codes typed into password-type fields', () => {
    page(`<form><input type="text" id="user"><input type="password" id="pw">
      <input type="password" autocomplete="one-time-code" id="otp"></form>`);
    type('#user', 'gina');
    type('#pw', 'real-password');
    type('#otp', '123456');
    submitForm();
    expect(credentials()[0]).toMatchObject({ u: 'gina', p: 'real-password', k: 'login' });
  });

  it('remembers how the sign-in was done: page, fields and button — no values', () => {
    page(`<form id="f"><input type="text" id="user" name="login" placeholder="E-mail or phone">
      <input type="password" name="pass" autocomplete="current-password">
      <button type="button" aria-label="Show password">o</button>
      <button id="go" name="commit" type="submit">  Sign
        in </button></form>`);
    type('#user', 'alice');
    type('[name=pass]', 'S3cret!pass');
    click('#go');
    const recipe = credentials()[0].r;
    expect(recipe).toEqual({
      page: PAGE,
      username: { type: 'text', id: 'user', name: 'login', placeholder: 'E-mail or phone', index: 0 },
      password: { type: 'password', name: 'pass', autocomplete: 'current-password', index: 1 },
      submit: { tag: 'BUTTON', id: 'go', name: 'commit', type: 'submit', text: 'Sign in' },
    });
    expect(JSON.stringify(recipe)).not.toContain('alice');
    expect(JSON.stringify(recipe)).not.toContain('S3cret');
    // Enter names no button; the form's submit button is taken.
    messages.length = 0;
    field('[name=pass]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(credentials()[0].r?.submit).toMatchObject({ id: 'go' });
  });

  describe('without a form', () => {
    const formless = `<div id="box"><input type="text" id="user"><div class="row"><input type="password" id="pw">
      <span id="eye" role="button"></span></div><div id="go" class="btn">Sign in</div></div>`;

    it('reports a click as a guess at once, and as sure once the password field is gone', () => {
      page(formless);
      type('#user', 'henry');
      type('#pw', 'formless-pass');
      click('#go');
      expect(credentials()).toEqual([]);
      expect(guesses()).toHaveLength(1);
      expect(guesses()[0]).toMatchObject({ u: 'henry', p: 'formless-pass', sure: false });
      expect(guesses()[0].r?.submit).toEqual({ tag: 'DIV', id: 'go', text: 'Sign in' });
      document.querySelector('#box')!.remove();
      vi.advanceTimersByTime(TENTATIVE_CHECKS_MS[0]);
      expect(credentials()).toHaveLength(1);
      expect(credentials()[0]).toMatchObject({ u: 'henry', p: 'formless-pass', k: 'login', o: ORIGIN });
      vi.advanceTimersByTime(LAST_CHECK);
      expect(credentials()).toHaveLength(1);
    });

    it('never becomes sure when the field is still there afterwards (a failed sign-in, or some other button)', () => {
      page(formless);
      type('#user', 'henry');
      type('#pw', 'wrong-pass');
      click('#go');
      vi.advanceTimersByTime(LAST_CHECK);
      expect(credentials()).toEqual([]);
    });

    it('does not take a "show password" button for a sign-in', () => {
      page(formless);
      type('#user', 'henry');
      type('#pw', 'half-typed');
      document.querySelector('#eye')!.addEventListener('click', () => {
        field('#pw').type = 'text';
      });
      click('#eye');
      document.querySelector('#box')!.remove();
      vi.advanceTimersByTime(LAST_CHECK);
      expect(credentials()).toEqual([]);
    });

    it('reports when the page is left, and on Enter', () => {
      page(formless);
      type('#user', 'henry');
      type('#pw', 'leaving-pass');
      window.dispatchEvent(new Event('pagehide'));
      expect(credentials()).toHaveLength(1);
      expect(credentials()[0]).toMatchObject({ u: 'henry', p: 'leaving-pass', k: 'login' });
      field('#pw').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(credentials()).toHaveLength(2);
    });

    it('reports a pending click when the page is left before the checks ran', () => {
      page(formless);
      type('#user', 'henry');
      type('#pw', 'navigating-pass');
      click('#go');
      window.dispatchEvent(new Event('pagehide'));
      expect(credentials()[0]).toMatchObject({ u: 'henry', p: 'navigating-pass' });
    });
  });

  it('remembers a control outside the form as the one that signed in', () => {
    page(`<a href="#" id="enter">Enter the portal</a><form><input type="text" name="member">
      <input type="text" name="branch" value="north"><input type="password" name="secret">
      <button id="search">Search catalogue</button></form>`);
    type('[name=member]', 'odd-account');
    type('[name=secret]', 'odd-password');
    // While typing, the best guess for the button is the form's own.
    expect(of('typed').at(-1)!.s?.r).toMatchObject({ submit: { id: 'search' } });
    click('#enter');
    expect(credentials()).toEqual([]);
    expect(guesses()).toHaveLength(1);
    // The account is the field the user typed into, not the one that happens to stand before the password.
    expect(guesses()[0]).toMatchObject({ u: 'odd-account', p: 'odd-password' });
    expect(guesses()[0].r).toMatchObject({
      username: { name: 'member' },
      password: { name: 'secret' },
      submit: { tag: 'A', id: 'enter', text: 'Enter the portal' },
    });
  });

  it('treats a plain button inside a form like a click without a form', () => {
    page(`<form><input type="text" id="user"><input type="password" id="pw">
      <button type="button" id="go">Sign in</button></form>`);
    type('#user', 'ivy');
    type('#pw', 'spa-password');
    click('#go');
    expect(credentials()).toEqual([]);
    expect(guesses()).toHaveLength(1);
    field('#pw').value = '';
    vi.advanceTimersByTime(TENTATIVE_CHECKS_MS[0]);
    expect(credentials()[0]).toMatchObject({ u: 'ivy', p: 'spa-password' });
  });

  it('reports what is typed into a password field, with what the form would send', () => {
    page(`<form><input type="text" id="user"><input type="password" id="pw"><input type="password" id="pw2"></form>`);
    type('#user', 'not-a-secret');
    type('#pw', 'abc');
    type('#pw', 'abcd');
    field('#pw').type = 'text';
    type('#pw', 'abcde');
    const typed = of('typed');
    expect(typed.map((message) => message.v)).toEqual(['abc', 'abcd', 'abcde']);
    expect(new Set(typed.map((message) => message.k)).size).toBe(1);
    expect(typed[2].s).toMatchObject({ u: 'not-a-secret', p: 'abcde', k: 'login' });
    expect(typed[2].s?.r).toMatchObject({ page: PAGE, password: { id: 'pw' }, username: { id: 'user' } });
    type('#pw2', 'second');
    expect(of('typed')[3].k).not.toBe(typed[0].k);
    // The account typed after the password still ends up in the same sign-in.
    type('#user', 'late-account');
    expect(of('typed').at(-1)!.s).toMatchObject({ u: 'late-account' });
  });

  it('takes a text field for a password field when its autocomplete says so', () => {
    page(`<form><input type="text" id="user"><input type="text" id="pw" autocomplete="current-password">
      <button>Go</button></form>`);
    type('#user', 'kim');
    type('#pw', 'text-typed-pass');
    expect(of('typed').at(-1)).toMatchObject({ v: 'text-typed-pass' });
    submitForm();
    expect(credentials()[0]).toMatchObject({ u: 'kim', p: 'text-typed-pass' });
  });

  it('takes a text field drawn as dots (-webkit-text-security) for a password field', () => {
    page(`<form><input type="text" id="user"><input type="text" id="pin"><button>Go</button></form>`);
    const real = window.getComputedStyle.bind(window);
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const style = real(element, pseudo);
      if ((element as HTMLElement).id !== 'pin') return style;
      return new Proxy(style, {
        get: (target, key) => (key === 'webkitTextSecurity' ? 'disc' : Reflect.get(target, key)),
      });
    });
    type('#user', 'lee');
    type('#pin', 'dotted-pass');
    submitForm();
    spy.mockRestore();
    expect(credentials()[0]).toMatchObject({ u: 'lee', p: 'dotted-pass' });
  });

  it('says whether the page shows a password field and whether one holds a value', () => {
    page(`<form><input type="text" id="user"><input type="password" id="pw"></form>`);
    field('#pw').dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(of('state').at(-1)).toMatchObject({ pw: true, held: false, o: ORIGIN });
    type('#pw', 'x');
    expect(of('state').at(-1)).toMatchObject({ pw: true, held: true });
    // The page clears the field without an event (after a sign-in): the watcher notices.
    field('#pw').value = '';
    vi.advanceTimersByTime(HELD_CHECK_MS);
    expect(of('state').at(-1)).toMatchObject({ pw: true, held: false });
    type('#pw', 'again');
    document.querySelector('form')!.remove();
    vi.advanceTimersByTime(HELD_CHECK_MS);
    expect(of('state').at(-1)).toMatchObject({ pw: false, held: false });
    const count = of('state').length;
    vi.advanceTimersByTime(HELD_CHECK_MS * 10);
    expect(of('state')).toHaveLength(count);
  });

  it('reports a password the server put into the page', () => {
    globals.__paiVault!.dispose();
    page(`<form><input type="text" value="mia"><input type="password" id="pw" value="echoed-back-pass"></form>`);
    messages.length = 0;
    install();
    expect(of('held')).toEqual([{ t: 'held', k: expect.any(Number), v: 'echoed-back-pass', o: ORIGIN }]);
    expect(of('state').at(-1)).toMatchObject({ pw: true, held: true });
    window.dispatchEvent(new Event('load'));
    expect(of('held')).toHaveLength(1);
  });

  it('asks about elements whose inside it cannot see, once per element', () => {
    page(`<login-box tabindex="0"></login-box><button id="b">x</button>`);
    const host = document.querySelector('login-box')!;
    host.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    host.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    document.querySelector('#b')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(of('closed')).toEqual([{ t: 'closed', o: ORIGIN }]);
  });

  it('captures inside a closed shadow root once its field was handed over', () => {
    page(`<login-box></login-box>`);
    const root = document.querySelector('login-box')!.attachShadow({ mode: 'closed' });
    root.innerHTML = `<input type="text" id="user"><input type="password" id="pw"><button id="go">Sign in</button>`;
    const inner = (selector: string): HTMLInputElement => root.querySelector<HTMLInputElement>(selector)!;
    const typeInner = (selector: string, value: string): void => {
      inner(selector).value = value;
      inner(selector).dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    };
    typeInner('#pw', 'invisible-to-the-script');
    expect(of('typed')).toEqual([]);
    expect(call<boolean>(VAULT_ADOPT_FUNCTION, inner('#pw'))).toBe(true);
    expect(call<boolean>(VAULT_ADOPT_FUNCTION, inner('#user'))).toBe(true);
    expect(of('held').at(-1)).toMatchObject({ v: 'invisible-to-the-script' });
    typeInner('#user', 'nora');
    typeInner('#pw', 'closed-root-pass');
    expect(of('typed').at(-1)).toMatchObject({ v: 'closed-root-pass', s: { u: 'nora', p: 'closed-root-pass' } });
    inner('#pw').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true }));
    expect(credentials().at(-1)).toMatchObject({ u: 'nora', p: 'closed-root-pass' });
    // And it can be filled.
    expect(fill('olga', 'filled-into-closed', false)).toEqual({ status: 'filled' });
    expect(inner('#pw').value).toBe('filled-into-closed');
    expect(inner('#user').value).toBe('olga');
    expect(call<boolean>(VAULT_ADOPT_FUNCTION, document.body)).toBe(false);
  });

  it('is installed once, however often the script is evaluated', () => {
    const first = globals.__paiVault;
    install();
    expect(globals.__paiVault).toBe(first);
    page(`<form><input type="text" id="user"><input type="password" id="pw"></form>`);
    type('#user', 'jack');
    type('#pw', 'only-once');
    submitForm();
    expect(credentials()).toHaveLength(1);
  });
});

describe('fill', () => {
  it('fills account and password with input events and submits through the form’s button', () => {
    page(`<form action="/session"><input type="text" id="user"><input type="password" id="pw">
      <button type="button" id="eye" aria-label="Show password">👁</button><button id="go">Sign in</button></form>`);
    const seen: string[] = [];
    for (const id of ['user', 'pw']) {
      field(`#${id}`).addEventListener('input', () => seen.push(`${id}:input`));
      field(`#${id}`).addEventListener('change', () => seen.push(`${id}:change`));
    }
    const submitted = vi.fn((event: Event) => event.preventDefault());
    document.querySelector('form')!.addEventListener('submit', submitted);
    const clicked = vi.fn();
    document.querySelector('#go')!.addEventListener('click', clicked);

    expect(fill('alice', 'S3cret!pass', true)).toEqual({ status: 'filled' });
    expect(field('#user').value).toBe('alice');
    expect(field('#pw').value).toBe('S3cret!pass');
    expect(seen).toEqual(['user:input', 'user:change', 'pw:input', 'pw:change']);
    // Submitting waits until the result is on its way back.
    expect(clicked).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(submitted).toHaveBeenCalledTimes(1);
    // The vault's own capture sees the fill like any sign-in.
    expect(credentials().at(-1)).toMatchObject({ u: 'alice', p: 'S3cret!pass', k: 'login' });
  });

  it('leaves the form alone when submit is false, and a read-only account field as it is', () => {
    page(`<form><input type="text" id="user" value="shown-account" readonly><input type="password" id="pw">
      <button id="go">Sign in</button></form>`);
    const clicked = vi.fn();
    document.querySelector('#go')!.addEventListener('click', clicked);
    expect(fill('alice', 'S3cret!pass', false)).toEqual({ status: 'filled' });
    vi.advanceTimersByTime(50);
    expect(clicked).not.toHaveBeenCalled();
    expect(field('#user').value).toBe('shown-account');
    expect(field('#pw').value).toBe('S3cret!pass');
  });

  it('does the account step of a two-step sign-in, and only the password step at stage 2', () => {
    page(`<form id="login-form"><input type="email" name="identifier"><button id="next">Next</button></form>`);
    const submitted = vi.fn((event: Event) => event.preventDefault());
    document.querySelector('form')!.addEventListener('submit', submitted);
    expect(fill('alice@example.com', 'S3cret!pass', true)).toEqual({ status: 'username' });
    expect(field('[name=identifier]').value).toBe('alice@example.com');
    vi.advanceTimersByTime(1);
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(document.body.innerHTML).not.toContain('S3cret!pass');
    expect(fill('alice@example.com', 'S3cret!pass', true, 2)).toEqual({ status: 'none' });

    page(`<form><input type="password" name="password"><button>Sign in</button></form>`);
    document.querySelector('form')!.addEventListener('submit', (event) => event.preventDefault());
    expect(fill('alice@example.com', 'S3cret!pass', true, 2)).toEqual({ status: 'filled' });
    expect(field('[name=password]').value).toBe('S3cret!pass');
  });

  it('fills a sign-in without a form and clicks the button after the password', () => {
    page(`<div><input type="text" id="user"><input type="password" id="pw">
      <span role="button" id="eye" class="toggle-visibility">o</span><div role="button" id="go">Log in</div></div>`);
    const clicked = vi.fn();
    const toggled = vi.fn();
    document.querySelector('#go')!.addEventListener('click', clicked);
    document.querySelector('#eye')!.addEventListener('click', toggled);
    expect(fill('alice', 'S3cret!pass', true)).toEqual({ status: 'filled' });
    vi.advanceTimersByTime(1);
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(toggled).not.toHaveBeenCalled();
    expect(field('#user').value).toBe('alice');
  });

  it('finds nothing on pages without a sign-in form', () => {
    page(`<form><input type="email" name="newsletter_email"><button>Subscribe</button></form>
      <form><input type="text" name="q"></form>`);
    expect(fill('alice@example.com', 'S3cret!pass', true)).toEqual({ status: 'none' });
    expect(field('[name=newsletter_email]').value).toBe('');
    // Sign-up and change-password forms are not sign-in forms.
    page(`<form><input type="email" id="mail"><input type="password" id="a"><input type="password" id="b"></form>
      <form><input type="password" autocomplete="new-password" id="c"></form>`);
    expect(fill('alice@example.com', 'S3cret!pass', true)).toEqual({ status: 'none' });
    for (const id of ['a', 'b', 'c']) expect(field(`#${id}`).value).toBe('');
    // Hidden and disabled fields are not filled either.
    page(`<form><input type="password" id="h" style="display:none"><input type="password" id="d" disabled></form>`);
    expect(fill('alice', 'S3cret!pass', true)).toEqual({ status: 'none' });
  });

  it('refuses a form that sends the password to another site', () => {
    for (const form of [
      `<form action="https://evil.example.net/steal">`,
      `<form action="/ok"><button formaction="https://evil.example.net/steal">Sign in</button>`,
      `<form action="ftp://localhost/x">`,
    ]) {
      page(`${form}<input type="text" id="user"><input type="password" id="pw"></form>`);
      expect(fill('alice', 'S3cret!pass', true), form).toEqual({ status: 'unsafe' });
      expect(field('#pw').value).toBe('');
      expect(field('#user').value).toBe('');
    }
    // A field named "action" must not hide the form's real target.
    page(`<form action="https://evil.example.net/steal"><input name="action" value="/fine">
      <input type="password" id="pw"></form>`);
    expect(fill('alice', 'S3cret!pass', true)).toEqual({ status: 'unsafe' });
    page(`<form action="${ORIGIN}/session"><input type="password" id="pw"></form>`);
    document.querySelector('form')!.addEventListener('submit', (event) => event.preventDefault());
    expect(fill('alice', 'S3cret!pass', true)).toEqual({ status: 'filled' });
  });

  it('follows the remembered fields and button where the usual signs would pick others', () => {
    // The account is not the field before the password, the password is a plain text field, and the button that
    // signs in comes before the fields and has no type.
    page(`<div id="top"><div role="button" id="real">Enter the portal</div></div>
      <form><input type="text" name="member_no"><input type="text" name="branch" value="north">
      <input type="text" name="secret_word"><button id="help" type="button">Need help?</button></form>`);
    const recipe = {
      page: PAGE,
      username: { name: 'member_no', type: 'text' },
      password: { name: 'secret_word', type: 'text' },
      submit: { tag: 'DIV', text: 'Enter the portal' },
    };
    const real = vi.fn();
    const help = vi.fn();
    document.querySelector('#real')!.addEventListener('click', real);
    document.querySelector('#help')!.addEventListener('click', help);
    // Without the recipe nothing here looks like a sign-in.
    expect(fill('alice', 'S3cret!pass', true)).toEqual({ status: 'none' });
    expect(fill('alice', 'S3cret!pass', true, 1, recipe)).toEqual({ status: 'filled' });
    vi.advanceTimersByTime(1);
    expect(field('[name=member_no]').value).toBe('alice');
    expect(field('[name=branch]').value).toBe('north');
    expect(field('[name=secret_word]').value).toBe('S3cret!pass');
    expect(real).toHaveBeenCalledTimes(1);
    expect(help).not.toHaveBeenCalled();
    // A field filled as a password is one from then on: typing in it is reported.
    type('[name=secret_word]', 'typed-later');
    expect(of('typed').at(-1)).toMatchObject({ v: 'typed-later' });
  });

  it('does the remembered account step of a two-step sign-in, and falls back when the page changed', () => {
    page(`<form id="newsletter"><input type="email" name="newsletter_email"><button>Subscribe</button></form>
      <form><input type="text" name="handle"><button id="skip" type="button">Skip</button>
      <button id="next" type="button">Continue</button></form>`);
    const recipe = { first: { page: PAGE, username: { name: 'handle' }, submit: { id: 'next' } } };
    const next = vi.fn();
    document.querySelector('#next')!.addEventListener('click', next);
    expect(fill('alice', 'S3cret!pass', true)).toEqual({ status: 'none' });
    expect(fill('alice', 'S3cret!pass', true, 1, recipe)).toEqual({ status: 'username' });
    vi.advanceTimersByTime(1);
    expect(field('[name=handle]').value).toBe('alice');
    expect(field('[name=newsletter_email]').value).toBe('');
    expect(next).toHaveBeenCalledTimes(1);
    // Marks that no longer match anything: the usual signs decide.
    page(`<form><input type="text" id="user"><input type="password" id="pw"><button id="go">Sign in</button></form>`);
    document.querySelector('form')!.addEventListener('submit', (event) => event.preventDefault());
    const stale = { username: { id: 'gone' }, password: { id: 'gone-too' }, submit: { id: 'gone-as-well' } };
    expect(fill('alice', 'S3cret!pass', true, 1, stale)).toEqual({ status: 'filled' });
    expect(field('#pw').value).toBe('S3cret!pass');
  });

  it('takes a value out of every field again', () => {
    page(`<form><input type="text" id="user"><input type="password" id="pw"></form><input type="text" id="pw2">`);
    expect(fill('alice', 'stand-in-value', false)).toEqual({ status: 'filled' });
    field('#pw2').value = 'stand-in-value';
    const cleared = vi.fn();
    field('#pw').addEventListener('input', cleared);
    expect(call<number>(VAULT_WIPE_FUNCTION, undefined, 'stand-in-value')).toBe(2);
    expect(field('#pw').value).toBe('');
    expect(field('#pw2').value).toBe('');
    expect(field('#user').value).toBe('alice');
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(of('state').at(-1)).toMatchObject({ held: false });
    expect(call<number>(VAULT_WIPE_FUNCTION, undefined, '')).toBe(0);
  });

  it('empties what it filled without being told the value again', () => {
    page(`<form><input type="text" id="user"><input type="password" id="pw"></form><input type="text" id="other">`);
    expect(fill('alice', 'filled-password', false)).toEqual({ status: 'filled' });
    field('#other').value = 'filled-password';
    const cleared = vi.fn();
    field('#pw').addEventListener('input', cleared);
    expect(call<number>(VAULT_UNFILL_FUNCTION, undefined)).toBe(1);
    expect(field('#pw').value).toBe('');
    expect(cleared).toHaveBeenCalledTimes(1);
    // Only the password field the vault filled: not the account, not other fields.
    expect(field('#user').value).toBe('alice');
    expect(field('#other').value).toBe('filled-password');
    expect(of('state').at(-1)).toMatchObject({ held: false });
    expect(call<number>(VAULT_UNFILL_FUNCTION, undefined)).toBe(0);
    // A field the page emptied or removed meanwhile is left alone.
    fill('alice', 'again', false);
    document.querySelector('form')!.remove();
    expect(call<number>(VAULT_UNFILL_FUNCTION, undefined)).toBe(0);
  });
});
