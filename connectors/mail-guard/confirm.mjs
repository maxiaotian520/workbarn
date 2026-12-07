// Native Windows Yes/No dialog that the user must answer before Workbarn lets an agent send mail or change a
// calendar. It runs inside the MCP server process, so no agent permission mode can skip it. "No" is the default
// button; no answer within the timeout counts as "No". Dialogs are shown one at a time.
import { spawn } from 'node:child_process';

const TIMEOUT_MS = 5 * 60 * 1000;
let queue = Promise.resolve();

function showDialog(title, message) {
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify({ title, message }), 'utf8').toString('base64');
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      `$d = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json`,
      "$r = [System.Windows.Forms.MessageBox]::Show($d.message, $d.title, 'YesNo', 'Warning', 'Button2', 'DefaultDesktopOnly')",
      "if ($r -eq 'Yes') { 'YES' } else { 'NO' }",
    ].join('; ');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    let output = '';
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.stdout.on('data', (chunk) => (output += chunk));
    child.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(output.trim().endsWith('YES'));
    });
  });
}

/** Ask the user; resolves true only on an explicit "Yes". */
export function confirmWithUser(title, lines) {
  const message = [...lines, '', 'Only click "Yes" if you asked for this. "No" or no answer in 5 minutes cancels it.']
    .join('\n')
    .slice(0, 3500);
  const next = queue.then(() => showDialog(`Workbarn · ${title}`, message));
  queue = next.catch(() => false);
  return next;
}
