/**
 * The reading half of the in-page script (see `pageAgent.ts` for why it is source text): turns the visible page into
 * clean Markdown — headings, paragraphs, lists, links, tables — and lists the visible text lines used to report what
 * an action changed. Hidden content is left out; password fields are shown as filled / empty only.
 * Backticks are written as `\x60` because this text is a `String.raw` template.
 */

/** Body of `function (api, t) { … }`; `t` are the helpers of the core script. */
export const PAGE_AGENT_READ = String.raw`
  const TICK = '\x60';
  const DROP = { script: 1, style: 1, noscript: 1, template: 1, head: 1, canvas: 1, video: 1, audio: 1, object: 1, embed: 1 };
  const BLOCK =
    /^(address|article|aside|blockquote|details|dialog|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|header|hgroup|li|main|nav|ol|p|section|summary|ul|tr|td|th|thead|tbody|tfoot|caption|legend|body|html)$/;

  function nodes(el) {
    if (el.shadowRoot) return el.shadowRoot.childNodes;
    if (el.localName === 'slot') {
      const assigned = el.assignedNodes({ flatten: true });
      if (assigned.length) return assigned;
    }
    return el.childNodes;
  }
  function inner(el, ctx) {
    let out = '';
    const list = nodes(el);
    for (let i = 0; i < list.length; i++) out += md(list[i], ctx);
    return out;
  }
  function quote(name) {
    return name ? ' "' + name + '"' : '';
  }
  function control(el) {
    const tag = el.localName;
    const type = t.inputType(el);
    if (type === 'hidden') return '';
    const name = t.nameOf(el);
    if (tag === 'button' || type === 'submit' || type === 'button' || type === 'reset' || type === 'image')
      return name ? '[button: ' + name + ']' : '';
    if (type === 'checkbox' || type === 'radio') return el.checked ? '[x] ' : '[ ] ';
    if (t.secret(el)) return '[password field' + quote(name) + ' (' + (el.value ? 'filled' : 'empty') + ')]';
    if (tag === 'select') {
      const picked = Array.prototype.map.call(el.selectedOptions, (option) => t.clean(option.label || option.text, 60));
      return '[select' + quote(name) + ': ' + picked.join(', ') + ']';
    }
    if (type === 'file') return '[file field' + quote(name) + ']';
    return '[' + (tag === 'textarea' ? 'text area' : 'input') + quote(name) + ': ' + t.clean(el.value, 200) + ']';
  }
  function cell(el, ctx) {
    return t.clean(inner(el, ctx)).replace(/\|/g, '\\|');
  }
  function table(el, ctx) {
    const rows = [];
    let header = false;
    const list = el.rows || [];
    for (let i = 0; i < list.length; i++) {
      const row = list[i];
      if (!t.shown(row)) continue;
      const cells = Array.prototype.map.call(row.cells, (item) => cell(item, ctx));
      if (!cells.some(Boolean)) continue;
      if (!rows.length)
        header =
          (row.parentElement && row.parentElement.localName === 'thead') ||
          Array.prototype.every.call(row.cells, (item) => item.localName === 'th');
      rows.push(cells);
    }
    if (!rows.length) return '';
    const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
    if (width < 2 || t.attr(el, 'role') === 'presentation' || t.attr(el, 'role') === 'none')
      return '\n\n' + rows.map((row) => row.filter(Boolean).join(' ')).join('\n\n') + '\n\n';
    const line = (row) => {
      const padded = row.slice();
      while (padded.length < width) padded.push('');
      return '| ' + padded.join(' | ') + ' |';
    };
    const out = [];
    if (el.caption) {
      const caption = t.clean(inner(el.caption, ctx));
      if (caption) out.push('**' + caption + '**', '');
    }
    out.push(line(header ? rows[0] : new Array(width).fill('')));
    out.push('|' + new Array(width).fill(' --- ').join('|') + '|');
    rows.slice(header ? 1 : 0).forEach((row) => out.push(line(row)));
    return '\n\n' + out.join('\n') + '\n\n';
  }
  function list(el, ctx) {
    const ordered = el.localName === 'ol';
    let number = el.start || 1;
    const out = [];
    const items = nodes(el);
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.nodeType !== 1) continue;
      const body = md(item, ctx).trim().replace(/\n{2,}/g, '\n');
      if (!body) continue;
      if (item.localName !== 'li') out.push(body);
      else out.push((ordered ? number++ + '. ' : '- ') + body.replace(/\n/g, '\n  '));
    }
    return out.length ? '\n\n' + out.join('\n') + '\n\n' : '';
  }
  function md(node, ctx) {
    if (node.nodeType === 3) return node.nodeValue.replace(/\s+/g, ' ');
    if (node.nodeType !== 1) return '';
    const el = node;
    const tag = el.localName;
    if (DROP[tag] || t.attr(el, 'aria-hidden') === 'true') return '';
    if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true })) return '';
    switch (tag) {
      case 'br':
        return '\n';
      case 'hr':
        return '\n\n---\n\n';
      case 'img': {
        const alt = t.clean(t.attr(el, 'alt'), 120);
        return alt ? '[image: ' + alt + ']' : '';
      }
      case 'svg': {
        const label = t.clean(t.attr(el, 'aria-label'), 80);
        return label ? '[image: ' + label + ']' : '';
      }
      case 'input':
      case 'textarea':
      case 'select':
      case 'button':
        return control(el);
      case 'iframe':
      case 'frame':
        return '\n\n[frame' + quote(t.clean(t.attr(el, 'title') || t.attr(el, 'name'), 60)) + ']\n\n';
      case 'table':
        return table(el, ctx);
      case 'ul':
      case 'ol':
        return list(el, ctx);
      case 'pre':
        return '\n\n' + TICK + TICK + TICK + '\n' + String(el.innerText).replace(/\n+$/, '') + '\n' + TICK + TICK + TICK + '\n\n';
    }
    const body = inner(el, ctx);
    const flat = body.trim();
    if (/^h[1-6]$/.test(tag)) return flat ? '\n\n' + '#'.repeat(Number(tag.charAt(1))) + ' ' + t.clean(flat) + '\n\n' : '';
    switch (tag) {
      case 'a': {
        const href = el.href || '';
        if (!flat) return '';
        if (!ctx.links || !/^https?:/i.test(href) || href.split('#')[0] === location.href.split('#')[0]) return body;
        return flat.indexOf('\n') < 0 ? '[' + flat + '](' + href + ')' : body + ' ([link](' + href + '))';
      }
      case 'strong':
      case 'b':
        return flat && flat.indexOf('\n') < 0 ? '**' + flat + '**' : body;
      case 'em':
      case 'i':
        return flat && flat.indexOf('\n') < 0 ? '*' + flat + '*' : body;
      case 'code':
      case 'kbd':
        return flat && flat.indexOf('\n') < 0 ? TICK + flat + TICK : body;
      case 'blockquote':
        return flat ? '\n\n> ' + flat.replace(/\n/g, '\n> ') + '\n\n' : '';
      case 'dt':
        return flat ? '\n\n**' + t.clean(flat) + '**\n' : '';
      case 'p':
        return '\n\n' + flat + '\n\n';
    }
    if (BLOCK.test(tag)) return '\n\n' + body + '\n\n';
    if (tag.indexOf('-') > 0 && getComputedStyle(el).display.indexOf('inline') !== 0) return '\n\n' + body + '\n\n';
    return body;
  }
  function tidy(text) {
    return text
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+(?![-\d>|])/g, '\n')
      .replace(/([^\n ])[ \t]{2,}/g, '$1 ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  function textLength(el) {
    return (el.innerText || '').length;
  }

  api.read = (o) => {
    o = o || {};
    let root = document.body || document.documentElement;
    let mainOnly = false;
    const scoped = !!(o.ref || o.selector);
    if (scoped) {
      const scope = t.scopeOf(o);
      if (!scope.root) return scope;
      root = scope.root;
    } else if (!o.full && document.body) {
      const total = textLength(document.body);
      let best = null;
      let bestLength = 0;
      t.queryAll('main, [role=main], article').forEach((el) => {
        const length = t.visible(el) ? textLength(el) : 0;
        if (length > bestLength) {
          best = el;
          bestLength = length;
        }
      });
      if (best && bestLength > 200 && bestLength >= total * 0.4 && bestLength < total * 0.98) {
        root = best;
        mainOnly = true;
      }
    }
    const res = {
      url: location.href,
      title: document.title,
      markdown: tidy(md(root, { links: o.links !== false })),
      mainOnly: mainOnly,
    };
    if (!scoped) {
      const meta = document.querySelector('meta[name="description"], meta[property="og:description"]');
      if (meta) res.description = t.clean(t.attr(meta, 'content'), 400);
      res.jsonLd = Array.prototype.map
        .call(document.querySelectorAll('script[type="application/ld+json"]'), (script) =>
          String(script.textContent || '').trim().slice(0, 6000)
        )
        .filter(Boolean)
        .slice(0, 8);
    }
    return res;
  };

  /** Visible text, one entry per line, without repeats: the raw material of "what changed". */
  api.lines = (max) => {
    max = max || 3000;
    const seen = new Set();
    const out = [];
    const add = (text) => {
      String(text || '')
        .split('\n')
        .forEach((line) => {
          line = t.clean(line, 300);
          if (line && !seen.has(line)) {
            seen.add(line);
            if (out.length < max) out.push(line);
          }
        });
    };
    if (document.body) add(document.body.innerText);
    let hosts = 0;
    t.each(document.documentElement, (el) => {
      if (el.shadowRoot && hosts++ < 300) {
        const children = el.shadowRoot.children;
        for (let i = 0; i < children.length; i++) if (children[i].innerText) add(children[i].innerText);
      }
      return el.localName !== 'svg';
    });
    return out;
  };
  /** Everything the change report needs, in one round trip. */
  api.digest = () => {
    const res = api.state();
    if (!res.shown) return res;
    const snap = api.snapshot({ limit: 400 });
    res.items = snap.items;
    res.lines = api.lines(3000);
    return res;
  };
  api.hasText = (text) => {
    const needle = t.clean(text).toLowerCase();
    if (!needle) return true;
    if (document.body && t.clean(document.body.innerText).toLowerCase().indexOf(needle) >= 0) return true;
    return api.lines(5000).some((line) => line.toLowerCase().indexOf(needle) >= 0);
  };
`;
