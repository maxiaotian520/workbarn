/**
 * Resolve the workbarncore version tag to download for packaging.
 *
 * Order:
 *   1. WORKBARN_BACKEND_VERSION env (ad-hoc override, e.g. CI dispatch input)
 *   2. "workbarncoreVersion" field in repo-root package.json (the pin)
 *   3. 'latest' (GitHub API releases/latest; non-reproducible fallback)
 *
 * Keep this file tiny and dependency-free — it's required from
 * scripts/prepareWorkbarncore.js and scripts/build-with-builder.js before
 * any project-level install has necessarily completed.
 */

const fs = require('fs');
const path = require('path');

function resolveWorkbarncoreVersion(projectRoot) {
  const envOverride = process.env.WORKBARN_BACKEND_VERSION;
  if (envOverride && envOverride.trim()) {
    return envOverride.trim();
  }

  try {
    const pkgPath = path.join(projectRoot, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    if (pkg && typeof pkg.workbarncoreVersion === 'string' && pkg.workbarncoreVersion.trim()) {
      return pkg.workbarncoreVersion.trim();
    }
  } catch {
    // fall through
  }

  return 'latest';
}

module.exports = { resolveWorkbarncoreVersion };
