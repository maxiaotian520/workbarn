/**
 * Integration check of Workbarn's own browser in a real Electron: the real core, page engine and agent tools drive
 * local test pages and must complete every acceptance task — without taking a single picture.
 *
 *   node packages/desktop/scripts/validate-browser.mjs
 *
 * Run by node, this file bundles the browser module (esbuild) into
 * `<platform root>/data/artifacts/platform/browser-it/run-<time>/`, starts Electron on a tiny main program that calls
 * `harness()` below, prints the result of each task and removes the folder again. Electron uses its own userData
 * folder inside it; no window is ever shown on screen. Exit code 0 only when every task passed.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const self = fileURLToPath(import.meta.url);
const source = path.resolve(path.dirname(self), '../../..');
const browser = path.join(source, 'packages/desktop/src/process/services/workbarn/workspace/browser');
const PASSWORD = 'S3cret!Pass-9731';
const MARKER = 'json-marker-58213';
const FILE_BODY = 'Workbarn download check\nline two\n';

if (!process.versions.electron) await orchestrate();

// ── run by node: build, launch Electron, report ─────────────────────────────────────────────────────────────────

async function orchestrate() {
  const require = createRequire(path.join(source, 'package.json'));
  const esbuild = require('esbuild');
  const platformRoot = process.env.WORKBARN_PROJECT_ROOT || path.resolve(source, '../../..');
  const base = path.join(platformRoot, 'data', 'artifacts', 'platform', 'browser-it');
  const dir = path.join(base, `run-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  let code = 1;
  try {
    const forward = (file) => file.replaceAll('\\', '/');
    fs.writeFileSync(
      path.join(dir, 'lib.ts'),
      [
        `export { createBrowserCore } from '${forward(path.join(browser, 'core/BrowserCore'))}';`,
        `export { createParking } from '${forward(path.join(browser, 'host/parking'))}';`,
        `export { PageEngine } from '${forward(path.join(browser, 'engine/PageEngine'))}';`,
        `export { coreTools } from '${forward(path.join(browser, 'tools/registry'))}';`,
        `export { startBrowserMcpServer } from '${forward(path.join(browser, 'tools/server'))}';`,
        `export { Client } from '@modelcontextprotocol/sdk/client/index.js';`,
        `export { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';`,
      ].join('\n')
    );
    const shared = {
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
      tsconfig: path.join(source, 'tsconfig.json'),
      absWorkingDir: source,
      nodePaths: [path.join(source, 'node_modules')],
      logLevel: 'warning',
    };
    await esbuild.build({ ...shared, entryPoints: [path.join(dir, 'lib.ts')], outfile: path.join(dir, 'lib.cjs') });
    // The launcher exactly as `scripts/build-mcp-servers.js` builds it for a release.
    await esbuild.build({
      ...shared,
      loader: { '.wasm': 'empty' },
      entryPoints: [path.join(source, 'packages/desktop/src/process/resources/builtinMcp/browserServer.ts')],
      outfile: path.join(dir, 'out', 'main', 'builtin-mcp-browser.js'),
    });
    fs.writeFileSync(
      path.join(dir, 'main.cjs'),
      `require('electron').app.setPath('userData', require('node:path').join(__dirname, 'userData'));\nconst lib = require('./lib.cjs');\nimport(${JSON.stringify(pathToFileURL(self).href)}).then((m) => m.harness(lib, __dirname)).catch((error) => { console.error(error); process.exit(1); });\n`
    );
    const env = { ...process.env, BROWSER_IT_DIR: dir };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.WORKBARN_BROWSER_MCP_URL;
    delete env.WORKBARN_BROWSER_MCP_TOKEN;
    delete env.WORKBARN_CONVERSATION_ID;
    delete env.WORKBARN_CDP_ACTIVE_PORT;
    delete env.WORKBARN_CDP_BRIDGE_TOKEN;
    const electron = path.join(
      source,
      'node_modules',
      'electron',
      'dist',
      process.platform === 'win32' ? 'electron.exe' : 'electron'
    );
    const child = spawn(electron, [path.join(dir, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let report = null;
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        const index = buffer.indexOf('\n');
        if (index < 0) break;
        const line = buffer.slice(0, index).trimEnd();
        buffer = buffer.slice(index + 1);
        if (line.startsWith('##REPORT##')) report = JSON.parse(line.slice(10));
        else if (line.startsWith('##')) console.log(line.slice(2));
        else if (process.env.BROWSER_IT_VERBOSE) console.log(line);
      }
    });
    let errors = '';
    child.stderr.on('data', (chunk) => {
      errors += chunk;
      if (process.env.BROWSER_IT_VERBOSE) process.stderr.write(chunk);
    });
    const timer = setTimeout(() => child.kill(), 5 * 60_000);
    const exit = await new Promise((resolve) => child.on('exit', resolve));
    clearTimeout(timer);
    if (!report) {
      console.error(`Electron ended (code ${exit}) without a report.\n${errors.slice(-4000)}`);
    } else {
      const failed = report.checks.filter((check) => !check.ok);
      console.log('');
      console.log(
        `${report.checks.length - failed.length}/${report.checks.length} tasks passed; pictures taken: ${report.captures}`
      );
      code = failed.length === 0 && report.captures === 0 ? 0 : 1;
    }
  } finally {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    if (fs.existsSync(base) && fs.readdirSync(base).length === 0) fs.rmdirSync(base);
  }
  process.exit(code);
}

// ── run inside Electron: the test pages and the acceptance tasks ────────────────────────────────────────────────

const page = (title, body, script = '') =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}<script>${script}</script></body></html>`;

function pages(state) {
  const rows = Array.from(
    { length: 50 },
    (_, i) => `<tr><td>${i + 1}</td><td>Item ${i + 1}</td><td>${(i + 1) * 1.5}</td></tr>`
  ).join('');
  return {
    '/main': page(
      'Validation Page',
      `<main><h1>Browser Validation</h1>
       <p id="intro">This paragraph is the body text of the validation page.</p>
       <table id="data"><thead><tr><th>No</th><th>Name</th><th>Amount</th></tr></thead><tbody>${rows}</tbody></table>
       <button id="change">Change text</button><p id="status">Status: idle</p>
       <button id="ask">Ask first</button><p id="asked">Asked: nothing</p>
       <form id="form" action="/submit" method="post">
         <label>Full name <input name="fullname"></label>
         <label for="country">Country</label>
         <select id="country" name="country"><option value="">Choose</option><option value="ca">Canada</option><option value="us">United States</option></select>
         <label><input type="checkbox" name="agree" value="yes"> I agree</label>
         <label>Password <input type="password" name="password"></label>
         <button type="submit">Send form</button>
       </form></main>`,
      `let n = 0;
       document.getElementById('change').onclick = () => { document.getElementById('status').textContent = 'Status: changed by click ' + (++n); };
       document.getElementById('ask').onclick = () => { document.getElementById('asked').textContent = 'Asked: ' + confirm('Really continue?'); };`
    ),
    '/boxless': page(
      'Boxless',
      `<x-feed><div style="display:contents"><article><h2>Slotted post title</h2><button>Upvote post</button></article></div></x-feed>
<div style="display:none"><div style="display:contents"><p>secret-none</p></div></div>
<div style="display:contents;visibility:hidden">secret-hidden<p>secret-hidden-child</p></div>
<script>customElements.define('x-feed', class extends HTMLElement {
  connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<div style="display:contents"><slot></slot></div>'; }
});</script>`
    ),
    '/late': page(
      'Late',
      '<h1>Late button</h1><div id="slot"></div><p id="out">nothing yet</p>',
      `setTimeout(() => { const b = document.createElement('button'); b.textContent = 'Late button';
         b.onclick = () => { document.getElementById('out').textContent = 'late clicked'; }; document.getElementById('slot').append(b); }, 1500);`
    ),
    '/overlay': page(
      'Overlay',
      `<h1>Covered</h1><button id="target" style="margin:40px">Covered button</button><p id="out">nothing yet</p>
       <div id="mask" style="position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:10"></div>`,
      `window.maskClicks = 0;
       document.getElementById('mask').addEventListener('click', () => { window.maskClicks++; });
       document.getElementById('target').addEventListener('click', (e) => { document.getElementById('out').textContent = 'target clicked trusted=' + e.isTrusted; });
       setTimeout(() => document.getElementById('mask').remove(), 800);`
    ),
    '/data': page(
      'Data',
      '<h1>Data page</h1><ul id="list"></ul>',
      `document.cookie = 'pref=dark; path=/';
       fetch('/api/items').then((r) => r.json()).then((d) => { for (const item of d.items) { const li = document.createElement('li'); li.textContent = item.name; document.getElementById('list').append(li); } });`
    ),
    '/popup-opener': page(
      'Opener',
      '<h1>Opener</h1><button id="open">Open popup</button>',
      `document.getElementById('open').onclick = () => { window.open('/popup', '_blank'); };`
    ),
    '/popup': page(
      'Popup',
      '<h1>Popup window</h1><button id="close">Close me</button>',
      `document.getElementById('close').onclick = () => { window.close(); };`
    ),
    '/frame-host': page(
      'Frames',
      `<h1>Frame host</h1><p>Outer text</p>
       <iframe id="same" src="/frame-inner?which=same" width="400" height="120"></iframe>
       <iframe id="other" src="http://localhost:${state.port}/frame-inner?which=other" width="400" height="120"></iframe>`
    ),
    '/frame-inner': (url) => {
      const which = url.searchParams.get('which');
      return page(
        `Inner ${which}`,
        `<button id="b">Frame button ${which}</button><p id="out">frame idle</p>`,
        `document.getElementById('b').onclick = (e) => { document.getElementById('out').textContent = 'frame ${which} clicked';
           fetch('/hit?which=${which}&trusted=' + e.isTrusted); };`
      );
    },
    '/console': page(
      'Console',
      '<h1>Console</h1><button id="boom">Break it</button>',
      `console.log('hello from the page', { answer: 42 }); console.warn('careful now');
       document.getElementById('boom').onclick = () => { console.error('button failed'); setTimeout(() => { throw new Error('boom in handler'); }, 0); };`
    ),
    '/upload': page(
      'Upload',
      '<h1>Upload</h1><label>Attachment <input type="file" id="file"></label><p id="got">nothing attached</p>',
      `document.getElementById('file').onchange = async (event) => { const file = event.target.files[0]; document.getElementById('got').textContent = 'attached ' + file.name + ': ' + (await file.text()); };`
    ),
    '/files': page('Files', '<h1>Files</h1><a id="dl" href="/download/report.txt" download>Download report</a>'),
    '/slow': (url) => {
      const id = url.searchParams.get('id');
      return page(
        `Slow ${id}`,
        `<h1>Worker ${id}</h1><button id="work">Work</button><p id="out">waiting ${id}</p>
         <button id="a">Append A</button><button id="b">Append B</button><p id="log">log:</p>`,
        `document.getElementById('work').onclick = () => { setTimeout(() => { document.getElementById('out').textContent = 'done ${id}'; }, 400); };
         for (const k of ['a', 'b']) document.getElementById(k).onclick = () => { document.getElementById('log').textContent += k.toUpperCase(); };`
      );
    },
    '/dynamic': page(
      'Dynamic',
      `<h1>Dynamic</h1><button id="stable">Stable button</button><p id="count">stable clicks: 0</p>
       <div id="zone"><p>zone v1</p></div><button id="update">Update zone</button>
       <button id="victim">Victim button</button><button id="remove">Remove victim</button>`,
      `let c = 0, v = 1;
       document.getElementById('stable').onclick = () => { document.getElementById('count').textContent = 'stable clicks: ' + (++c); };
       document.getElementById('update').onclick = () => { document.getElementById('zone').innerHTML = '<p>zone v' + (++v) + '</p><button>Zone button ' + v + '</button>'; };
       document.getElementById('remove').onclick = () => { document.getElementById('victim').remove(); };`
    ),
  };
}

function startSite(state) {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, `http://${request.headers.host}`);
    const send = (status, type, body, headers = {}) => {
      response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
      response.end(body);
    };
    if (url.pathname === '/api/items')
      return send(
        200,
        'application/json',
        JSON.stringify({ marker: MARKER, items: [{ name: 'alpha' }, { name: 'beta' }] }),
        {
          'set-cookie': 'sid=abc123; Path=/',
        }
      );
    if (url.pathname === '/api/whoami')
      return send(200, 'application/json', JSON.stringify({ cookie: request.headers.cookie ?? '' }));
    if (url.pathname === '/hit') {
      state.hits.push(`${url.searchParams.get('which')}:${url.searchParams.get('trusted')}`);
      return send(200, 'text/plain', 'ok', { 'access-control-allow-origin': '*' });
    }
    if (url.pathname === '/download/report.txt')
      return send(200, 'text/plain', FILE_BODY, { 'content-disposition': 'attachment; filename="report.txt"' });
    if (url.pathname === '/submit') {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        state.submitted.push(Object.fromEntries(new URLSearchParams(body)));
        send(200, 'text/html', page('Thanks', '<h1>Thank you</h1><p>Form received.</p>'));
      });
      return undefined;
    }
    const entry = pages(state)[url.pathname];
    if (!entry) return send(404, 'text/plain', 'not found');
    return send(200, 'text/html', typeof entry === 'function' ? entry(url) : entry);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await test();
    if (value || Date.now() > end) return value;
    await sleep(50);
  }
}

export async function harness(lib, dir) {
  const { app, BaseWindow } = await import('electron');
  app.on('window-all-closed', () => undefined);
  await app.whenReady();

  const state = { port: 0, hits: [], submitted: [] };
  const site = await startSite(state);
  state.port = site.address().port;
  const origin = `http://127.0.0.1:${state.port}`;

  let captures = 0;
  const capture = lib.PageEngine.prototype.capture;
  lib.PageEngine.prototype.capture = function (...args) {
    captures += 1;
    return capture.apply(this, args);
  };

  // Parked pages live where the real host keeps them: each in an off-screen window of its own (`host/parking.ts`).
  const parking = lib.createParking({ mayCreate: () => true });
  const park = (core, skipGroup) => {
    const mounted = new Map();
    return (event) => {
      if (event.type !== 'tabs' || event.groupId === skipGroup) return;
      for (const tab of event.tabs) {
        const view = tab.asleep ? undefined : core.view(tab.id);
        if (!view || mounted.get(tab.id) === view) continue;
        parking.add(view);
        mounted.set(tab.id, view);
      }
      // Pages of tabs that were closed or went to sleep leave their window before they are destroyed.
      for (const [id, view] of mounted) {
        const tab = core.tab(id);
        if (tab && !tab.asleep && core.view(id) === view) continue;
        parking.remove(view);
        mounted.delete(id);
      }
    };
  };

  const dataDir = path.join(dir, 'data');
  const core = lib.createBrowserCore({ dataDir });
  core.on(park(core, 'detached'));
  const tools = new Map(lib.coreTools({ core, dataDir }).map((tool) => [tool.name, tool]));
  const outputs = [];
  const call = async (name, args = {}, groupId = 'conv-a') => {
    const result = await tools.get(name).handler(args, { groupId });
    outputs.push(result.text);
    return result;
  };
  const go = (url, groupId = 'conv-a', tab) =>
    call('browser_navigate', { url: origin + url, ...(tab ? { tab } : {}) }, groupId);

  const checks = [];
  // BROWSER_IT_ONLY="03,12" runs only those checks (for debugging one of them).
  const only = (process.env.BROWSER_IT_ONLY ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const check = async (name, run) => {
    if (only.length && !only.includes(name.slice(0, 2))) return;
    const started = Date.now();
    try {
      const detail = await run();
      checks.push({ name, ok: true, detail: detail ?? '' });
      console.log(`##PASS  ${name}${detail ? ` — ${detail}` : ''} (${Date.now() - started} ms)`);
    } catch (error) {
      checks.push({ name, ok: false, detail: String(error?.message ?? error) });
      console.log(
        `##FAIL  ${name} — ${String(error?.message ?? error)
          .slice(0, 3000)
          .split(/[\r\n]+/)
          .join(' ⏎ ')}`
      );
    }
  };
  const expect = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const methods = [];
  const acted = (result) => {
    methods.push(result.text.includes('script-level') ? 'js' : 'input');
    return result;
  };
  const refOf = (text, label) => {
    const line = text.split('\n').find((item) => item.includes(label));
    const ref = line && /\[((?:f\d+)?e\d+)\]/.exec(line)?.[1];
    expect(ref, `no ref for ${label} in:\n${text}`);
    return ref;
  };

  await check('01 open a page and read title and text', async () => {
    const opened = await go('/main');
    expect(
      !opened.isError && opened.text.includes('Validation Page') && opened.text.includes('HTTP status: 200'),
      opened.text
    );
    const read = await call('browser_read');
    expect(read.text.includes('# Validation Page'), 'title missing');
    expect(
      read.text.includes('# Browser Validation') &&
        read.text.includes('This paragraph is the body text of the validation page.'),
      read.text.slice(0, 400)
    );
  });

  await check('02 read a 50-row table', async () => {
    const read = await call('browser_read', { selector: '#data' });
    const rows = read.text.split('\n').filter((line) => /^\| \d+ \| Item \d+ \| [\d.]+ \|$/.test(line));
    expect(rows.length === 50, `rows: ${rows.length}\n${read.text.slice(0, 600)}`);
    expect(rows[0] === '| 1 | Item 1 | 1.5 |' && rows[49] === '| 50 | Item 50 | 75 |', `${rows[0]} … ${rows[49]}`);
    expect(read.text.includes('| No | Name | Amount |'), 'header missing');
    return '50 rows';
  });

  await check('03 find + act: click changes text, the answer reports it', async () => {
    const found = await call('browser_find', { text: 'Change text', role: 'button' });
    const ref = refOf(found.text, 'Change text');
    const result = acted(await call('browser_act', { steps: [{ action: 'click', ref }] }));
    expect(!result.isError && result.text.includes('Status: changed by click 1'), result.text);
    return methods.at(-1);
  });

  await check('04 fill_form (text, select, check box, password) and submit; no password in any output', async () => {
    const fields = [
      { name: 'Full name', value: 'Ada Lovelace' },
      { name: 'Country', value: 'Canada' },
      { name: 'I agree', value: true },
      { name: 'Password', value: PASSWORD },
    ];
    const filled = await call('browser_fill_form', { fields });
    expect(!filled.isError, filled.text);
    const snapshot = await call('browser_snapshot', { full: true });
    expect(/password field "Password" \(filled[,)]/.test(snapshot.text), snapshot.text);
    expect(
      snapshot.text.includes('"Ada Lovelace"') &&
        snapshot.text.includes('= "Canada"') &&
        /checkbox "I agree" \(checked/.test(snapshot.text),
      snapshot.text
    );
    const read = await call('browser_read', { full: true });
    expect(read.text.includes('[password field "Password" (filled)]'), 'read does not mark the password field');
    const sent = await call('browser_fill_form', { fields, submit: true });
    expect(!sent.isError && sent.text.includes('Thank you'), sent.text);
    const got = state.submitted.at(-1);
    expect(
      got &&
        got.fullname === 'Ada Lovelace' &&
        got.country === 'ca' &&
        got.agree === 'yes' &&
        got.password === PASSWORD,
      JSON.stringify(got)
    );
    const leaked =
      outputs.some((text) => text.includes(PASSWORD)) ||
      JSON.stringify(core.activity(undefined, 500)).includes(PASSWORD);
    expect(!leaked, 'the password appears in a tool answer or in the activity log');
    return `server got ${JSON.stringify({ ...got, password: '(correct)' })}`;
  });

  await check('05 a button that appears after 1.5 s: act waits and clicks', async () => {
    await go('/late');
    const result = acted(
      await call('browser_act', { steps: [{ action: 'click', role: 'button', text: 'Late button' }] })
    );
    expect(!result.isError && result.text.includes('late clicked'), result.text);
    return methods.at(-1);
  });

  await check('06 a button under an overlay that leaves after 0.8 s: the click hits the button', async () => {
    await go('/overlay');
    const result = acted(await call('browser_act', { steps: [{ action: 'click', text: 'Covered button' }] }));
    expect(!result.isError && result.text.includes('target clicked'), result.text);
    const mask = await call('browser_eval', { code: 'window.maskClicks' });
    expect(mask.text.trim() === '0', `overlay clicks: ${mask.text}`);
    return `${methods.at(-1)}, ${/target clicked trusted=\w+/.exec(result.text)?.[0]}`;
  });

  await check('07 browser_network lists a fetch and returns its JSON', async () => {
    await go('/data');
    await call('browser_act', { steps: [{ action: 'wait', text: 'beta' }] });
    const list = await call('browser_network', { url: '/api/items' });
    const id = /^(n\d+) GET 200 fetch/m.exec(list.text)?.[1];
    expect(id, list.text);
    const body = await call('browser_network', { id });
    expect(body.text.includes(MARKER) && body.text.includes('"alpha"'), body.text);
    JSON.parse(body.text.slice(body.text.indexOf('{')));
    return id;
  });

  await check('08 browser_request carries the browser cookies', async () => {
    const answer = await call('browser_request', { url: `${origin}/api/whoami` });
    expect(!answer.isError && answer.text.includes('sid=abc123') && answer.text.includes('pref=dark'), answer.text);
  });

  await check('09 a popup becomes a child tab of the group and hands back when it closes', async () => {
    const opener = await go('/popup-opener');
    const openerId = /Tab (t\d+)/.exec(opener.text)?.[1];
    const clicked = acted(await call('browser_act', { steps: [{ action: 'click', text: 'Open popup' }] }));
    expect(clicked.text.includes('A new tab opened'), clicked.text);
    const popup = await until(() =>
      core.tabs('conv-a').find((tab) => tab.openerId === openerId && tab.url.endsWith('/popup'))
    );
    expect(popup, `no popup tab: ${JSON.stringify(core.tabs('conv-a'))}`);
    const list = await call('browser_tabs', { action: 'list' });
    expect(list.text.includes(`opened by ${openerId}`) && core.activeTab('conv-a')?.id === popup.id, list.text);
    const read = await call('browser_read');
    expect(read.text.includes('Popup window'), read.text);
    await call('browser_act', { steps: [{ action: 'click', text: 'Close me' }] });
    const closed = await until(() => !core.tab(popup.id));
    expect(closed, 'the popup tab is still there');
    expect(core.activeTab('conv-a')?.id === openerId, `current tab is ${core.activeTab('conv-a')?.id}`);
    return `${openerId} → ${popup.id} → ${openerId}`;
  });

  await check('10 buttons inside iframes (same site and other site): listed and clicked', async () => {
    await go('/frame-host');
    await call('browser_act', { steps: [{ action: 'wait', text: 'Frame button other' }] });
    const snapshot = await call('browser_snapshot', { full: true });
    const same = refOf(snapshot.text, 'Frame button same');
    const other = refOf(snapshot.text, 'Frame button other');
    expect(same.startsWith('f') && other.startsWith('f'), `${same} ${other}`);
    state.hits.length = 0;
    const first = acted(await call('browser_act', { steps: [{ action: 'click', ref: same }] }));
    const how = [methods.at(-1)];
    const second = acted(await call('browser_act', { steps: [{ action: 'click', ref: other }] }));
    how.push(methods.at(-1));
    expect(
      first.text.includes('frame same clicked') && second.text.includes('frame other clicked'),
      `${first.text}\n${second.text}`
    );
    await until(() => state.hits.length >= 2);
    expect(
      state.hits.some((hit) => hit.startsWith('same')) && state.hits.some((hit) => hit.startsWith('other')),
      state.hits.join(',')
    );
    return `same: ${how[0]}, other site: ${how[1]}; hits ${state.hits.join(',')}`;
  });

  await check('11 download a file to a folder (by address and by clicking a link)', async () => {
    const target = path.join(dir, 'downloads-check');
    const byUrl = await call('browser_download', { url: `${origin}/download/report.txt`, dir: target });
    const first = /Downloaded to: (.+)/.exec(byUrl.text)?.[1]?.trim();
    expect(first && fs.readFileSync(first, 'utf8') === FILE_BODY, byUrl.text);
    await go('/files');
    const byClick = await call('browser_download', { text: 'Download report', dir: target });
    const second = /Downloaded to: (.+)/.exec(byClick.text)?.[1]?.trim();
    expect(second && second !== first && fs.readFileSync(second, 'utf8') === FILE_BODY, byClick.text);
    return `${path.basename(first)}, ${path.basename(second)}`;
  });

  await check(
    '12 two groups with two tabs each act at the same time; one tab runs its operations in order',
    async () => {
      const plan = [];
      for (const groupId of ['par-1', 'par-2'])
        for (const n of [1, 2]) {
          const id = `${groupId}-${n}`;
          const opened = await call('browser_tabs', { action: 'open', url: `${origin}/slow?id=${id}` }, groupId);
          plan.push({ groupId, id, tab: /Opened (t\d+)/.exec(opened.text)?.[1] });
        }
      expect(plan.every((item) => item.tab) && new Set(plan.map((item) => item.tab)).size === 4, JSON.stringify(plan));
      const one = async (item) => {
        const started = Date.now();
        const result = await call(
          'browser_act',
          {
            tab: item.tab,
            steps: [
              { action: 'click', text: 'Work' },
              { action: 'wait', text: `done ${item.id}` },
            ],
          },
          item.groupId
        );
        return { item, result, started, ended: Date.now() };
      };
      const started = Date.now();
      const runs = await Promise.all(plan.map(one));
      const total = Date.now() - started;
      for (const run of runs) {
        expect(
          !run.result.isError && run.result.text.includes(`done ${run.item.id}`),
          `${run.item.id} on ${run.item.tab}: ${run.result.text} ⏎ tabs: ${JSON.stringify(plan.map((item) => [item.id, item.tab, core.tab(item.tab)?.url]))}`
        );
        for (const other of plan)
          if (other !== run.item)
            expect(!run.result.text.includes(`done ${other.id}`), `tab ${run.item.id} saw ${other.id}`);
      }
      const overlap = runs.every((run) => runs.every((other) => run.started < other.ended));
      expect(overlap, 'the four runs did not overlap in time');
      expect(core.tabs('par-1').length === 2 && core.tabs('par-2').length === 2, 'tabs ended up in the wrong group');
      const foreign = await call('browser_read', { tab: plan[2].tab }, 'par-1');
      expect(foreign.isError, 'a group could use a tab of another group');

      const tab = plan[0].tab;
      const first = call(
        'browser_act',
        {
          tab,
          steps: [
            { action: 'click', text: 'Append A' },
            { action: 'wait', ms: 400 },
          ],
        },
        'par-1'
      );
      const second = call('browser_act', { tab, steps: [{ action: 'click', text: 'Append B' }] }, 'par-1');
      const [a, b] = await Promise.all([first, second]);
      expect(!a.isError && !b.isError && b.text.includes('log:AB'), `${a.text}\n${b.text}`);
      const entries = core
        .activity('par-1', 50)
        .filter((entry) => entry.tabId === tab && entry.tool === 'browser_act')
        .slice(-2);
      expect(entries.length === 2 && entries[0].at + entries[0].ms <= entries[1].at, JSON.stringify(entries));
      await core.closeGroup('par-1');
      await core.closeGroup('par-2');
      return `4 parallel runs in ${total} ms; same-tab order A then B`;
    }
  );

  await check('13 parked pages take real input; a page on no window at all still works', async () => {
    const real = methods.filter((method) => method === 'input').length;
    expect(real >= 4, `only ${real} of ${methods.length} clicks used real input events in the parking window`);
    await go('/main', 'detached');
    const read = await call('browser_read', { selector: '#intro' }, 'detached');
    expect(read.text.includes('body text of the validation page'), read.text);
    const clicked = await call('browser_act', { steps: [{ action: 'click', text: 'Change text' }] }, 'detached');
    expect(!clicked.isError && clicked.text.includes('Status: changed by click 1'), clicked.text);
    const level = clicked.text.includes('script-level') ? 'script-level' : 'real input';
    const filled = await call(
      'browser_fill_form',
      {
        fields: [
          { name: 'Full name', value: 'Grace Hopper' },
          { name: 'Country', value: 'United States' },
        ],
      },
      'detached'
    );
    const value = await call(
      'browser_eval',
      { code: '[document.querySelector("[name=fullname]").value, document.querySelector("#country").value]' },
      'detached'
    );
    expect(
      !filled.isError && value.text.includes('Grace Hopper') && value.text.includes('us'),
      `${filled.text}\n${value.text}`
    );
    await core.closeGroup('detached');
    return `${real}/${methods.length} parked clicks by real input; detached page: ${level}`;
  });

  await check('14 a sleeping tab wakes up for the next operation', async () => {
    const napping = lib.createBrowserCore({ dataDir, sleepAfterMs: 700, sweepEveryMs: 150 });
    napping.on(park(napping));
    const napTools = new Map(lib.coreTools({ core: napping, dataDir }).map((tool) => [tool.name, tool]));
    try {
      const tab = await napping.openTab('nap', { url: `${origin}/main`, actor: 'agent' });
      const asleep = await until(() => napping.tab(tab.id)?.asleep, 5000);
      expect(asleep && !napping.view(tab.id), 'the tab did not go to sleep');
      expect(napping.tab(tab.id).url.endsWith('/main'), 'the sleeping tab lost its address');
      const result = await napTools
        .get('browser_act')
        .handler({ steps: [{ action: 'click', text: 'Change text' }] }, { groupId: 'nap' });
      expect(!result.isError && result.text.includes('Status: changed by click 1'), result.text);
      expect(napping.tab(tab.id).asleep === false && !!napping.view(tab.id), 'the tab is not awake after use');
    } finally {
      await napping.dispose();
    }
  });

  await check('15 ask_user: attention appears on the tab, resolveAsk lets the tool return', async () => {
    await go('/main');
    const tabId = core.activeTab('conv-a').id;
    const pending = call('browser_ask_user', { prompt: 'Please sign in, then press Done.', kind: 'login' });
    const attention = await until(() => core.tab(tabId)?.attention);
    expect(
      attention && attention.kind === 'login' && attention.prompt.includes('sign in'),
      JSON.stringify(core.tab(tabId))
    );
    core.resolveAsk(tabId, attention.id, 'done');
    const result = await pending;
    expect(
      !result.isError && result.text.includes('The user says it is done') && !core.tab(tabId).attention,
      result.text
    );
    const short = await call('browser_ask_user', { prompt: 'Nobody answers this.', timeoutSeconds: 1 });
    expect(short.isError && short.text.includes('did not respond in time'), short.text);
  });

  await check('16 refs survive partial updates; a removed element is reported as gone', async () => {
    await go('/dynamic');
    const snapshot = await call('browser_snapshot', { full: true });
    const stable = refOf(snapshot.text, 'Stable button');
    const victim = refOf(snapshot.text, 'Victim button');
    const updated = await call('browser_act', { steps: [{ action: 'click', text: 'Update zone' }] });
    expect(updated.text.includes('Zone button 2') && updated.text.includes('zone v2'), updated.text);
    const delta = await call('browser_snapshot');
    expect(
      delta.text.includes('Changes since the last snapshot') &&
        delta.text.includes('Zone button 2') &&
        !delta.text.includes('Victim button'),
      delta.text
    );
    const again = await call('browser_act', { steps: [{ action: 'click', ref: stable }] });
    expect(!again.isError && again.text.includes('stable clicks: 1'), again.text);
    await call('browser_act', { steps: [{ action: 'click', text: 'Remove victim' }] });
    const gone = await call('browser_act', { steps: [{ action: 'click', ref: victim }] });
    expect(gone.isError && gone.text.includes('no longer valid') && gone.text.includes('browser_snapshot'), gone.text);
  });

  await check('17 extra: a confirm() dialog raised by a click is answered and reported', async () => {
    await go('/main');
    const result = await call('browser_act', { steps: [{ action: 'click', text: 'Ask first' }] });
    expect(
      !result.isError && result.text.includes('Really continue?') && result.text.includes('Asked: true'),
      result.text
    );
  });

  await check('19 extra: browser_console lists what the page logged and the errors it threw', async () => {
    await go('/console');
    const first = await call('browser_console');
    expect(
      first.text.includes('hello from the page') &&
        first.text.includes('answer: 42') &&
        first.text.includes('warning: careful now'),
      first.text
    );
    acted(
      await call('browser_act', {
        steps: [
          { action: 'click', text: 'Break it' },
          { action: 'wait', ms: 300 },
        ],
      })
    );
    const errors = await call('browser_console', { level: 'error', clear: true });
    expect(
      errors.text.includes('button failed') &&
        errors.text.includes('boom in handler') &&
        !errors.text.includes('hello from the page'),
      errors.text
    );
    const empty = await call('browser_console');
    expect(empty.text.includes('nothing'), empty.text);
    return 'log, warning, console.error and an uncaught error';
  });

  await check('20 extra: a file is attached to a file field without any dialog', async () => {
    const file = path.join(dir, 'upload-me.txt');
    fs.writeFileSync(file, 'uploaded text 123');
    await go('/upload');
    const result = await call('browser_act', {
      steps: [
        { action: 'upload', text: 'Attachment', files: [file] },
        { action: 'wait', text: 'attached upload-me.txt' },
      ],
    });
    expect(!result.isError && result.text.includes('attached upload-me.txt: uploaded text 123'), result.text);
    return 'upload-me.txt';
  });

  await check('21 extra: an agent sees only the tabs of its own conversation', async () => {
    const mine = await core.openTab('user', { url: `${origin}/main`, actor: 'user' });
    const list = await call('browser_tabs', { action: 'list' });
    expect(!list.text.includes(mine.id + ' '), `the person's tab is listed: ${list.text}`);
    const read = await call('browser_read', { tab: mine.id });
    expect(read.isError, 'an agent could read a tab of the person');
    const close = await call('browser_tabs', { action: 'close', tab: mine.id });
    expect(close.isError && core.tab(mine.id), 'an agent could close a tab of the person');
    await core.closeGroup('user');
    return 'not listed, not readable, not closable';
  });

  await check(
    '22 extra: content inside display:contents elements is read and listed, hidden content is not',
    async () => {
      await go('/boxless');
      const read = await call('browser_read');
      expect(read.text.includes('Slotted post title'), read.text.slice(0, 400));
      const listed = await call('browser_snapshot');
      expect(listed.text.includes('Upvote post'), listed.text.slice(0, 400));
      expect(!/secret-/.test(read.text + listed.text), `hidden text shown: ${read.text}`);
    }
  );

  await check('18 extra: an agent reaches the tools through the launcher (env, then discovery file)', async () => {
    const endpoint = await lib.startBrowserMcpServer({
      tools: () => [...tools.values()],
      call: (name, args, context) => tools.get(name).handler(args, context),
      log: () => undefined,
    });
    const launcher = path.join(dir, 'out', 'main', 'builtin-mcp-browser.js');
    const connect = async (env) => {
      const client = new lib.Client({ name: 'validate-browser', version: '1' });
      const transport = new lib.StdioClientTransport({
        command: process.execPath,
        args: [launcher],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          PATH: process.env.PATH ?? '',
          SystemRoot: process.env.SystemRoot ?? '',
          ...env,
        },
        stderr: 'ignore',
      });
      await client.connect(transport);
      return client;
    };
    try {
      const named = await connect({
        WORKBARN_BROWSER_MCP_URL: endpoint.url,
        WORKBARN_BROWSER_MCP_TOKEN: endpoint.token,
        WORKBARN_CONVERSATION_ID: 'conv-mcp',
      });
      const listed = await named.listTools();
      const names = listed.tools.map((tool) => tool.name);
      for (const name of [
        'browser_read',
        'browser_snapshot',
        'browser_find',
        'browser_act',
        'browser_fill_form',
        'browser_navigate',
        'browser_tabs',
        'browser_network',
        'browser_request',
        'browser_eval',
        'browser_download',
        'browser_ask_user',
        'browser_capture',
      ])
        expect(names.includes(name), `tool ${name} is not offered`);
      expect((named.getInstructions() ?? '').includes('last resort'), 'instructions missing');
      const opened = await named.callTool({ name: 'browser_navigate', arguments: { url: `${origin}/main` } });
      expect(!opened.isError && opened.content[0].text.includes('Validation Page'), JSON.stringify(opened));
      expect(core.tabs('conv-mcp').length === 1, `groups: ${core.groups().join(',')}`);
      await named.close();

      // A CLI that cleans the env of its MCP servers: the launcher finds the endpoint through the discovery file.
      fs.mkdirSync(path.join(dir, 'data', 'platform'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'data', 'platform', 'browser-endpoint.json'),
        JSON.stringify({ url: endpoint.url, token: endpoint.token, pid: process.pid })
      );
      const anonymous = await connect({});
      const read = await anonymous.callTool({
        name: 'browser_tabs',
        arguments: { action: 'open', url: `${origin}/late` },
      });
      expect(!read.isError, JSON.stringify(read));
      const anon = core.groups().filter((group) => group.startsWith('anon:'));
      expect(anon.length === 1 && core.tabs(anon[0]).length === 1, `groups: ${core.groups().join(',')}`);
      core.adoptGroup(anon[0], 'conv-mcp');
      expect(core.tabs('conv-mcp').length === 2 && !core.groups().includes(anon[0]), 'adoptGroup did not move the tab');
      await anonymous.close();
    } finally {
      await endpoint.close();
    }
  });

  await check(
    '23 a group chat: the members’ pages come up in the chat’s panel, each member keeps its own',
    async () => {
      const member = (worker) => async (name, args) => {
        const result = await tools.get(name).handler(args, { groupId: 'chat', worker });
        outputs.push(result.text);
        return result;
      };
      const [one, two] = [member('member-1'), member('member-2')];
      // Before the chat is on screen: the panel has an empty tab, the member's page sits under the member's own id.
      await core.openTab('chat', { actor: 'user' });
      await go('/main', 'member-1');
      core.adoptGroup('member-1', 'chat', 'member-1');
      expect(core.activeTab('chat')?.url.endsWith('/main'), `on screen: ${core.activeTab('chat')?.url}`);
      const paying = core.activeTab('chat').id;
      const waiting = core.ask(paying, { prompt: 'Please sign in', kind: 'login' });
      await Promise.all([
        two('browser_navigate', { url: `${origin}/popup-opener` }),
        member('member-3')('browser_navigate', { url: `${origin}/late` }),
      ]);
      acted(await two('browser_act', { steps: [{ action: 'click', text: 'Open popup' }] }));
      await until(() => core.currentTab('chat', 'member-2')?.url.endsWith('/popup'));
      expect((await two('browser_read', {})).text.includes('Popup window'), 'member-2 lost its popup');
      expect((await one('browser_read', {})).text.includes('Validation Page'), 'member-1 lost its page');
      expect(core.currentTab('chat', 'member-3')?.url.endsWith('/late'), 'member-3 lost its page');
      expect(core.activeTab('chat')?.id === paying, 'the page waiting for the user was replaced');
      core.resolveAsk(paying, core.tab(paying).attention.id, 'done');
      expect((await waiting) === 'done', 'the answer of the user did not arrive');
      const count = core.tabs('chat').length;
      await core.closeGroup('chat');
      return `${count} tabs`;
    }
  );

  console.log(`##REPORT##${JSON.stringify({ checks, captures })}`);
  await core.dispose().catch(() => undefined);
  site.close();
  parking.destroy();
  app.exit(0);
}
