/**
 * The vault's script for web pages. It runs in an isolated world of every frame (never in the page's own world), so
 * neither the page's scripts nor an agent's `browser_eval` can see it or the binding it reports through.
 *
 * What it reports (one JSON message per call of the binding):
 *  - `typed`  a password field changed: its value (to be scrubbed) and what its form would send right now;
 *  - `held`   a password field holds a value nobody typed here (the server put it there);
 *  - `cred`   the user submitted a sign-in (`sure`), or clicked something that may have been "sign in" (not `sure`);
 *  - `user`   the account step of a two-step sign-in;
 *  - `state`  whether the document shows a password field, and whether one holds a value right now;
 *  - `closed` the focus went into an element whose inside the script cannot see (a closed shadow root).
 * Every `cred` / `typed` / `user` carries marks of the fields and the button (id, name, type, text — never a value),
 * so the same sign-in can be repeated later.
 *
 * What it does on request: `__paiVault.fill(...)` puts a sign-in into the page's form, `unfill()` empties what it
 * filled, `wipe(value)` takes a value out of every field, `adopt(input)` adds a field the script could not find.
 *
 * It is kept as source text (not a compiled function) because bundlers rewrite functions in ways that break once
 * the text is evaluated in a page. Plain ES2017, no template literals, no dependencies.
 */

/** Name of the isolated world; the binding only exists in execution contexts with this name. */
export const VAULT_WORLD = 'workbarn_vault';

/** How long after a click on an ambiguous button the form is watched before the click is forgotten. */
export const TENTATIVE_CHECKS_MS = [250, 750, 1500, 3000, 6000, 10000];
/** How often a document that holds a password checks whether it still does. */
export const HELD_CHECK_MS = 500;

