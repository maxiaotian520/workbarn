# Scripts

What each script in this folder does. How to build and run Workbarn is described in [docs/contributing/development.md](../docs/contributing/development.md).

## `scripts/workbarn/`: build, install, start

| Script                     | What it does                                                                                                                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Build-Platform.ps1`       | Builds a release into `releases\<name>`: checks, tests, desktop build, backend build, packaging, worker bundles, then validation of the packaged app.                                                              |
| `Setup-Runtime.ps1`        | Prepares a fresh checkout: downloads and verifies the bundled Node.js, fills `runtime\` with `node.exe` and `better-sqlite3`. `Build-Platform.ps1` calls it when needed.                                           |
| `BuildEnvironment.ps1`     | Dot-sourced by the other PowerShell scripts. Points `TEMP` and the tool caches at `.build-cache\` (or at `WORKBARN_BUILD_CACHE`).                                                                                  |
| `package-platform.cjs`     | Assembles a release folder from the Electron runtime, the compiled app in `out/`, production dependencies and the bundled backend.                                                                                 |
| `Start-Platform.ps1`       | Starts the release named in `current-release.json`, or `releases\initial` when that file is absent.                                                                                                                |
| `candidate.ts`             | `register` records a validated release as a candidate that can be installed, and writes its integrity seal.                                                                                                        |
| `Install-Candidate.ps1`    | Installs a registered candidate: closes the app, verifies the files, backs up the data, switches `current-release.json`, starts the new release. Rolls back on failure.                                            |
| `validate-gui.mjs`         | Starts a packaged release with a throwaway profile and checks its pages. Part of every build.                                                                                                                      |
| `validate-native-chat.mjs` | Starts a packaged release and sends one real message through Claude Code and one through Codex. Skipped with `-SkipLiveValidation`.                                                                                |
| `clean-test-traces.mjs`    | Removes what `validate-native-chat.mjs` leaves behind: its profile under `reports\` and the CLI sessions it started.                                                                                               |
| `Clean-Leftovers.ps1`      | Frees the drive: abandoned releases, install backups beyond the newest two, test folders, finished build worktrees and one-off tasks. Runs before a build, after an install and every night; `-DryRun` only lists. |
| `Open-Rescue.ps1`          | For when Workbarn does not open: starts Claude Code in a plain terminal with the task of repairing it.                                                                                                             |
| `live-acceptance.mjs`      | A manual acceptance run of `releases\initial` against the real `data\desktop` profile. Not part of the build.                                                                                                      |
| `integrity-worker.ts`      | Source of `runtime\integrity-worker.cjs`, which hashes a release (`--manifest`) and verifies it against its seal (`--verify`).                                                                                     |
| `native-codex.rs`          | Source of `runtime\codex-memory.exe`, a small launcher that finds and starts the real Codex CLI.                                                                                                                   |

## Development

| Script                           | What it does                                                                                                                                                                                                                  |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `generate-i18n-types.js`         | Generates the typed list of translation keys from the reference locale. Run as `bun run i18n:types`.                                                                                                                          |
| `check-i18n.js`                  | Checks that every locale is complete and consistent.                                                                                                                                                                          |
| `build-mcp-servers.js`           | Bundles the built-in MCP servers (image generation, browser) into self-contained files under `out/main/`.                                                                                                                     |
| `webui.ts`                       | Serves the interface to a browser without Electron. Run as `bun run webui`.                                                                                                                                                   |
| `resetpass.ts`                   | Resets the WebUI admin password. Run as `bun run resetpass`.                                                                                                                                                                  |
| `dev-bootstrap.mjs`              | `doctor` reports the toolchain and whether the development ports are free. `launch <start\|webui\|cli>` first kills every running Electron and Workbarn process, a running release included, then starts that package script. |
| `postinstall.js`                 | Runs after `bun install` and installs the native dependencies for Electron.                                                                                                                                                   |
| `codemods/assistantSnakeCase.ts` | A codemod that renames the fields of the assistant types to snake_case.                                                                                                                                                       |

## Benchmarks

| Script                     | What it does                                                            |
| -------------------------- | ----------------------------------------------------------------------- |
| `run-benchmarks.ts`        | Runs `vitest bench` and writes a report. Run as `bun run bench:report`. |
| `benchmark-startup.ts`     | Measures cold start of the Electron app over several launches.          |
| `benchmark-acp-startup.ts` | Measures how long new agent sessions take to become ready, per agent.   |

## Installer packaging (electron-builder)

These scripts belong to the electron-builder path behind `bun run dist` and the `build-*` package scripts. That path expects a prebuilt backend published as a release asset, which does not exist yet, so it does not produce a working installer today. `afterPack.js` is the exception: `package-platform.cjs` also calls it for every release.

| Script                                  | What it does                                                                                  |
| --------------------------------------- | --------------------------------------------------------------------------------------------- |
| `build-with-builder.js`                 | Runs electron-vite, then electron-builder, to produce an installer.                           |
| `prepareWorkbarncore.js`                | Downloads a prebuilt backend binary for the installer.                                        |
| `resolveWorkbarncoreVersion.js`         | Picks the backend version for that download (`workbarncoreVersion` in `package.json`).        |
| `rebuildNativeModules.js`               | Rebuilds native modules for a target platform and architecture.                               |
| `afterPack.js`                          | After packaging: verifies the bundled backend files and rebuilds native modules where needed. |
| `afterSign.js`                          | After signing on macOS: ad-hoc signs or notarizes the app.                                    |
| `packaged-launch.mjs`                   | Starts an unpacked electron-builder output from `out/` with the example extensions loaded.    |
| `smoke-installer-failure-messagebox.js` | Builds small test installers to check the error dialogs of the Windows installer.             |
