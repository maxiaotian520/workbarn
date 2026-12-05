/**
 * CLI wrapper for prepare-workbarncore.
 *
 * Reads environment variables and invokes the shared module.
 *
 * Version resolution order:
 *  1. WORKBARN_BACKEND_RUN_ID env (download from WorkbarnCore Manual Build artifact)
 *  2. WORKBARN_BACKEND_VERSION env (for ad-hoc release overrides)
 *  3. "workbarncoreVersion" field in repo-root package.json (the pin)
 *  4. 'latest' (fallback; not recommended for reproducible builds)
 *
 * Environment variables:
 *  - WORKBARN_BACKEND_RUN_ID: WorkbarnCore Manual Build workflow run id
 *  - WORKBARN_BACKEND_VERSION: override the pinned version
 *  - WORKBARN_BACKEND_ARCH: target architecture (default: process.arch)
 *  - GH_TOKEN / GITHUB_TOKEN: GitHub API token (for rate limiting)
 */

const path = require('path');
const { prepareWorkbarncore } = require('../packages/shared-scripts/src/prepare-workbarncore.js');
const { resolveWorkbarncoreVersion } = require('./resolveWorkbarncoreVersion.js');

const projectRoot = path.resolve(__dirname, '..');
const platform = process.platform;
// Support cross-compilation: WORKBARN_BACKEND_ARCH > npm_config_target_arch > process.arch
const arch = process.env.WORKBARN_BACKEND_ARCH || process.env.npm_config_target_arch || process.arch;
const version = resolveWorkbarncoreVersion(projectRoot);

try {
  prepareWorkbarncore({ projectRoot, platform, arch, version });
} catch (error) {
  console.error('❌ prepareWorkbarncore failed:', error.message);
  process.exit(1);
}

module.exports = function () {
  try {
    return prepareWorkbarncore({ projectRoot, platform, arch, version });
  } catch (error) {
    console.error('❌ prepareWorkbarncore failed:', error.message);
    throw error;
  }
};
