// Signs a Microsoft 365 mailbox in through the browser as the expected account.
//
//   node msLogin.mjs <ms-365-mcp-server/dist/index.js> [connector arguments] --expected-username <address> --login --auth-browser
//
// The connector's own browser sign-in lets Microsoft reuse whatever account the browser is already signed in to, so a
// second mailbox ends up signed in as the first one and is rejected ("does not match expected Microsoft account").
// Asking for an account (`prompt=select_account`) is not enough: the browser's Windows sign-in answers it at once (tried
// 2026-12-15). This runs the unchanged connector, but first makes its sign-in ask for the expected address and its
// password (`prompt=login`, `login_hint`), so the browser's own account is not reused.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [entry, ...rest] = process.argv.slice(2);
if (!entry || !/ms-365-mcp-server/.test(entry.replaceAll('\\', '/'))) {
  console.error('Usage: msLogin.mjs <ms-365-mcp-server/dist/index.js> [arguments]');
  process.exit(2);
}
const at = rest.indexOf('--expected-username');
const hint = at >= 0 ? rest[at + 1] : undefined;

// The connector's own copy of MSAL, and its ES module build (the one the connector's `import` loads), so the patched
// class is the very one it uses.
const require = createRequire(path.resolve(entry));
const manifest = require.resolve('@azure/msal-node/package.json');
const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
const dot = pkg.exports?.['.'];
const esm = (typeof dot?.import === 'string' ? dot.import : dot?.import?.default) ?? pkg.module ?? pkg.main;
const msal = await import(pathToFileURL(path.join(path.dirname(manifest), esm)).href);
const Client = msal.PublicClientApplication ?? msal.default?.PublicClientApplication;
if (!Client) throw new Error('MSAL was not found next to the connector.');
const original = Client.prototype.acquireTokenInteractive;
Client.prototype.acquireTokenInteractive = function acquireTokenInteractive(request) {
  const openBrowser = async (url) => {
    const target = new URL(url);
    console.error(`[msLogin] sign-in page opened (prompt=${target.searchParams.get('prompt')}, hint=${Boolean(hint)})`);
    return request.openBrowser(url);
  };
  return original.call(this, {
    ...request,
    openBrowser,
    prompt: 'login',
    ...(hint ? { loginHint: hint } : {}),
  });
};

// Run the connector as if it had been started directly.
process.argv = [process.argv[0], entry, ...rest];
await import(pathToFileURL(path.resolve(entry)).href);
