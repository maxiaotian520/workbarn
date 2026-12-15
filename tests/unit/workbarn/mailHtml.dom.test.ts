import { describe, expect, it } from 'vitest';
import { openableLink, prepareMailHtml, whatsappFileOf } from '@renderer/pages/inbox/mailHtml';

const body = (document: string): Document => new DOMParser().parseFromString(document, 'text/html');

const EMAIL = `
<html><head>
  <style>@import url(https://evil.example/x.css); .hero { background: url("https://track.example/bg.png"); color: #c00; }</style>
  <meta http-equiv="refresh" content="0;url=https://evil.example">
  <script>alert(1)</script>
</head><body>
  <!--[if mso]><table><tr><td><![endif]-->
  <table class="hero" style="width:600px;background-image:url(https://track.example/a.png)"><tr><td>
    <h1 style="color:#123456">Aidite -10.57%</h1>
    <img src="https://track.example/pixel.gif" width="1" height="1">
    <img src="data:image/png;base64,iVBORw0KGgo=" alt="logo">
    <a href="https://example.com/report" onclick="steal()">Report</a>
    <a href="javascript:alert(1)">Bad</a>
    <form action="https://evil.example"><input name="password"></form>
    <iframe src="https://evil.example"></iframe>
  </td></tr></table>
</body></html>`;

describe('preparing email HTML', () => {
  it('keeps the formatting but removes code, forms, frames and remote loads', () => {
    const { document, blockedImages } = prepareMailHtml(EMAIL, false);
    const page = body(document);
    expect(page.querySelector('h1')?.getAttribute('style')).toBe('color:#123456');
    expect(page.querySelector('table')?.getAttribute('style')).toContain('width:600px');
    expect(document).not.toMatch(/<script|<iframe|<form|<input|http-equiv="refresh"|onclick|javascript:|@import/i);
    expect(document).not.toContain('track.example');
    expect(document).toContain('color: #c00');
    // The tracking pixel, the CSS background and the inline background are blocked; the data: logo stays.
    expect(blockedImages).toBe(3);
    expect(page.querySelector('img[alt="logo"]')?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(page.querySelector('img[data-blocked]')).toBeTruthy();
    expect(page.querySelector('a')?.getAttribute('href')).toBe('https://example.com/report');
    expect(page.querySelectorAll('a')[1]?.hasAttribute('href')).toBe(false);
    // The frame's own policy allows only inline styles and embedded images.
    expect(page.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')).toBe(
      "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:"
    );
  });

  it('loads remote images once allowed, still without code', () => {
    const { document, blockedImages } = prepareMailHtml(EMAIL, true);
    expect(blockedImages).toBe(0);
    expect(document).toContain('https://track.example/pixel.gif');
    expect(document).not.toMatch(/<script|onclick|@import/i);
    expect(
      body(document).querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')
    ).toContain('img-src data: https: http:');
  });

  it('opens only web and mail links', () => {
    expect(openableLink(' https://a.example ')).toBe('https://a.example');
    expect(openableLink('mailto:a@x.com')).toBe('mailto:a@x.com');
    expect(openableLink('javascript:alert(1)')).toBeNull();
    expect(openableLink('file:///C:/x')).toBeNull();
    expect(openableLink(null)).toBeNull();
  });
  it('keeps WhatsApp file links and reads their message id', () => {
    const { document } = prepareMailHtml(
      '<p><a class="file" href="workbarn-whatsapp-file:ABC%2F1">doc.pdf</a></p>',
      false
    );
    expect(body(document).querySelector('a.file')?.getAttribute('href')).toBe('workbarn-whatsapp-file:ABC%2F1');
    expect(whatsappFileOf('workbarn-whatsapp-file:ABC%2F1')).toBe('ABC/1');
    expect(whatsappFileOf('workbarn-whatsapp-file:%E0%A4%A')).toBeNull();
    expect(whatsappFileOf('https://a.example')).toBeNull();
    expect(whatsappFileOf(null)).toBeNull();
    expect(openableLink('workbarn-whatsapp-file:ABC')).toBeNull();
  });
});