const SOURCE = String.raw`function (g, bindingName, checks, heldCheckMs) {
  'use strict';
  if (g.__paiVault) return g.__paiVault;
  var doc = g.document;
  var everPassword = new WeakSet();
  var typedTexts = new WeakSet();
  var notMasked = new WeakMap();
  var fieldIds = new WeakMap();
  var nextFieldId = 1;
  var touched = [];
  var adopted = [];
  var filled = [];
  var hookedRoots = new WeakSet();
  var askedHosts = new WeakSet();
  var pending = null;
  var lastState = '';
  var heldTimer = 0;
  var IDENTITY = /user|e-?mail|login|account|acct|phone|mobile|identifier|账号|帐号|账户|用户|邮箱|手机/i;
  var IDENTITY_NAME = /^(user_?(name|id)?|e-?mail|login(_?(id|name))?|account(_?(id|name))?|identifier|phone|mobile)$/i;
  var ONE_TIME = /otp|one-time|2fa|mfa|captcha|verification/i;
  var TOGGLE = /show|hide|reveal|visib|toggle|eye|显示|隐藏|查看/i;
  var SIGN_IN = /log-?in|sign-?in|auth|sso|session|identifier|登录|登入/i;
  var NOT_SIGN_IN = /subscri|newsletter|search|sign-?up|register|订阅|搜索|注册/i;
  var BUTTONS = 'button, input[type="submit"], input[type="button"], input[type="image"], [role="button"], a';
  var MAX_VALUE = 1024;

  function post(message) {
    try {
      var send = g[bindingName];
      if (typeof send === 'function') send(JSON.stringify(message));
    } catch (error) {}
  }
  function isInput(el) {
    return !!el && el.nodeType === 1 && el.tagName === 'INPUT';
  }
  function isFormElement(el) {
    return !!el && el instanceof g.HTMLFormElement;
  }
  function autocomplete(el) {
    return (el.getAttribute('autocomplete') || '').toLowerCase();
  }
  /** A text field the page draws as dots (-webkit-text-security). Asked at most every two seconds per field. */
  function masked(el) {
    var now = Date.now();
    var asked = notMasked.get(el);
    if (asked && now - asked < 2000) return false;
    var style = g.getComputedStyle(el);
    var security = style ? style.webkitTextSecurity || style.getPropertyValue('-webkit-text-security') : '';
    if (security && security !== 'none') return true;
    notMasked.set(el, now);
    return false;
  }
  /** type=password, or a text field that says it holds a password (autocomplete) or hides what is typed. */
  function isPassword(el) {
    if (!isInput(el)) return false;
    if (everPassword.has(el)) return true;
    var found = el.type === 'password';
    if (!found && (el.type === 'text' || el.type === 'tel' || el.type === 'number')) {
      var hint = autocomplete(el);
      found = hint.indexOf('current-password') >= 0 || hint.indexOf('new-password') >= 0 || masked(el);
    }
    if (found) everPassword.add(el);
    return found;
  }
  function isTextLike(el) {
    if (!isInput(el) || isPassword(el)) return false;
    return el.type === 'text' || el.type === 'email' || el.type === 'tel';
  }
  function isOneTime(el) {
    return autocomplete(el).indexOf('one-time-code') >= 0 || ONE_TIME.test((el.name || '') + ' ' + (el.id || ''));
  }
  function visible(el) {
    if (!el || !el.isConnected || (isInput(el) && el.type === 'hidden')) return false;
    var root = doc.documentElement;
    if (root && root.getClientRects().length > 0) {
      if (el.getClientRects().length === 0) return false;
      var style = g.getComputedStyle(el);
      return !style || style.visibility !== 'hidden';
    }
    // No layout (a test DOM): fall back to the attributes and styles that hide an element.
    for (var node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node.hidden) return false;
      var computed = g.getComputedStyle(node);
      if (computed && (computed.display === 'none' || computed.visibility === 'hidden')) return false;
    }
    return true;
  }
  function editable(el) {
    return visible(el) && !el.disabled && !el.readOnly;
  }
  function formOf(el) {
    if (!el) return null;
    var form = isInput(el) || el.tagName === 'BUTTON' ? el.form : null;
    return form || (el.closest ? el.closest('form') : null);
  }
  function rootOf(el) {
    var root = el.getRootNode ? el.getRootNode() : doc;
    return root && root.querySelectorAll ? root : doc;
  }
  // A page can shadow form.elements / form.action with fields of those names, so the prototype is used.
  var formElements = Object.getOwnPropertyDescriptor(g.HTMLFormElement.prototype, 'elements').get;
  function inputsOf(scope) {
    var list = null;
    var isForm = isFormElement(scope);
    if (isForm) {
      try {
        list = formElements.call(scope);
      } catch (error) {}
    }
    if (!list) list = scope.querySelectorAll('input');
    var out = [];
    for (var i = 0; i < list.length; i++) {
      if (isInput(list[i]) && (isForm || !formOf(list[i]))) out.push(list[i]);
    }
    return out;
  }
  /** The form of a field; without a form, the smallest box that also holds a text field, else the whole page. */
  function scopeOf(el) {
    var form = formOf(el);
    if (form) return form;
    for (var node = el.parentElement; node; node = node.parentElement) {
      var inputs = node.querySelectorAll('input');
      for (var i = 0; i < inputs.length; i++) {
        if (inputs[i] !== el && isTextLike(inputs[i]) && !formOf(inputs[i])) return node;
      }
    }
    var root = rootOf(el);
    return root.body || root.documentElement || root;
  }
  function identityHint(el) {
    var hint = autocomplete(el);
    if (hint.indexOf('username') >= 0 || hint.indexOf('email') >= 0 || el.type === 'email') return true;
    var words = [el.name, el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label')].join(' ');
    return IDENTITY.test(words);
  }
  /**
   * The account field of a sign-in form: autocomplete=username, else (when a sign-in is captured) the text field
   * the user typed into, else the nearest text field before the password.
   */
  function usernameField(inputs, anchor, needValue) {
    var i, el;
    for (i = 0; i < inputs.length; i++) {
      el = inputs[i];
      if (isTextLike(el) && autocomplete(el).indexOf('username') >= 0 && visible(el) && (!needValue || el.value)) {
        return el;
      }
    }
    var before = anchor ? inputs.indexOf(anchor) : inputs.length;
    for (i = before - 1; needValue && i >= 0; i--) {
      el = inputs[i];
      if (typedTexts.has(el) && isTextLike(el) && visible(el) && !isOneTime(el) && el.value) return el;
    }
    for (i = before - 1; i >= 0; i--) {
      el = inputs[i];
      if (isTextLike(el) && visible(el) && !isOneTime(el) && (!needValue || el.value)) return el;
    }
    return null;
  }
  /** The account on the password step of a two-step sign-in: often in a field the user cannot see. */
  function hiddenUsername(inputs) {
    for (var i = 0; i < inputs.length; i++) {
      var el = inputs[i];
      if (isPassword(el) || !el.value || visible(el)) continue;
      if (el.type !== 'hidden' && el.type !== 'text' && el.type !== 'email' && el.type !== 'tel') continue;
      if (autocomplete(el).indexOf('username') >= 0 || el.type === 'email') return el;
      if (IDENTITY_NAME.test(el.name || '') || IDENTITY_NAME.test(el.id || '')) return el;
    }
    return null;
  }

  // ---- marks: how to find a field or a button again (never a value) ----

  function pageAddress() {
    return g.location.origin + g.location.pathname;
  }
  function labelOf(el) {
    return (el.innerText || el.textContent || el.value || '').replace(/\s+/g, ' ').trim();
  }
  function fieldMark(el, inputs) {
    if (!el) return undefined;
    var mark = { type: el.type };
    if (el.id) mark.id = el.id;
    if (el.name) mark.name = el.name;
    var hint = autocomplete(el);
    if (hint) mark.autocomplete = hint;
    var placeholder = el.getAttribute('placeholder');
    if (placeholder) mark.placeholder = placeholder.slice(0, 80);
    var index = inputs.indexOf(el);
    if (index >= 0) mark.index = index;
    return mark;
  }
  function buttonMark(el) {
    if (!el) return undefined;
    var mark = { tag: el.tagName };
    if (el.id) mark.id = el.id;
    var name = el.getAttribute('name');
    if (name) mark.name = name;
    var type = el.getAttribute('type');
    if (type) mark.type = type;
    var text = labelOf(el);
    if (text) mark.text = text.slice(0, 80);
    return mark;
  }
  function fieldByMark(inputs, mark, accept) {
    if (!mark) return null;
    var i;
    if (mark.id) {
      for (i = 0; i < inputs.length; i++) if (inputs[i].id === mark.id && accept(inputs[i])) return inputs[i];
    }
    if (mark.name) {
      for (i = 0; i < inputs.length; i++) if (inputs[i].name === mark.name && accept(inputs[i])) return inputs[i];
    }
    return null;
  }
  function buttonByMark(scope, mark) {
    if (!mark || (!mark.id && !mark.name && !mark.text)) return null;
    var places = [scope, rootOf(scope)];
    for (var p = 0; p < places.length; p++) {
      var list = places[p].querySelectorAll(BUTTONS);
      var byName = null;
      var byText = null;
      for (var i = 0; i < list.length; i++) {
        var el = list[i];
        if (!visible(el) || el.disabled) continue;
        if (mark.id && el.id === mark.id) return el;
        if (!byName && mark.name && el.getAttribute('name') === mark.name) byName = el;
        if (!byText && mark.text && (!mark.tag || mark.tag === el.tagName) && labelOf(el).slice(0, 80) === mark.text) {
          byText = el;
        }
      }
      if (byName || byText) return byName || byText;
    }
    return null;
  }
  function follows(field, el) {
    return (field.compareDocumentPosition(el) & 4) !== 0;
  }
  function isSubmitButton(el) {
    if (el.tagName === 'BUTTON') return el.type === 'submit';
    return el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'image');
  }
  /** The button that most likely sends the form: its submit button, else a labelled button after the field. */
  function findSubmit(scope, field) {
    var i, el, buttons;
    var fallback = null;
    if (isFormElement(scope)) {
      buttons = scope.querySelectorAll('button, input[type="submit"], input[type="image"]');
      for (i = 0; i < buttons.length; i++) {
        el = buttons[i];
        if (!isSubmitButton(el) || !visible(el) || el.disabled) continue;
        if (follows(field, el)) return el;
        if (!fallback) fallback = el;
      }
      if (fallback) return fallback;
    }
    buttons = scope.querySelectorAll('button, input[type="button"], input[type="submit"], [role="button"]');
    for (i = 0; i < buttons.length; i++) {
      el = buttons[i];
      if (!visible(el) || el.disabled || !follows(field, el)) continue;
      var label = labelOf(el);
      var hint = [label, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('class')].join(' ');
      if (label.length < 2 || TOGGLE.test(hint)) continue;
      return el;
    }
    return null;
  }

  // ---- capture ----

  /** What a form would send right now: account, password, whether it is a sign-up / change-password form. */
  function snapshot(scope, button) {
    var inputs = inputsOf(scope);
    var filled = [];
    var first = null;
    var i, j, el;
    for (i = 0; i < inputs.length; i++) {
      el = inputs[i];
      if (!isPassword(el) || isOneTime(el)) continue;
      if (!first) first = el;
      if (el.value && el.value.length <= MAX_VALUE) filled.push(el);
    }
    if (!filled.length) return null;
    var kind = 'login';
    var chosen = filled[0];
    var fresh = filled.filter(function (field) {
      return autocomplete(field).indexOf('new-password') >= 0;
    });
    if (fresh.length) {
      kind = 'new';
      chosen = fresh[0];
    } else if (filled.length > 1) {
      // Old + new (+ repeat): the value typed twice is the new one, otherwise the second field.
      kind = 'new';
      chosen = filled[1];
      if (autocomplete(chosen).indexOf('current-password') >= 0) chosen = filled[0];
      for (i = 0; i < filled.length; i++) {
        for (j = i + 1; j < filled.length; j++) {
          if (filled[i].value === filled[j].value) {
            chosen = filled[i];
            i = filled.length;
            break;
          }
        }
      }
    }
    var user = usernameField(inputs, first, true);
    var carrier = user || hiddenUsername(inputs);
    return {
      u: carrier ? carrier.value.trim().slice(0, MAX_VALUE) : '',
      p: chosen.value,
      k: kind,
      r: {
        page: pageAddress(),
        username: fieldMark(user, inputs),
        password: fieldMark(chosen, inputs),
        submit: buttonMark(button || findSubmit(scope, chosen)),
      },
      fields: filled,
      types: filled.map(function (field) {
        return field.type;
      }),
      values: filled.map(function (field) {
        return field.value;
      }),
    };
  }
  function reportCredential(snap, sure) {
    post({ t: 'cred', u: snap.u, p: snap.p, k: snap.k, r: snap.r, sure: sure, o: g.location.origin });
  }
  /** A form with only an account field: the first step of a two-step sign-in. */
  function usernameStep(scope, button) {
    var inputs = inputsOf(scope);
    var count = 0;
    var found = null;
    for (var i = 0; i < inputs.length; i++) {
      var el = inputs[i];
      if (isPassword(el) && visible(el)) return;
      if (!isTextLike(el) || !visible(el)) continue;
      count++;
      if (!found && el.value && identityHint(el)) found = el;
    }
    if (!found || count > 2) return;
    post({
      t: 'user',
      u: found.value.trim().slice(0, MAX_VALUE),
      r: { page: pageAddress(), username: fieldMark(found, inputs), submit: buttonMark(button || findSubmit(scope, found)) },
      o: g.location.origin,
    });
  }
  /** The user clearly submitted: a submit event, Enter, or a submit button. */
  function definitive(scope, button) {
    pending = null;
    var snap = snapshot(scope, button);
    if (snap) reportCredential(snap, true);
    else usernameStep(scope, button);
  }
  /**
   * An ambiguous click (a plain button, or any element of a page without a form). It may be "sign in", but also
   * "show password". It is reported at once as not sure (the network may confirm it), and as sure once the password
   * field goes away or the page is left; it is dropped when a field changed its type (a show/hide button) or its
   * value (the user is still typing).
   */
  function tentative(scope, button) {
    var snap = snapshot(scope, button);
    if (!snap) {
      usernameStep(scope, button);
      return;
    }
    pending = snap;
    reportCredential(snap, false);
    checks.forEach(function (ms, index) {
      g.setTimeout(function () {
        settle(snap, index === checks.length - 1);
      }, ms);
    });
  }
  function settle(snap, last) {
    if (pending !== snap) return;
    var gone = true;
    for (var i = 0; i < snap.fields.length; i++) {
      var field = snap.fields[i];
      if (field.type !== snap.types[i]) {
        pending = null;
        return;
      }
      if (!field.isConnected || !visible(field) || field.value === '') continue;
      if (field.value !== snap.values[i]) {
        pending = null;
        return;
      }
      gone = false;
    }
    if (gone) {
      pending = null;
      reportCredential(snap, true);
    } else if (last) {
      pending = null;
    }
  }
  function targetOf(event) {
    var path = event.composedPath ? event.composedPath() : null;
    return path && path.length ? path[0] : event.target;
  }
  function formlessPassword(root) {
    var inputs = root.querySelectorAll('input');
    for (var i = 0; i < inputs.length; i++) {
      var el = inputs[i];
      if (isPassword(el) && el.value && !formOf(el) && visible(el)) return el;
    }
    return null;
  }
  /** A password field the user typed into that still holds its value. */
  function typedPassword() {
    for (var i = touched.length - 1; i >= 0; i--) {
      var el = touched[i];
      if (el.isConnected && el.value && isPassword(el) && visible(el)) return el;
    }
    return null;
  }
  function onSubmit(event) {
    var form = targetOf(event);
    if (isFormElement(form)) definitive(form, event.submitter || null);
  }
  function onKeydown(event) {
    if (event.key !== 'Enter' || event.isComposing) return;
    var el = targetOf(event);
    if (!isInput(el)) return;
    var form = formOf(el);
    if (form) {
      definitive(form, null);
      return;
    }
    var password = isPassword(el) && el.value ? el : formlessPassword(rootOf(el));
    if (password) definitive(scopeOf(password), null);
    else if (isTextLike(el)) usernameStep(scopeOf(el), null);
  }
  function onClick(event) {
    var target = targetOf(event);
    if (!target || !target.closest) return;
    var button = target.closest(BUTTONS);
    var password;
    if (!button) {
      // Pages without a form often use plain elements as buttons.
      if (target.closest('input, textarea, select, label, option')) return;
      password = formlessPassword(rootOf(target));
      if (password) tentative(scopeOf(password), target);
      return;
    }
    if (button.type === 'reset') return;
    if (button.tagName === 'A' && button.getAttribute('role') !== 'button') {
      var href = (button.getAttribute('href') || '').trim();
      if (href && href.charAt(0) !== '#' && href.toLowerCase().indexOf('javascript:') !== 0) return;
    }
    var form = formOf(button);
    if (form) {
      if (isSubmitButton(button)) definitive(form, button);
      else tentative(form, button);
      return;
    }
    // A control outside every form may still be the one that signs in (a script reads the form's fields).
    password = formlessPassword(rootOf(button)) || typedPassword();
    if (password) tentative(scopeOf(password), button);
    else usernameStep(scopeOf(button), button);
  }
  function fieldId(el) {
    var id = fieldIds.get(el);
    if (!id) {
      id = nextFieldId++;
      fieldIds.set(el, id);
    }
    return id;
  }
  function track(el) {
    if (touched.indexOf(el) >= 0) return;
    touched.push(el);
    if (touched.length > 16) touched.shift();
  }
  function wire(snap) {
    return snap ? { u: snap.u, p: snap.p, k: snap.k, r: snap.r } : undefined;
  }
  function reportTyped(el) {
    track(el);
    if (el.value.length > MAX_VALUE) return;
    post({ t: 'typed', k: fieldId(el), v: el.value, s: wire(snapshot(scopeOf(el), null)), o: g.location.origin });
  }
  function onInput(event) {
    var el = targetOf(event);
    if (isPassword(el)) {
      reportTyped(el);
      reportState();
      return;
    }
    // The account typed after the password belongs to the same sign-in.
    if (!isTextLike(el)) return;
    typedTexts.add(el);
    for (var i = 0; i < touched.length; i++) {
      var field = touched[i];
      if (field.isConnected && field.value && scopeOf(field) === scopeOf(el)) {
        reportTyped(field);
        return;
      }
    }
  }
  function onFocus(event) {
    var el = targetOf(event);
    if (isPassword(el)) {
      reportState();
      return;
    }
    // Focus on an element that is not a field itself and shows no inside: maybe a closed shadow root.
    if (!el || el.nodeType !== 1 || el.shadowRoot || askedHosts.has(el)) return;
    if (/^(INPUT|TEXTAREA|SELECT|BUTTON|A|BODY|HTML|IFRAME)$/.test(el.tagName) || el.isContentEditable) return;
    askedHosts.add(el);
    post({ t: 'closed', o: g.location.origin });
  }
  function onLeave() {
    if (pending) {
      reportCredential(pending, true);
      pending = null;
    }
    // Sign-ins without a form that navigate away on their own.
    var done = [];
    for (var i = 0; i < touched.length; i++) {
      var el = touched[i];
      if (!el.isConnected || !el.value || formOf(el)) continue;
      var scope = scopeOf(el);
      if (done.indexOf(scope) >= 0) continue;
      done.push(scope);
      var snap = snapshot(scope, null);
      if (snap) reportCredential(snap, true);
    }
  }

  // ---- state: is there a password field, and does one hold a value ----

  function known() {
    return touched.concat(adopted);
  }
  function holding() {
    var list = known();
    for (var i = 0; i < list.length; i++) {
      if (list[i].isConnected && isPassword(list[i]) && list[i].value !== '') return true;
    }
    return false;
  }
  function reportState() {
    var held = holding();
    var shown = held || !!doc.querySelector('input[type="password"]') || known().some(function (el) {
      return el.isConnected && isPassword(el);
    });
    var state = (shown ? 'p' : '-') + (held ? 'h' : '-');
    if (held && !heldTimer) heldTimer = g.setInterval(reportState, heldCheckMs);
    if (!held && heldTimer) {
      g.clearInterval(heldTimer);
      heldTimer = 0;
    }
    if (state === lastState) return;
    lastState = state;
    post({ t: 'state', pw: shown, held: held, o: g.location.origin });
  }
  /** Password fields that came with a value (the server filled them in): they are secrets too. */
  function scan() {
    var inputs = doc.querySelectorAll('input');
    for (var i = 0; i < inputs.length && i < 500; i++) {
      var el = inputs[i];
      if (!isPassword(el) || !el.value || el.value.length > MAX_VALUE || touched.indexOf(el) >= 0) continue;
      track(el);
      post({ t: 'held', k: fieldId(el), v: el.value, o: g.location.origin });
    }
    reportState();
  }

  // ---- fill ----

  var setInputValue = Object.getOwnPropertyDescriptor(g.HTMLInputElement.prototype, 'value').set;
  /** Sets a value the way typing does, so frameworks that track input state (React, Vue, …) notice it. */
  function setValue(el, value) {
    try {
      el.focus();
    } catch (error) {}
    setInputValue.call(el, value);
    var input;
    try {
      input = new g.InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText' });
    } catch (error) {
      input = new g.Event('input', { bubbles: true, composed: true });
    }
    el.dispatchEvent(input);
    el.dispatchEvent(new g.Event('change', { bubbles: true }));
  }
  function collectInputs(deep) {
    var out = Array.prototype.slice.call(doc.querySelectorAll('input'));
    for (var a = 0; a < adopted.length; a++) {
      if (adopted[a].isConnected && out.indexOf(adopted[a]) < 0) out.push(adopted[a]);
    }
    if (!deep) return out;
    // Open shadow roots, bounded so a huge page cannot stall the fill.
    var queue = [doc];
    var budget = 20000;
    while (queue.length && budget > 0) {
      var all = queue.shift().querySelectorAll('*');
      for (var i = 0; i < all.length && budget > 0; i++, budget--) {
        var shadow = all[i].shadowRoot;
        if (!shadow) continue;
        out = out.concat(Array.prototype.slice.call(shadow.querySelectorAll('input')));
        queue.push(shadow);
      }
    }
    return out;
  }
  /** The password field of a sign-in form; sign-up and change-password forms are skipped. */
  function loginPassword(inputs) {
    for (var i = 0; i < inputs.length; i++) {
      var el = inputs[i];
      if (!isPassword(el) || !editable(el) || isOneTime(el)) continue;
      var hint = autocomplete(el);
      if (hint.indexOf('new-password') >= 0) continue;
      if (hint.indexOf('current-password') >= 0) return el;
      var siblings = inputsOf(scopeOf(el)).filter(function (other) {
        return isPassword(other) && editable(other) && !isOneTime(other);
      });
      if (siblings.length <= 1) return el;
    }
    return null;
  }
  /** Only a field that clearly belongs to a sign-in is filled on its own (not a newsletter or search box). */
  function signInContext(scope, el) {
    if (autocomplete(el).indexOf('username') >= 0) return true;
    var words = [el.name, el.id];
    if (isFormElement(scope)) {
      words.push(scope.getAttribute('action'), scope.getAttribute('id'), scope.getAttribute('name'));
      words.push(scope.getAttribute('class'));
    }
    var text = words.join(' ');
    return SIGN_IN.test(text) && !NOT_SIGN_IN.test(text);
  }
  function identityField(inputs) {
    for (var i = 0; i < inputs.length; i++) {
      var el = inputs[i];
      if (!isTextLike(el) || !editable(el) || !identityHint(el)) continue;
      var scope = scopeOf(el);
      if (!signInContext(scope, el)) continue;
      var scoped = inputsOf(scope);
      var texts = 0;
      var passwords = 0;
      for (var j = 0; j < scoped.length; j++) {
        if (isPassword(scoped[j]) && visible(scoped[j])) passwords++;
        else if (isTextLike(scoped[j]) && visible(scoped[j])) texts++;
      }
      if (!passwords && texts <= 2) return el;
    }
    return null;
  }
  function siteOf(host) {
    if (/^[0-9.]+$/.test(host) || host.indexOf(':') >= 0 || host.indexOf('.') < 0) return host;
    var parts = host.split('.');
    var n = parts.length;
    var twoLevel = parts[n - 1].length === 2 && /^(co|com|net|org|gov|edu|ac|or|ne|go)$/.test(parts[n - 2]);
    return parts.slice(twoLevel ? -3 : -2).join('.');
  }
  function safeTarget(raw) {
    if (!raw) return true;
    try {
      var url = new g.URL(raw, doc.baseURI);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
      if (g.location.protocol === 'https:' && url.protocol !== 'https:') return false;
      // An address or a bare host name has no "site": only the very same host and port count.
      var here = g.location.hostname;
      if (/^[0-9.]+$/.test(here) || here.indexOf(':') >= 0 || here.indexOf('.') < 0) return url.host === g.location.host;
      return siteOf(url.hostname) === siteOf(here);
    } catch (error) {
      return false;
    }
  }
  /** A form that would send the password to another site is not filled. */
  function safeAction(scope) {
    if (!isFormElement(scope)) return true;
    if (!safeTarget(scope.getAttribute('action'))) return false;
    var overrides = scope.querySelectorAll('[formaction]');
    for (var i = 0; i < overrides.length; i++) {
      if (!safeTarget(overrides[i].getAttribute('formaction'))) return false;
    }
    return true;
  }
  function submitScope(scope, field, button) {
    var chosen = button && button.isConnected ? button : findSubmit(scope, field);
    if (chosen) {
      chosen.click();
      return;
    }
    if (isFormElement(scope)) {
      try {
        g.HTMLFormElement.prototype.requestSubmit.call(scope);
        return;
      } catch (error) {}
    }
    ['keydown', 'keypress', 'keyup'].forEach(function (type) {
      var init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      init.composed = true;
      field.dispatchEvent(new g.KeyboardEvent(type, init));
    });
  }
  function later(scope, field, button) {
    g.setTimeout(function () {
      submitScope(scope, field, button);
    }, 0);
  }
  function anyField(el) {
    return isInput(el) && editable(el) && el.type !== 'hidden';
  }
  /**
   * Fills a sign-in. The fields and the button are looked up by the marks remembered from the user's own sign-in
   * (the recipe) first, by the usual signs of a sign-in form otherwise. Stage 2 is the password step of a two-step
   * sign-in (the account step is not repeated). Submitting happens right after this returns, so the result still
   * reaches the caller when the page navigates.
   */
  function fill(username, password, submit, stage, recipe) {
    recipe = recipe || {};
    var inputs = collectInputs(false);
    var field = fieldByMark(inputs, recipe.password, anyField) || loginPassword(inputs);
    if (!field) {
      inputs = collectInputs(true);
      field = fieldByMark(inputs, recipe.password, anyField) || loginPassword(inputs);
    }
    if (field) {
      everPassword.add(field);
      var scope = scopeOf(field);
      if (!safeAction(scope)) return { status: 'unsafe' };
      var scoped = inputsOf(scope);
      var user = fieldByMark(scoped, recipe.username, isTextLike) || usernameField(scoped, field, false);
      if (user && username && editable(user) && user.value !== username) setValue(user, username);
      setValue(field, password);
      filled.push(field);
      if (submit) later(scope, field, buttonByMark(scope, recipe.submit));
      return { status: 'filled' };
    }
    if (stage === 2 || !username) return { status: 'none' };
    var first = recipe.first || {};
    var account = fieldByMark(inputs, first.username, function (el) {
      return isTextLike(el) && editable(el);
    });
    if (!account) account = identityField(inputs);
    if (!account) return { status: 'none' };
    if (account.value !== username) setValue(account, username);
    if (submit) later(scopeOf(account), account, buttonByMark(scopeOf(account), first.submit));
    return { status: 'username' };
  }
  function empty(el) {
    setInputValue.call(el, '');
    el.dispatchEvent(new g.Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new g.Event('change', { bubbles: true }));
  }
  /** Takes a value out of every field that holds it (a password the site sent back into the page). */
  function wipe(value) {
    var count = 0;
    if (!value) return count;
    var inputs = collectInputs(true);
    for (var i = 0; i < inputs.length; i++) {
      if (inputs[i].value !== value) continue;
      empty(inputs[i]);
      count++;
    }
    reportState();
    return count;
  }
  /**
   * Empties the password fields that fill() filled, if they still hold something (a stand-in after use, a password
   * after a sign-in that did not go through). The caller does not have to send the value again for this.
   */
  function unfill() {
    var count = 0;
    for (var i = 0; i < filled.length; i++) {
      if (!filled[i].isConnected || filled[i].value === '') continue;
      empty(filled[i]);
      count++;
    }
    filled = [];
    reportState();
    return count;
  }

  var listeners = [
    ['submit', onSubmit],
    ['keydown', onKeydown],
    ['click', onClick],
    ['input', onInput],
    ['change', onInput],
    ['focusin', onFocus],
    ['pagehide', onLeave],
  ];
  /**
   * Adds a field the script cannot reach by itself: one inside a closed shadow root, handed over by the main
   * process. Events do not leave such a root with their real target, so the root gets its own listeners.
   */
  function adopt(el) {
    if (!isInput(el)) return false;
    if (adopted.indexOf(el) < 0) {
      adopted.push(el);
      if (adopted.length > 50) adopted.shift();
    }
    var root = el.getRootNode ? el.getRootNode() : null;
    if (root && root !== doc && root.mode === 'closed' && !hookedRoots.has(root)) {
      hookedRoots.add(root);
      listeners.forEach(function (entry) {
        if (entry[0] !== 'pagehide') root.addEventListener(entry[0], entry[1], true);
      });
    }
    if (isPassword(el) && el.value && el.value.length <= MAX_VALUE && touched.indexOf(el) < 0) {
      track(el);
      post({ t: 'held', k: fieldId(el), v: el.value, o: g.location.origin });
    }
    reportState();
    return true;
  }

  listeners.forEach(function (entry) {
    g.addEventListener(entry[0], entry[1], true);
  });
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', scan);
  else scan();
  g.addEventListener('load', scan);
  g.__paiVault = {
    fill: fill,
    wipe: wipe,
    unfill: unfill,
    adopt: adopt,
    dispose: function () {
      listeners.forEach(function (entry) {
        g.removeEventListener(entry[0], entry[1], true);
      });
      doc.removeEventListener('DOMContentLoaded', scan);
      g.removeEventListener('load', scan);
      if (heldTimer) g.clearInterval(heldTimer);
      pending = null;
      delete g.__paiVault;
    },
  };
  return g.__paiVault;
}`;

