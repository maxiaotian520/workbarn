const path = require('node:path');
const { build } = require('esbuild');
const root = path.resolve(__dirname, '../../..');
Promise.all(
  [
    ['memory/worker.ts', 'knowledge-worker.cjs'],
    ['improvement/worker.ts', 'improvement-worker.cjs'],
  ].map(([entry, out]) =>
    build({
      entryPoints: [path.join(root, 'packages/desktop/src/process/services/workbarn', entry)],
      outfile: path.join(root, 'runtime', out),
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
