// Finds the real npm, bun, uv, pip and cargo behind the guard's own commands of the same name.
import fs from 'node:fs';
import path from 'node:path';

/** Marks a folder that holds the guard's commands. */
export const GUARD_MARK = 'install-guard.json';

const searchPath = () =>
  (process.env.PATH ?? process.env.Path ?? '')
    .split(path.delimiter)
    .filter((dir) => dir && !fs.existsSync(path.join(dir, GUARD_MARK)));

const EXTRA = {
  uv: [process.env.WORKBARN_UV, 'W:\\Tools\\uv\\uv.exe'],
  uvx: ['W:\\Tools\\uv\\uvx.exe'],
};

/** What to start for a tool: a program and the arguments that come first. npm and npx run through Node directly, so
 * no command line is put together again for cmd.exe. */
export function realTool(tool) {
  const windows = process.platform === 'win32';
  for (const dir of searchPath()) {
    if (tool === 'npm' || tool === 'npx') {
      const script = path.join(dir, 'node_modules', 'npm', 'bin', `${tool}-cli.js`);
      const node = path.join(dir, windows ? 'node.exe' : 'node');
      if (fs.existsSync(script) && fs.existsSync(node)) return { file: node, prefix: [script] };
      continue;
    }
    const file = path.join(dir, windows ? `${tool}.exe` : tool);
    if (fs.existsSync(file)) return { file, prefix: [] };
  }
  const extra = (EXTRA[tool] ?? []).find((file) => file && fs.existsSync(file));
  if (extra) return { file: extra, prefix: [] };
  throw new Error(`${tool} was not found on this computer`);
}