/** The script as one statement; evaluating it twice in the same world is harmless. */
export function vaultPageScript(binding: string): string {
  const args = [JSON.stringify(binding), JSON.stringify(TENTATIVE_CHECKS_MS), String(HELD_CHECK_MS)].join(', ');
  return `void (${SOURCE})(globalThis, ${args});`;
}

/** Declarations for `Runtime.callFunctionOn`: credentials travel as call arguments, never as source text. */
export const VAULT_FILL_FUNCTION =
  'function (username, password, submit, stage, recipe) {' +
  ' return globalThis.__paiVault ? globalThis.__paiVault.fill(username, password, submit, stage, recipe) : { status: "none" }; }';
export const VAULT_WIPE_FUNCTION =
  'function (value) { return globalThis.__paiVault ? globalThis.__paiVault.wipe(value) : 0; }';
export const VAULT_UNFILL_FUNCTION =
  'function () { return globalThis.__paiVault ? globalThis.__paiVault.unfill() : 0; }';
/** Called with a page element as `this` (a field inside a closed shadow root). */
export const VAULT_ADOPT_FUNCTION =
  'function () { return globalThis.__paiVault ? globalThis.__paiVault.adopt(this) : false; }';

export type FillStatus = 'filled' | 'username' | 'none' | 'unsafe';
