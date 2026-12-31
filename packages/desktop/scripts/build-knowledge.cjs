const path = require('node:path');
const { build } = require('esbuild');
const root = path.resolve(__dirname, '../../..');
// A build names its release folder; without it the shared runtime folder is filled (first setup).
const target = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'runtime');
Promise.all(
  [
    ['memory/worker.ts', 'knowledge-worker.cjs'],
    ['improvement/worker.ts', 'improvement-worker.cjs'],
    ['intelligence/worker.ts', 'intelligence-worker.cjs'],
  ].map(([entry, out]) =>
    build({
      entryPoints: [path.join(root, 'packages/desktop/src/process/services/workbarn', entry)],
      outfile: path.join(target, out),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node24',
      external: ['better-sqlite3'],
      tsconfig: path.join(root, 'tsconfig.json'),
    })
  )
).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
