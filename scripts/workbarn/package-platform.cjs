const fs = require('node:fs'),
  path = require('node:path'),
  cp = require('node:child_process');
const source = path.resolve(process.argv[2] || path.join(__dirname, '../..'));
const root = path.resolve(__dirname, '../..');
const output = path.resolve(process.argv[3] || path.join(root, 'releases/initial'));
if (!output.startsWith(path.join(root, 'releases') + path.sep))
  throw Error('Release output must stay under this platform.');
const stage = path.join(output, '.runtime');
fs.mkdirSync(stage, { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
const deps = {};
for (const [name, range] of Object.entries(manifest.dependencies || {})) {
  if (range.startsWith('workspace:')) continue;
  deps[name] = JSON.parse(fs.readFileSync(path.join(source, 'node_modules', name, 'package.json'), 'utf8')).version;
}
fs.writeFileSync(
  path.join(stage, 'package.json'),
  JSON.stringify(
    {
      name: 'workbarn-platform-runtime',
      version: manifest.version,
      productName: 'Workbarn',
      license: manifest.license,
      main: 'out/main/index.js',
      dependencies: deps,
    },
    null,
    2
  )
);
const install = cp.spawnSync('bun', ['install', '--production', '--linker', 'hoisted', '--ignore-scripts'], {
  cwd: stage,
  env: process.env,
  shell: false,
  stdio: 'inherit',
  windowsHide: true,
});
if (install.status !== 0) throw Error('Production dependency installation failed');
const electron = path.join(source, 'node_modules/electron/dist');
const electronVersion = manifest.devDependencies.electron;
if (fs.readFileSync(path.join(electron, 'version'), 'utf8').trim() !== electronVersion)
  throw Error('Unexpected Electron version');
fs.cpSync(electron, output, { recursive: true });
const resources = path.join(output, 'resources'),
  app = path.join(resources, 'app');
fs.mkdirSync(app, { recursive: true });
for (const part of ['main', 'preload', 'renderer'])
  fs.cpSync(path.join(source, 'out', part), path.join(app, 'out', part), { recursive: true });
fs.cpSync(path.join(source, 'public'), path.join(app, 'public'), { recursive: true });
if (fs.existsSync(path.join(source, 'out/main/static')))
  fs.cpSync(path.join(source, 'out/main/static'), path.join(app, 'static'), { recursive: true });
fs.copyFileSync(path.join(stage, 'package.json'), path.join(app, 'package.json'));
for (const link of [path.join(app, 'node_modules'), path.join(resources, 'app.asar.unpacked/node_modules')]) {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  if (!fs.existsSync(link)) fs.symlinkSync(path.join(stage, 'node_modules'), link, 'junction');
  else if (fs.realpathSync(link) !== fs.realpathSync(path.join(stage, 'node_modules')))
    throw Error('Unexpected existing dependency link');
}
fs.cpSync(path.join(source, 'public'), resources, { recursive: true });
fs.cpSync(path.join(source, 'resources/app.png'), path.join(resources, 'app.png'));
fs.cpSync(path.join(root, 'resources/bundled-workbarncore'), path.join(resources, 'bundled-workbarncore'), {
  recursive: true,
});
(async () => {
  await require(path.join(source, 'scripts/afterPack.js'))({
    arch: 'x64',
    electronPlatformName: 'win32',
    appOutDir: output,
    packager: {
      info: { electronVersion },
      config: { electronVersion },
      appInfo: { productFilename: 'Workbarn' },
    },
  });
  fs.copyFileSync(path.join(output, 'electron.exe'), path.join(output, 'Workbarn.exe'));
  fs.writeFileSync(
    path.join(output, 'build.json'),
    JSON.stringify(
      {
        platformRoot: root,
        source,
        version: manifest.version,
        createdAt: new Date().toISOString(),
        core: manifest.workbarncoreVersion,
      },
      null,
      2
    )
  );
  console.log('Workbarn release ready: ' + path.join(output, 'Workbarn.exe'));
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
