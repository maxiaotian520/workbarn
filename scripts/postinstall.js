/**
 * Postinstall script for Workbarn
 * Downloads the Electron program, which its package no longer brings along (Electron 42 and later).
 * Native modules need nothing: better-sqlite3 ships one binary for every Node.js and Electron version.
 */

const { execFileSync } = require('child_process');

// Note: web-tree-sitter is now a direct dependency in package.json
// No need for symlinks or copying - npm will install it directly to node_modules

function runPostInstall() {
  try {
    // Check if we're in a CI environment
    const isCI = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';
    const electronVersion = require('../package.json').devDependencies.electron.replace(/^[~^]/, '');

    console.log(`Environment: CI=${isCI}, Electron=${electronVersion}`);

    if (isCI) {
      // The build downloads it itself when it needs it
      console.log('CI environment detected, Electron is downloaded on first use');
    } else {
      execFileSync(process.execPath, [require.resolve('electron/install.js')], { stdio: 'inherit' });
    }
  } catch (e) {
    console.error('Postinstall failed:', e.message);
    // Don't exit with error code to avoid breaking installation
  }
}

// Only run if this script is executed directly
if (require.main === module) {
  runPostInstall();
}

module.exports = runPostInstall;
