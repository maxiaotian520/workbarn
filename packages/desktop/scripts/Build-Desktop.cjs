const fs = require('node:fs'),
  path = require('node:path'),
  cp = require('node:child_process');
const root = path.resolve(__dirname, '../../..');
const release = path.resolve(process.argv[2] || path.join(root, 'releases/initial'));
if (!release.startsWith(path.join(root, 'releases') + path.sep)) throw Error('Release must stay in this platform.');
const bunStore = path.join(root, 'node_modules/.bun');
const reseditDir = fs.readdirSync(bunStore).find((name) => name.startsWith('resedit@'));
if (!reseditDir) throw Error('The installed Windows resource editor is missing.');
const ResEdit = require(path.join(bunStore, reseditDir, 'node_modules/resedit'));
const icon = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(root, 'resources/app.ico')));
function stamp(source, destination, description) {
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(source), { ignoreCert: true });
  const resources = ResEdit.NtExecutableResource.from(exe);
  resources.entries = resources.entries.filter((entry) => entry.type !== 3 && entry.type !== 14);
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    resources.entries,
    1,
    1033,
    icon.icons.map((item) => item.data)
  );
  const version = ResEdit.Resource.VersionInfo.createEmpty();
  resources.entries = resources.entries.filter((entry) => entry.type !== 16);
  const parts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    .version.split('.')
    .map(Number);
  version.setFileVersion(parts[0], parts[1], parts[2], 0, 1033);
  version.setProductVersion(parts[0], parts[1], parts[2], 0, 1033);
  version.setStringValues(
    { lang: 1033, codepage: 1200 },
    {
      ProductName: 'Workbarn Desktop',
      FileDescription: description,
      CompanyName: 'The Workbarn Authors',
      OriginalFilename: path.basename(destination),
      InternalName: 'Workbarn',
      LegalCopyright: 'Copyright 2026 The Workbarn Authors (MIT). Portions Copyright 2025 AionUi (Apache-2.0).',
    }
  );
  version.outputToResourceEntries(resources.entries);
  resources.outputResource(exe);
  fs.writeFileSync(destination, Buffer.from(exe.generate()));
}
// A native launcher keeps pinned shortcuts stable when the active release changes.
const temporary = path.join(root, 'reports/desktop-launcher-unbranded.exe');
const result = cp.spawnSync(
  'rustc',
  ['--edition=2024', '-C', 'opt-level=2', path.join(__dirname, 'native-desktop.rs'), '-o', temporary],
  { env: { ...process.env, WORKBARN_PLATFORM_ROOT: root }, stdio: 'inherit', shell: false, windowsHide: true }
);
if (result.status !== 0) throw Error('Native desktop launcher build failed.');
stamp(temporary, path.join(root, 'Workbarn.exe'), 'Workbarn Desktop');
const installers = path.join(root, 'releases/installers');
fs.mkdirSync(installers, { recursive: true });
stamp(temporary, path.join(installers, 'Workbarn-Desktop-Setup.exe'), 'Workbarn Desktop Setup');
stamp(path.join(release, 'electron.exe'), path.join(release, 'Workbarn.exe'), 'Workbarn Desktop');
fs.rmSync(temporary);
console.log('Native desktop ready: ' + path.join(root, 'Workbarn.exe'));
