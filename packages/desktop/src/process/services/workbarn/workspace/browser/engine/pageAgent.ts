/**
 * The script the engine runs INSIDE each page (and each frame), in an isolated world the page's own scripts cannot
 * see. It is kept as source text because it is sent over the DevTools protocol; nothing here runs in the main
 * process. It must stay plain browser JavaScript without template literals (the text is a `String.raw` template).
 *
 * What it does: gives elements stable ids ("refs") that stay bound to the element itself, lists what can be clicked
 * or filled, finds elements, checks that an element can really receive a click, and performs script-level actions.
 * Password values never leave this script: a secret field is reported as filled / empty only.
 */

export const PAGE_AGENT_WORLD = '__workbarn_browser';

/** Body of `function (PREFIX, BASE, EXTRA) { … }`; `EXTRA` adds the reading functions (see `pageAgentRead.ts`). */
export const PAGE_AGENT_CORE = String.raw`
  'use strict';
  if (globalThis.__pai) return;
  let seq = BASE || 0;
  const DOC = Math.random().toString(36).slice(2);
  const refs = new Map();
  const ids = new WeakMap();
  const secrets = new WeakSet();
  const lastRects = new WeakMap();
  const registry =
    typeof FinalizationRegistry === 'function' ? new FinalizationRegistry((ref) => refs.delete(ref)) : null;

  function refOf(el) {
    let ref = ids.get(el);
    if (!ref) {
      ref = PREFIX + 'e' + ++seq;
      ids.set(el, ref);
      refs.set(ref, new WeakRef(el));
      if (registry) registry.register(el, ref);
    }
    return ref;
  }
  function byRef(ref) {
    const weak = refs.get(ref);
    const el = weak && weak.deref();
    return el && el.isConnected ? el : null;
  }
  function clean(text, max) {
    text = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    return max && text.length > max ? text.slice(0, max - 1) + '…' : text;
  }
  function attr(el, name) {
    return el.getAttribute(name) || '';
  }

  /** Children in the flattened tree: shadow roots are entered, slots show what is slotted into them. */
  function kids(el) {
    if (el.shadowRoot) return el.shadowRoot.children;
    if (el.localName === 'slot') {
      const assigned = el.assignedElements({ flatten: true });
      if (assigned.length) return assigned;
    }
    return el.children;
  }
  function each(root, visit) {
    const stack = [root];
    while (stack.length) {
      const el = stack.pop();
      if (visit(el) === false) continue;
      const list = kids(el);
      for (let i = list.length - 1; i >= 0; i--) stack.push(list[i]);
    }
  }
  function queryAll(selector, root) {
    const out = [];
    const dig = (scope) => {
      let list;
      try {
        list = scope.querySelectorAll(selector);
      } catch (error) {
        throw new Error('Invalid CSS selector: ' + selector);
      }
      for (let i = 0; i < list.length; i++) out.push(list[i]);
      const all = scope.querySelectorAll('*');
      for (let i = 0; i < all.length; i++) if (all[i].shadowRoot) dig(all[i].shadowRoot);
    };
    dig(root || document);
    return out;
  }
  function deepActive() {
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
    return active;
  }

  /**
   * Whether an element lets its content show. checkVisibility() says no for every display:contents element, because it
   * has no box of its own; what is inside it (whole feeds on sites built from web components) is on the page all the same.
   */
  function shown(el, options) {
    if (!el.checkVisibility || el.checkVisibility(options)) return true;
    const style = getComputedStyle(el);
    return style.display === 'contents' && (!(options && options.visibilityProperty) || style.visibility === 'visible');
  }
  /** A page on no window has no viewport: everything lays out at zero size, so sizes say nothing there. */
  function noViewport() {
    return innerWidth < 2 || innerHeight < 2;
  }
  function visible(el) {
    if (!el.isConnected) return false;
    if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })) {
      // No box of its own: it is visible when something in it is.
      if (getComputedStyle(el).display === 'contents')
        for (let i = 0; i < el.children.length; i++) if (visible(el.children[i])) return true;
      return false;
    }
    if (noViewport()) return true;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  // A page on no window has no viewport; since its engine keeps parked pages drawing it still calls itself visible.
  function notShown() {
    return document.visibilityState !== 'visible' || noViewport();
  }

  function offscreen(rect) {
    if (noViewport()) return false;
    return rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth;
  }

  const INPUT_ROLES = {
    checkbox: 'checkbox',
    radio: 'radio',
    range: 'slider',
    number: 'spinbutton',
    button: 'button',
    submit: 'button',
    reset: 'button',
    image: 'button',
    search: 'searchbox',
    file: 'file',
  };
  const ACTIVE = {
    button: 1,
    link: 1,
    checkbox: 1,
    radio: 1,
    tab: 1,
    menuitem: 1,
    menuitemcheckbox: 1,
    menuitemradio: 1,
    option: 1,
    switch: 1,
    combobox: 1,
    textbox: 1,
    searchbox: 1,
    slider: 1,
    spinbutton: 1,
    treeitem: 1,
    listbox: 1,
    file: 1,
  };
  const FIELD = { checkbox: 1, radio: 1, switch: 1, combobox: 1, textbox: 1, searchbox: 1, slider: 1, spinbutton: 1, listbox: 1, file: 1 };
  const SKIP = { script: 1, style: 1, noscript: 1, template: 1, head: 1, svg: 1, select: 1 };

  function inputType(el) {
    return el.localName === 'input' ? (attr(el, 'type') || 'text').toLowerCase() : '';
  }
  function roleOf(el) {
    const explicit = attr(el, 'role').trim();
    if (explicit) return explicit.split(/\s+/)[0].toLowerCase();
    const tag = el.localName;
    if (tag === 'a' || tag === 'area') return el.hasAttribute('href') ? 'link' : '';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'input') {
      const type = inputType(el);
      return type === 'hidden' ? '' : INPUT_ROLES[type] || 'textbox';
    }
    if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'option') return 'option';
    if (tag === 'iframe' || tag === 'frame') return 'iframe';
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return 'textbox';
    return '';
  }
  /** A field whose value must never be shown. Once secret, always secret ("show password" toggles the type). */
  function secret(el) {
    if (secrets.has(el)) return true;
    if (el.localName !== 'input') return false;
    const auto = ' ' + attr(el, 'autocomplete').toLowerCase() + ' ';
    const hint = attr(el, 'name') + ' ' + el.id;
    if (
      inputType(el) === 'password' ||
      /\s(current-password|new-password|one-time-code|cc-number|cc-csc)\s/.test(auto) ||
      /passw(or)?d|passwd|pwd|passcode|secret|cvv|cvc|(^|[^a-z])otp([^a-z]|$)/i.test(hint)
    ) {
      secrets.add(el);
      return true;
    }
    return false;
  }
  function disabled(el) {
    return !!(el.disabled || attr(el, 'aria-disabled') === 'true' || (el.closest && el.closest('fieldset[disabled]')));
  }

  function textOf(el, max) {
    const text = el.innerText;
    return clean(text == null ? el.textContent : text, max);
  }
  function labelOwnText(label) {
    let out = '';
    const walk = (node) => {
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3) out += child.nodeValue;
        else if (child.nodeType === 1 && !/^(select|textarea|input|button|script|style)$/.test(child.localName))
          walk(child);
      }
    };
    walk(label);
    return out;
  }
  function ariaName(el) {
    const by = attr(el, 'aria-labelledby');
    if (by) {
      const root = el.getRootNode();
      const text = by
        .split(/\s+/)
        .map((id) => (root.getElementById ? root.getElementById(id) : null))
        .filter(Boolean)
        .map((target) => textOf(target, 80))
        .join(' ');
      if (text.trim()) return clean(text, 80);
    }
    return clean(attr(el, 'aria-label'), 80);
  }
  function nameOf(el) {
    let name = ariaName(el);
    if (name) return name;
    const tag = el.localName;
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      const type = inputType(el);
      if (type === 'button' || type === 'submit' || type === 'reset') return clean(el.value || type, 80);
      if (el.labels && el.labels.length) {
        name = clean(Array.prototype.map.call(el.labels, labelOwnText).join(' '), 80);
        if (name) return name;
      }
      return clean(attr(el, 'placeholder') || attr(el, 'title') || attr(el, 'alt') || attr(el, 'name') || el.id, 80);
    }
    if (tag === 'img') return clean(attr(el, 'alt') || attr(el, 'title'), 80);
    name = textOf(el, 80);
    if (name) return name;
    name = clean(attr(el, 'title') || attr(el, 'value'), 80);
    if (name) return name;
    const inner = el.querySelector('img[alt], [aria-label], [title]');
    return inner ? clean(attr(inner, 'alt') || attr(inner, 'aria-label') || attr(inner, 'title'), 80) : '';
  }
  function brief(el) {
    if (!el || !el.localName) return 'nothing';
    const role = roleOf(el);
    const name = clean(nameOf(el), 40);
    let text = role || el.localName;
    if (!role) {
      if (el.id) text += '#' + el.id;
      else if (typeof el.className === 'string' && el.className.trim()) text += '.' + el.className.trim().split(/\s+/)[0];
    }
    return name ? text + ' "' + name + '"' : text;
  }
  function contextOf(el) {
    const parts = [];
    const box =
      el.parentElement &&
      el.parentElement.closest('dialog,[role=dialog],[role=alertdialog],form,nav,header,footer,aside,[role=menu]');
    if (box) {
      const kind = attr(box, 'role') || box.localName;
      let label = ariaName(box);
      if (!label && kind === 'form') label = clean(attr(box, 'name') || box.id, 40);
      if (!label && (kind === 'dialog' || kind === 'alertdialog')) {
        const heading = box.querySelector('h1,h2,h3,[role=heading]');
        if (heading) label = textOf(heading, 40);
      }
      parts.push(label ? kind + ' "' + label + '"' : kind);
    }
    const row = el.closest && el.closest('tr,[role=row]');
    if (row && row !== el) {
      const text = textOf(row, 60);
      if (text) parts.push('row "' + text + '"');
    }
    return parts.join(', ');
  }
  /** The visible label of a control that is itself hidden (styled check boxes, file buttons). */
  function labelFor(el) {
    const type = inputType(el);
    if (type !== 'checkbox' && type !== 'radio' && type !== 'file') return null;
    const labels = el.labels || [];
    for (let i = 0; i < labels.length; i++) if (visible(labels[i])) return labels[i];
    return null;
  }

  function info(el, fallback) {
    const tag = el.localName;
    const role = roleOf(el) || fallback || tag;
    const item = { ref: refOf(el), role: role, name: nameOf(el), tag: tag };
    const type = inputType(el);
    if (type) item.type = type;
    if (type === 'checkbox' || type === 'radio') item.checked = el.indeterminate ? 'mixed' : el.checked;
    else if (secret(el)) {
      item.secret = true;
      item.filled = el.value !== '';
    } else if (type === 'file')
      item.value = clean(Array.prototype.map.call(el.files || [], (file) => file.name).join(', '), 120);
    else if (tag === 'input' && !/^(button|submit|reset|image)$/.test(type)) item.value = clean(el.value, 120);
    else if (tag === 'textarea') item.value = clean(el.value, 120);
    else if (tag === 'select') {
      const label = (option) => clean(option.label || option.text, 60);
      item.value = Array.prototype.map.call(el.selectedOptions, label).join(', ');
      item.options = Array.prototype.slice.call(el.options, 0, 25).map(label);
      if (el.options.length > 25) item.options.push('… ' + (el.options.length - 25) + ' more');
    } else if (role === 'textbox' && el.isContentEditable) item.value = clean(el.innerText, 120);
    const ariaChecked = attr(el, 'aria-checked');
    if (item.checked === undefined && ariaChecked) item.checked = ariaChecked === 'mixed' ? 'mixed' : ariaChecked === 'true';
    if (disabled(el)) item.disabled = true;
    const expanded = attr(el, 'aria-expanded');
    if (expanded) item.expanded = expanded === 'true';
    if (attr(el, 'aria-selected') === 'true' || (tag === 'option' && el.selected)) item.selected = true;
    if (el.required || attr(el, 'aria-required') === 'true') item.required = true;
    if (el.readOnly) item.readonly = true;
    if (deepActive() === el) item.focused = true;
    if (role === 'link') {
      const href = attr(el, 'href');
      if (href && href.charAt(0) !== '#' && !/^javascript:/i.test(href))
        item.href = href.length > 100 ? href.slice(0, 99) + '…' : href;
    }
    const context = contextOf(el);
    if (context) item.context = context;
    if (offscreen((visible(el) ? el : labelFor(el) || el).getBoundingClientRect())) item.offscreen = true;
    return item;
  }

  /** Walks the page once and reports every element a user could act on (and, for find, text matches). */
  function scan(root, onActive, onOther) {
    const found = new WeakSet();
    const inside = (el) => {
      for (let up = el.parentElement, i = 0; up && i < 8; up = up.parentElement, i++) if (found.has(up)) return true;
      return false;
    };
    each(root, (el) => {
      const tag = el.localName;
      if (tag !== 'select' && SKIP[tag]) return false;
      if (!shown(el)) {
        if (tag === 'input' && labelFor(el)) onActive(el, roleOf(el));
        return false;
      }
      let role = roleOf(el);
      if (role === 'iframe') return false;
      if (!ACTIVE[role]) {
        const tab = el.getAttribute('tabindex');
        if (el.hasAttribute('onclick') || (tab !== null && tab !== '-1' && tag !== 'body' && tag !== 'html'))
          role = role || 'clickable';
        else if (
          tag !== 'label' &&
          tag !== 'html' &&
          tag !== 'body' &&
          getComputedStyle(el).cursor === 'pointer' &&
          !(el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer') &&
          !inside(el)
        )
          role = role || 'clickable';
        else role = '';
      }
      if (role && (visible(el) || labelFor(el))) {
        found.add(el);
        onActive(el, role);
      } else if (onOther) onOther(el);
      return tag !== 'select';
    });
  }
  function scopeOf(o) {
    if (o && o.ref) {
      const el = byRef(o.ref);
      if (!el) return { gone: true };
      return { root: el };
    }
    if (o && o.selector) {
      const el = queryAll(o.selector)[0];
      if (!el) return { error: 'No element matches selector ' + o.selector };
      return { root: el };
    }
    return { root: document.documentElement };
  }
  function snapshot(o) {
    o = o || {};
    const scope = scopeOf(o);
    if (!scope.root) return scope;
    const limit = o.limit || 400;
    const items = [];
    let truncated = 0;
    scan(scope.root, (el, role) => {
      if (o.viewport && offscreen(el.getBoundingClientRect())) return;
      if (items.length < limit) items.push(info(el, role));
      else truncated++;
    });
    return { items: items, truncated: truncated, doc: DOC, url: location.href, title: document.title };
  }

  function norm(text) {
    return clean(text).toLowerCase().replace(/[\s:*]+$/, '');
  }
  function score(hay, needle, top) {
    hay = norm(hay);
    if (!hay) return 0;
    // The half point marks a complete match (see whole()).
    if (hay === needle) return top + 0.5;
    if (hay.indexOf(needle) === 0) return top - 20;
    return hay.indexOf(needle) >= 0 ? top - 40 : 0;
  }
  function whole(points) {
    return points % 1 !== 0;
  }
  /** Ranked matches of a locator: [{ el, role, score }]. */
  function search(q) {
    const needle = norm(q.field != null ? q.field : q.text || '');
    const role = (q.role || '').toLowerCase();
    const out = [];
    const push = (el, itsRole, points) => {
      if (!q.hidden && !visible(el) && !labelFor(el)) return;
      out.push({ el: el, role: itsRole, score: points - (offscreen(el.getBoundingClientRect()) ? 1 : 0) });
    };
    if (q.selector) {
      queryAll(q.selector).forEach((el) => push(el, roleOf(el) || el.localName, 100));
      return out;
    }
    const isField = q.field != null;
    const taken = new WeakSet();
    scan(
      document.documentElement,
      (el, itsRole) => {
        if (isField && !FIELD[itsRole]) return;
        if (role && itsRole !== role && !(role === 'textbox' && itsRole === 'searchbox')) return;
        let points = 100;
        if (needle) {
          points = Math.max(
            score(nameOf(el), needle, 100),
            score(attr(el, 'placeholder'), needle, 90),
            score(attr(el, 'name'), needle, isField ? 90 : 60),
            score(el.id, needle, isField ? 90 : 60),
            score(attr(el, 'title'), needle, 70),
            secret(el) || isField ? 0 : score(el.value, needle, 60)
          );
          if (!points || (q.exact && !whole(points))) return;
        }
        taken.add(el);
        push(el, itsRole, points);
      },
      needle && !role && !isField
        ? (el) => {
            let own = '';
            for (let child = el.firstChild; child; child = child.nextSibling)
              if (child.nodeType === 3) own += child.nodeValue;
            const points = score(own, needle, 50);
            if (!points || (q.exact && !whole(points))) return;
            for (let up = el, i = 0; up && i < 6; up = up.parentElement, i++) if (taken.has(up)) return;
            push(el, 'text', points);
          }
        : null
    );
    out.sort((a, b) => b.score - a.score);
    return out;
  }
  function find(q) {
    const matches = search(q || {});
    const limit = (q && q.limit) || 20;
    return {
      total: matches.length,
      items: matches.slice(0, limit).map((match) => {
        const item = info(match.el, match.role);
        if (match.role === 'text') item.text = textOf(match.el, 160);
        return item;
      }),
    };
  }
  /** Resolves a locator to one element (the best match, or the nth). */
  function locate(q) {
    if (q.ref) return byRef(q.ref) ? { ref: q.ref, total: 1 } : { gone: true };
    const matches = search(q);
    const pick = matches[q.nth || 0];
    if (!pick) return { total: matches.length };
    return {
      ref: refOf(pick.el),
      total: matches.length,
      others: matches
        .filter((match) => match !== pick)
        .slice(0, 4)
        .map((match) => info(match.el, match.role)),
    };
  }

  function hitTest(x, y) {
    let hit = document.elementFromPoint(x, y);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }
  /** True when an event on "hit" reaches "el": it is el, inside it, or its label. */
  function related(el, hit) {
    if (!hit) return false;
    for (let node = hit; node; node = node.parentNode || node.host) if (node === el) return true;
    const labels = el.labels || [];
    for (let i = 0; i < labels.length; i++) if (labels[i].contains(hit)) return true;
    const label = hit.closest ? hit.closest('label') : null;
    return !!(label && label.control === el);
  }
  /**
   * Can the element take a click right now? Visible, enabled, not moving, and the top-most thing at its position.
   * The caller polls this; "stable" means two polls in a row saw the same position.
   */
  function check(ref, o) {
    o = o || {};
    const el = byRef(ref);
    if (!el) return { gone: true };
    const res = {
      ok: false,
      hidden: notShown(),
      secret: secret(el),
      tag: el.localName,
      type: inputType(el),
      editable: !!el.isContentEditable,
      desc: brief(el),
      name: clean(nameOf(el), 60),
      role: roleOf(el) || el.localName,
    };
    let target = el;
    if (!visible(el)) {
      target = labelFor(el);
      if (!target) {
        res.reason = 'it is not visible';
        return res;
      }
    }
    if (o.enabled !== false && disabled(el)) {
      res.reason = 'it is disabled';
      return res;
    }
    if (o.editable && el.readOnly) {
      res.reason = 'it is read-only';
      return res;
    }
    let rect = target.getBoundingClientRect();
    if (rect.top < 0 || rect.left < 0 || rect.bottom > innerHeight || rect.right > innerWidth) {
      target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      rect = target.getBoundingClientRect();
    }
    const key = [rect.left, rect.top, rect.width, rect.height].join(',');
    const last = lastRects.get(target);
    const now = Date.now();
    lastRects.set(target, { key: key, at: now });
    if (!last || last.key !== key || now - last.at > 1500) {
      res.reason = 'it is still moving';
      return res;
    }
    res.x = rect.left + rect.width / 2;
    res.y = rect.top + rect.height / 2;
    res.box = [rect.left, rect.top, rect.width, rect.height];
    if (o.hit === false) {
      res.ok = true;
      return res;
    }
    // A page on no window has no viewport at all: nothing can be hit-tested there, and the action runs at script level.
    if (res.hidden && (innerWidth < 2 || innerHeight < 2)) {
      res.ok = true;
      return res;
    }
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, innerWidth);
    const bottom = Math.min(rect.bottom, innerHeight);
    if (right - left < 1 || bottom - top < 1) {
      res.reason = 'it is outside the visible area';
      return res;
    }
    const points = [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75]];
    let blocker = null;
    for (let i = 0; i < points.length; i++) {
      const x = left + (right - left) * points[i][0];
      const y = top + (bottom - top) * points[i][1];
      const hit = hitTest(x, y);
      if (related(el, hit) || related(target, hit)) {
        res.ok = true;
        res.x = x;
        res.y = y;
        return res;
      }
      blocker = blocker || hit;
    }
    res.reason = 'it is covered by ' + brief(blocker);
    return res;
  }

  /** Locate and check in one round trip. */
  function probe(q, o) {
    const hit = locate(q);
    if (hit.ref) hit.check = check(hit.ref, o);
    return hit;
  }

  let armed = null;
  /** Watches whether real input events arrive, and whether they land on the element. */
  function arm(ref) {
    disarm();
    const el = ref ? byRef(ref) : null;
    if (ref && !el) return { gone: true };
    const state = { down: false, click: false, hit: false, key: false, move: false, other: '' };
    const types = ['pointerdown', 'mousedown', 'mouseup', 'click', 'keydown', 'mousemove'];
    const onEvent = (event) => {
      if (event.type === 'keydown') {
        state.key = true;
        return;
      }
      const path = event.composedPath ? event.composedPath() : [event.target];
      const on = !!el && (path.indexOf(el) >= 0 || related(el, path[0]));
      if (event.type === 'mousemove') {
        if (on) state.move = true;
        return;
      }
      if (event.type === 'pointerdown' || event.type === 'mousedown') state.down = true;
      if (event.type === 'click') state.click = true;
      if (on) state.hit = true;
      else state.other = brief(path[0]);
    };
    types.forEach((type) => window.addEventListener(type, onEvent, true));
    armed = { state: state, off: () => types.forEach((type) => window.removeEventListener(type, onEvent, true)) };
    return { ok: true };
  }
  function armedState() {
    return armed ? armed.state : null;
  }
  function disarm() {
    if (!armed) return null;
    armed.off();
    const state = armed.state;
    armed = null;
    return state;
  }

  function mouse(target, type, more) {
    const rect = target.getBoundingClientRect();
    const init = Object.assign(
      {
        bubbles: type.indexOf('enter') < 0,
        cancelable: true,
        composed: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
        button: 0,
      },
      more || {}
    );
    const Ctor = type.indexOf('pointer') === 0 && window.PointerEvent ? PointerEvent : MouseEvent;
    if (Ctor !== MouseEvent) Object.assign(init, { pointerId: 1, isPrimary: true, pointerType: 'mouse' });
    target.dispatchEvent(new Ctor(type, init));
  }
  /** Script-level click, for pages that cannot take real input (not on a visible surface). */
  function jsClick(ref, o) {
    const el = byRef(ref);
    if (!el) return { gone: true };
    const target = visible(el) ? el : labelFor(el) || el;
    ['pointerover', 'pointerenter', 'mouseover', 'mouseenter'].forEach((type) => mouse(target, type));
    mouse(target, 'pointerdown', { buttons: 1 });
    mouse(target, 'mousedown', { buttons: 1 });
    try {
      if (target.focus) target.focus({ preventScroll: true });
    } catch (error) {}
    mouse(target, 'pointerup');
    mouse(target, 'mouseup');
    if (typeof target.click === 'function') target.click();
    else mouse(target, 'click');
    if (o && o.double) mouse(target, 'dblclick', { detail: 2 });
    return { ok: true };
  }
  function jsHover(ref) {
    const el = byRef(ref);
    if (!el) return { gone: true };
    ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove'].forEach((type) =>
      mouse(el, type)
    );
    return { ok: true };
  }
  function focus(ref, o) {
    const el = byRef(ref);
    if (!el) return { gone: true };
    try {
      el.focus({ preventScroll: true });
      if (el.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(el);
        if (!(o && o.all)) range.collapse(false);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      } else if (o && o.all && el.select) el.select();
      else if (el.setSelectionRange && typeof el.value === 'string')
        el.setSelectionRange(el.value.length, el.value.length);
    } catch (error) {}
    return { ok: true, focused: deepActive() === el, hidden: notShown() };
  }
  function fire(el, type) {
    el.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
  }
  /** Sets a field's value the way frameworks notice: the element's own setter, then input and change events. */
  function setValue(ref, value, o) {
    const el = byRef(ref);
    if (!el) return { gone: true };
    value = String(value);
    if (el.isContentEditable) {
      focus(ref, { all: !(o && o.append) });
      if (!document.execCommand('insertText', false, value)) {
        el.textContent = (o && o.append ? el.textContent : '') + value;
        fire(el, 'input');
      }
      return { ok: true };
    }
    if (!('value' in el)) return { error: brief(el) + ' is not a field that can be filled' };
    if (inputType(el) === 'file') return { error: 'Use the upload action for a file field' };
    try {
      el.focus({ preventScroll: true });
    } catch (error) {}
    el.value = o && o.append ? el.value + value : value;
    fire(el, 'input');
    fire(el, 'change');
    return { ok: true };
  }
  /** Compares inside the page, so a secret value is never sent out for checking. */
  function valueState(ref, expected) {
    const el = byRef(ref);
    if (!el) return { gone: true };
    const value = el.isContentEditable ? el.innerText : String(el.value == null ? '' : el.value);
    const res = { same: value === expected, empty: value === '', has: expected !== '' && value.indexOf(expected) >= 0, length: value.length };
    if (!secret(el)) res.value = clean(value, 80);
    return res;
  }
  function choose(ref, values) {
    const el = byRef(ref);
    if (!el) return { gone: true };
    if (el.localName !== 'select')
      return { error: brief(el) + ' is not a <select>; click it and then click the option instead' };
    const options = Array.prototype.slice.call(el.options);
    const label = (option) => clean(option.label || option.text, 60);
    const wanted = [].concat(values).map((value) => {
      const text = norm(value);
      return (
        options.find((option) => option.value === String(value)) ||
        options.find((option) => norm(label(option)) === text) ||
        options.find((option) => norm(label(option)).indexOf(text) >= 0)
      );
    });
    const missing = wanted.findIndex((option) => !option);
    if (missing >= 0)
      return {
        error: 'No option matches ' + JSON.stringify([].concat(values)[missing]),
        options: options.slice(0, 30).map(label),
      };
    if (el.multiple) options.forEach((option) => (option.selected = wanted.indexOf(option) >= 0));
    else el.value = wanted[0].value;
    fire(el, 'input');
    fire(el, 'change');
    return { ok: true, picked: wanted.map(label) };
  }
  function checkedState(ref) {
    const el = byRef(ref);
    if (!el) return { gone: true };
    const aria = attr(el, 'aria-checked') || attr(el, 'aria-pressed');
    const native = inputType(el) === 'checkbox' || inputType(el) === 'radio';
    return { checked: native ? el.checked : aria === 'true', native: native };
  }
  function setChecked(ref, want) {
    const el = byRef(ref);
    if (!el) return { gone: true };
    if (!('checked' in el)) return { error: brief(el) + ' cannot be checked by script' };
    el.checked = !!want;
    fire(el, 'input');
    fire(el, 'change');
    return { ok: true };
  }
  /** The radio button of the same group whose value or label is the given one. */
  function radio(ref, value) {
    const el = byRef(ref);
    if (!el) return { gone: true };
    const text = norm(value);
    const root = el.form || el.getRootNode();
    const group = Array.prototype.filter.call(
      root.querySelectorAll('input[type=radio]'),
      (other) => other.name === el.name
    );
    const pick = group.find((other) => norm(other.value) === text || norm(nameOf(other)) === text);
    return pick ? { ref: refOf(pick) } : { error: 'No choice "' + value + '"', options: group.map((other) => nameOf(other)) };
  }
  function scroll(ref, o) {
    o = o || {};
    const el = ref ? byRef(ref) : null;
    if (ref && !el) return { gone: true };
    const page = document.scrollingElement || document.documentElement;
    if (o.to === 'top') (el || page).scrollTo({ top: 0, behavior: 'instant' });
    else if (o.to === 'bottom') (el || page).scrollTo({ top: (el || page).scrollHeight, behavior: 'instant' });
    else if (typeof o.dy === 'number') (el || page).scrollBy({ top: o.dy, behavior: 'instant' });
    else if (el) el.scrollIntoView({ block: 'center', behavior: 'instant' });
    return { ok: true, y: Math.round(page.scrollTop), max: Math.max(0, Math.round(page.scrollHeight - innerHeight)) };
  }
  /** Keyboard fallback: synthetic key events plus the default action that matters most (Enter submits / clicks). */
  function jsKey(k) {
    const el = deepActive() || document.body;
    const init = {
      key: k.key,
      code: k.code,
      keyCode: k.keyCode,
      which: k.keyCode,
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey: !!k.ctrl,
      shiftKey: !!k.shift,
      altKey: !!k.alt,
      metaKey: !!k.meta,
    };
    const go = el.dispatchEvent(new KeyboardEvent('keydown', init));
    if (go && k.text) el.dispatchEvent(new KeyboardEvent('keypress', init));
    if (go && k.key === 'Enter') {
      const tag = el.localName;
      if (tag === 'input' && el.form) {
        if (el.form.requestSubmit) el.form.requestSubmit();
        else el.form.submit();
      } else if (tag === 'button' || tag === 'a' || tag === 'summary' || attr(el, 'role') === 'button') el.click();
    }
    if (go && k.key === ' ' && (el.localName === 'button' || inputType(el) === 'checkbox')) el.click();
    el.dispatchEvent(new KeyboardEvent('keyup', init));
    return { ok: true };
  }
  /** The button that submits the form the element belongs to; without one, the form is submitted directly. */
  function submit(ref) {
    const el = byRef(ref);
    if (!el) return { gone: true };
    const form = el.form || (el.closest && el.closest('form'));
    if (!form) return { error: 'The element is not inside a form; click the submit button instead' };
    const buttons = form.querySelectorAll('button[type=submit], input[type=submit], input[type=image], button:not([type])');
    for (let i = 0; i < buttons.length; i++)
      if (visible(buttons[i]) && !disabled(buttons[i])) return { ref: refOf(buttons[i]) };
    if (form.requestSubmit) form.requestSubmit();
    else form.submit();
    return { ok: true, direct: true };
  }

  let mutatedAt = Date.now();
  try {
    new MutationObserver(() => (mutatedAt = Date.now())).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  } catch (error) {}
  function state() {
    // The top page always counts (it may be on no window, with no viewport); a frame only when it has a size.
    let frameShown = window === window.top || !noViewport();
    try {
      if (window.frameElement) frameShown = frameShown && visible(window.frameElement);
    } catch (error) {}
    return {
      doc: DOC,
      url: location.href,
      title: document.title,
      ready: document.readyState,
      hidden: notShown(),
      shown: frameShown,
      quiet: Date.now() - mutatedAt,
    };
  }

  /** Secret fields are drawn as dots while a picture is taken ("show password" may have made one readable). */
  let masked = [];
  function maskSecrets(on) {
    for (let i = 0; i < masked.length; i++)
      masked[i].el.style.setProperty('-webkit-text-security', masked[i].value, masked[i].priority);
    masked = [];
    if (!on) return { ok: true };
    const fields = queryAll(document, 'input, textarea');
    for (let i = 0; i < fields.length; i++) {
      const el = fields[i];
      if (!secret(el)) continue;
      masked.push({
        el: el,
        value: el.style.getPropertyValue('-webkit-text-security'),
        priority: el.style.getPropertyPriority('-webkit-text-security'),
      });
      el.style.setProperty('-webkit-text-security', 'disc', 'important');
    }
    return { ok: true, count: masked.length };
  }

  const api = {
    maskSecrets: maskSecrets,
    snapshot: snapshot,
    find: find,
    locate: locate,
    check: check,
    probe: probe,
    arm: arm,
    armedState: armedState,
    disarm: disarm,
    jsClick: jsClick,
    jsHover: jsHover,
    focus: focus,
    setValue: setValue,
    valueState: valueState,
    choose: choose,
    checkedState: checkedState,
    setChecked: setChecked,
    radio: radio,
    scroll: scroll,
    jsKey: jsKey,
    submit: submit,
    state: state,
    describe: (ref) => {
      const el = byRef(ref);
      return el ? info(el) : { gone: true };
    },
  };
  const tools = {
    byRef: byRef,
    refOf: refOf,
    clean: clean,
    attr: attr,
    visible: visible,
    shown: shown,
    secret: secret,
    nameOf: nameOf,
    textOf: textOf,
    inputType: inputType,
    queryAll: queryAll,
    each: each,
    scopeOf: scopeOf,
  };
  if (EXTRA) EXTRA(api, tools);
  globalThis.__pai = {
    el: byRef,
    call: (name, args) => {
      if (!api[name]) throw new Error('Unknown page function ' + name);
      return Promise.resolve(api[name].apply(null, args || [])).then((value) =>
        JSON.stringify({ v: value === undefined ? null : value, n: seq })
      );
    },
  };
`;
