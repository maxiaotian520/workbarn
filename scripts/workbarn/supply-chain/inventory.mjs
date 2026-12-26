// What third-party packages are really on this computer: read from the installed files, not only from lockfiles.
import fs from 'node:fs';
import path from 'node:path';

/** @typedef {{ ecosystem: 'npm' | 'PyPI' | 'crates.io', name: string, version: string, where: string }} Package */

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
};
const list = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** Every package below a `node_modules` folder, nested ones included. Links (workspace packages) are left out. */
export function npmPackages(nodeModules) {
  const found = [];
  const visit = (dir) => {
    for (const entry of list(dir)) {
      if (!entry.isDirectory() || (entry.name.startsWith('.') && entry.name !== '.bun')) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === '.bun') {
        for (const store of list(full)) visit(path.join(full, store.name, 'node_modules'));
        continue;
      }
      if (entry.name.startsWith('@')) {
        visit(full);
        continue;
      }
      const manifest = readJson(path.join(full, 'package.json'));
      if (manifest?.name && manifest.version)
        found.push({ ecosystem: 'npm', name: manifest.name, version: manifest.version, where: full, manifest });
      visit(path.join(full, 'node_modules'));
    }
  };
  visit(nodeModules);
  return found;
}

/** Packages in a Python environment, from its `*.dist-info` folders. */
export function pythonPackages(root) {
  const found = [];
  const candidates = [path.join(root, 'Lib', 'site-packages'), path.join(root, '.venv', 'Lib', 'site-packages'), root];
  for (const site of candidates) {
    for (const entry of list(site)) {
      if (!entry.isDirectory() || !entry.name.endsWith('.dist-info')) continue;
      const where = path.join(site, entry.name);
      let meta = '';
      try {
        meta = fs.readFileSync(path.join(where, 'METADATA'), 'utf8');
      } catch {
        continue;
      }
      const name = /^Name:\s*(.+)$/m.exec(meta)?.[1]?.trim();
      const version = /^Version:\s*(.+)$/m.exec(meta)?.[1]?.trim();
      if (name && version) found.push({ ecosystem: 'PyPI', name, version, where });
    }
  }
  return found;
}

/** Crates of a `Cargo.lock` that come from a registry or git (the project's own crates have no source). */
export function cargoPackages(lockFile) {
  let text = '';
  try {
    text = fs.readFileSync(lockFile, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('[[package]]')
    .slice(1)
    .map((block) => ({
      name: /^name = "(.+)"/m.exec(block)?.[1],
      version: /^version = "(.+)"/m.exec(block)?.[1],
      source: /^source = "(.+)"/m.exec(block)?.[1],
    }))
    .filter((entry) => entry.name && entry.version && entry.source)
    .map((entry) => ({ ecosystem: 'crates.io', ...entry, where: lockFile }));
}

/** One entry per ecosystem + name + version, with every place it was found. */
export function unique(packages) {
  const map = new Map();
  for (const item of packages) {
    const key = `${item.ecosystem}:${item.name}@${item.version}`;
    if (!map.has(key)) map.set(key, { ...item, places: [] });
    map.get(key).places.push(item.where);
  }
  return [...map.values()];
}
