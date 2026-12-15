/**
 * Turns an email's HTML (untrusted) into a self-contained document for a sandboxed frame: the formatting stays, while
 * everything that could run code, submit data or load content from the network is removed. Remote images and CSS
 * backgrounds are blocked unless the user allows them (they can tell the sender the message was opened).
 */

/** Elements dropped with their content. */
const DROP = [
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'link',
  'meta',
  'base',
  'audio',
  'video',
  'source',
  'track',
  'portal',
  'template',
];
const URL_ATTRIBUTES = new Set([
  'href',
  'src',
  'background',
  'poster',
  'action',
  'formaction',
  'xlink:href',
  'cite',
  'longdesc',
]);
// `workbarn-whatsapp-file:` is Workbarn's own link to a file in a WhatsApp chat (it only works for a WhatsApp chat).
const SAFE_LINK = /^(https?:|mailto:|tel:|#|workbarn-whatsapp-file:)/i;
const REMOTE = /^\s*(https?:)?\/\//i;
const REMOTE_CSS_URL = /url\(\s*(['"]?)\s*(https?:)?\/\/[^)]*\)/gi;

export type PreparedMail = { document: string; blockedImages: number };

/** Removes `@import` and, when remote content is blocked, remote `url(...)` from CSS. Counts what was blocked. */
function cleanCss(css: string, allowRemote: boolean, blocked: { count: number }): string {
  let result = css
    .replace(/@import[^;]*;?/gi, '')
    .replace(/expression\s*\(/gi, '(')
    .replace(/behavior\s*:/gi, 'x:');
  if (!allowRemote)
    result = result.replace(REMOTE_CSS_URL, () => {
      blocked.count += 1;
      return 'none';
    });
  return result;
}

export function prepareMailHtml(html: string, allowRemote: boolean): PreparedMail {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const blocked = { count: 0 };
  for (const element of Array.from(parsed.querySelectorAll(DROP.join(',')))) element.remove();
  // Comments may hold conditional markup for old Outlook; they are not shown anyway.
  const walker = parsed.createTreeWalker(parsed, NodeFilter.SHOW_COMMENT);
  const comments: Node[] = [];
  while (walker.nextNode()) comments.push(walker.currentNode);
  for (const comment of comments) comment.parentNode?.removeChild(comment);

  for (const element of Array.from(parsed.querySelectorAll('*'))) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value.trim();
      if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction' || name === 'ping') {
        element.removeAttribute(attribute.name);
        continue;
      }
      if (name === 'style') {
        element.setAttribute('style', cleanCss(attribute.value, allowRemote, blocked));
        continue;
      }
      if (name === 'srcset') {
        if (!allowRemote || /javascript:/i.test(value)) element.removeAttribute(attribute.name);
        continue;
      }
      if (!URL_ATTRIBUTES.has(name)) continue;
      if (/^\s*(javascript|vbscript|data:text)/i.test(value)) {
        element.removeAttribute(attribute.name);
        continue;
      }
      if (name === 'href') {
        if (!SAFE_LINK.test(value)) element.removeAttribute(attribute.name);
        continue;
      }
      if (REMOTE.test(value) && !allowRemote) {
        blocked.count += 1;
        element.removeAttribute(attribute.name);
        if (element.tagName === 'IMG') element.setAttribute('data-blocked', '');
      }
    }
  }

  const styles = Array.from(parsed.querySelectorAll('style')).map((style) => {
    const css = cleanCss(style.textContent ?? '', allowRemote, blocked);
    style.remove();
    return css;
  });
  const policy = [
    "default-src 'none'",
    `img-src data:${allowRemote ? ' https: http:' : ''}`,
    "style-src 'unsafe-inline'",
    `font-src data:${allowRemote ? ' https:' : ''}`,
  ].join('; ');
  const document = [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${policy}">`,
    '<style>',
    // Mail is designed for a white page; the frame is sized to the body, so only wide layouts scroll (sideways).
    'html,body{margin:0;background:#fff;color:#1f2329;}',
    'html{overflow-y:hidden;overflow-x:auto;}',
    'body{padding:16px 20px;font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",Arial,sans-serif;overflow-wrap:anywhere;}',
    'img{max-width:100%;height:auto;}',
    'img[data-blocked]{display:inline-block;min-width:16px;min-height:16px;background:#f2f3f5;}',
    'a{color:#1664ff;cursor:pointer;}',
    'pre{white-space:pre-wrap;}',
    'blockquote{margin:8px 0;padding-left:12px;border-left:3px solid #e5e6eb;color:#4e5969;}',
    '</style>',
    ...styles.map((css) => `<style>${css}</style>`),
    '</head><body>',
    parsed.body?.innerHTML ?? '',
    '</body></html>',
  ].join('');
  return { document, blockedImages: blocked.count };
}

/** A link inside the message that may be opened in the browser. */
export const openableLink = (href: string | null): string | null =>
  href && /^(https?:|mailto:)/i.test(href.trim()) ? href.trim() : null;

/** The message id of a WhatsApp file link in a chat (`workbarn-whatsapp-file:<id>`), or null for any other link. */
export const whatsappFileOf = (href: string | null): string | null => {
  const match = /^workbarn-whatsapp-file:(.+)$/.exec(href?.trim() ?? '');
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]) || null;
  } catch {
    return null;
  }
};
