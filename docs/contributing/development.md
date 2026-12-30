# Development Guide

Workbarn is one repository: the desktop app, the Rust backend and the build scripts all live here. This guide covers building it, running it and checking your changes. Everything below is for Windows and PowerShell, run from the repository root.

## Prerequisites

- Windows 10 or 11, x64
- **Git**
- **Bun** 1.3 or newer ([install](https://bun.sh)): package manager and script runner
- **Node.js** 22 or 24 (`package.json` accepts `>=22 <25`)
- **Rust** stable with the MSVC toolchain ([install](https://rustup.rs)), and the **Visual Studio C++ Build Tools** ("Desktop development with C++")
- An agent CLI that is installed and signed in (Claude Code or Codex), if you want to hold a conversation

About the Rust version: `core/rust-toolchain.toml` pins 1.95.0, and rustup selects it when you run cargo from inside `core/`. The build script runs cargo from the repository root, so it uses your default toolchain. Keep the default at 1.95.0 or newer.

Python 3 is needed only when a native module has to be compiled from source (node-gyp uses it). `bun install` may do this for `better-sqlite3`.

Optional:

- **prek** (`npm install -g @j178/prek`) runs the pre-commit checks from `.pre-commit-config.yaml`
- **just** runs the recipes in `justfile`, including `just push`

## Repository layout

| Path                      | Contents                                                             |
| ------------------------- | -------------------------------------------------------------------- |
| `packages/desktop`        | The desktop app: Electron main process, preload, React renderer      |
| `packages/web-host`       | Serves the interface to a browser (WebUI)                            |
| `packages/web-cli`        | Command-line entry for the WebUI                                     |
| `packages/shared-scripts` | Build helpers shared between packages                                |
| `core/`                   | The Rust backend, a cargo workspace that produces `workbarncore.exe` |
| `scripts/workbarn/`       | Build, install and start scripts                                     |
| `scripts/`                | Other build and development scripts (see `scripts/README.md`)        |
| `tools/`                  | The rebrand tool and the icon generator                              |
| `tests/`                  | Unit, integration and end-to-end tests                               |

Folders created by building and running, all ignored by git:

| Path                              | Contents                                                      |
| --------------------------------- | ------------------------------------------------------------- |
| `data/`                           | User data of a built release                                  |
| `releases/`                       | Built versions, one folder each                               |
| `runtime/`                        | `node.exe`, worker bundles and native modules for the workers |
| `resources/bundled-workbarncore/` | The backend binary and the Node.js that ship inside a release |
| `.build-cache/`                   | Caches and temporary files of the build                       |
| `reports/`                        | Profiles, screenshots and results written by validation runs  |
| `core/target/`                    | Cargo output                                                  |

## Build a release

```powershell
bun install
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Build-Platform.ps1 -SkipLiveValidation
```

`Build-Platform.ps1` runs these steps in order and stops at the first failure:

1. If the bundled Node.js or `runtime\node.exe` is missing, it runs `Setup-Runtime.ps1` (see below).
2. If `node_modules` is missing, it runs `bun install --frozen-lockfile`.
3. `bun run i18n:types`, `node scripts/check-i18n.js` and `bun x tsc --noEmit`.
4. The platform unit tests (`bun x vitest run tests/unit/workbarn`), or the whole suite with `-RunValidation`.
5. `bun run package` (electron-vite build into `out/`) and `node scripts/build-mcp-servers.js`.
6. The backend: `cargo test` for the crates `workbarn-session` and `workbarn-mcp`, then `cargo build --release -p workbarn-app`. The binary is copied to `resources\bundled-workbarncore\win32-x64\workbarncore.exe`.
7. `package-platform.cjs` assembles the release folder: the Electron runtime, the compiled app, production dependencies and the bundled backend.
8. `packages\desktop\scripts\Build-Desktop.cjs` compiles the `Workbarn.exe` launcher in the repository root with `rustc` and stamps the icon and version on the executables. It also writes a copy of the launcher to `releases\installers\Workbarn-Desktop-Setup.exe`; that copy only adds shortcuts for this folder.
9. The worker bundles are built into the release and into `runtime\`, and `rustc` compiles `runtime\codex-memory.exe` from `scripts\workbarn\native-codex.rs`.
10. `validate-gui.mjs` starts the packaged app with a throwaway profile under `reports\` and checks its pages.
11. Unless `-SkipLiveValidation` is given, `validate-native-chat.mjs` sends one real message through Claude Code and one through Codex and waits for both replies. Both CLIs must be installed and signed in.

Parameters:

| Parameter                   | Default                            | Meaning                                                                                                                    |
| --------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `-ReleaseRoot <folder>`     | `releases\initial`                 | Output folder. It must be inside `releases\`.                                                                              |
| `-SkipLiveValidation`       | off                                | Skips step 11.                                                                                                             |
| `-RunValidation`            | off                                | Runs the whole test suite in step 4 and writes `validation.json` into the release. Candidate registration needs that file. |
| `-SourceRoot <folder>`      | repository root                    | Builds the desktop app from another checkout of the source.                                                                |
| `-CoreSourceRoot <folder>`  | `core`                             | Builds the backend from another folder.                                                                                    |
| `-CoreTestPackages <names>` | `workbarn-session`, `workbarn-mcp` | The backend crates whose tests gate the build.                                                                             |

Things to know:

- The build fails with "This release is running" when the output folder holds the release that is currently running. Close Workbarn or build into a new folder.
- The build sets `TEMP` and the npm, Bun, Electron and Playwright caches to folders under `.build-cache\`. Set `WORKBARN_BUILD_CACHE` to keep them somewhere else.
- The build needs an internet connection: it installs production dependencies into the release folder on every run.

### Setup-Runtime.ps1

`Setup-Runtime.ps1` prepares what a fresh checkout lacks. It is safe to run again.

- It downloads `node-v24.11.0-win-x64.zip` from nodejs.org, checks it against `SHASUMS256.txt`, and unpacks it into `resources\bundled-workbarncore\win32-x64\managed-resources\node\`.
- It copies that `node.exe` to `runtime\node.exe` and installs `better-sqlite3` into `runtime\node_modules` at the version named in `package.json`.

To use a Node.js folder that is already on the computer instead of downloading one, pass `-NodeDir <folder>`. It must be the same version.

## Start the app

```powershell
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Start-Platform.ps1
```

`Start-Platform.ps1` decides which release to start:

- If `current-release.json` exists in the repository root, it starts the release in its `path` field.
- Otherwise it starts `releases\initial`.
- When an update is ready (`data\platform\pending-release.json`) and no Workbarn is running, it finishes that update first.

The path must be inside `releases\`. A first build with the default output folder therefore starts without any extra step. To start a release in another folder, create the file yourself with a full path:

```json
{ "path": "C:\\src\\workbarn\\releases\\my-build" }
```

The script also:

- sets `WORKBARN_PROJECT_ROOT` to the repository root and `WORKBARN_APP_DATA_DIR` to `data\desktop`, so the release keeps its data in `data\`;
- finds the agent CLIs. An existing `CLAUDE_CLI_PATH` or `WORKBARN_CODEX_CLI` wins, then `PATH`, then the default install location (`%USERPROFILE%\.local\bin\claude.exe`, `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`).

The `Workbarn.exe` launcher in the repository root runs the same script without a console window. `Workbarn.exe --setup` adds Desktop and Start menu shortcuts to it and an entry in the Windows list of installed apps, then starts the app. `Workbarn.exe --uninstall` removes the shortcuts and the entry; it leaves the folder and your data alone.

## Development mode

```powershell
$env:WORKBARN_BACKEND_BIN = "$PWD\resources\bundled-workbarncore\win32-x64\workbarncore.exe"
bun run start
```

`bun run start` runs electron-vite with hot reload for the renderer. It does not build the backend. The app looks for `workbarncore.exe` in this order: the file named by `WORKBARN_BACKEND_BIN`, the folder bundled with a packaged app, then `PATH`. In development mode nothing is bundled, so set the variable to a binary you have built. The path above exists after one run of `Build-Platform.ps1`.

Development mode differs from a built release in two ways:

- It keeps its data in `%APPDATA%\Workbarn-Dev`, not in `data\`, so it never touches the data of a built release.
- `WORKBARN_PROJECT_ROOT` is not set, and parts of the platform that depend on it do not start, for example the shared MCP hub. To test those, build a release.

`bun run start:multi` starts a second development instance next to a running one.

## Checks

Run these before you push:

```powershell
bun run format          # format (oxfmt)
bun run lint            # lint (oxlint); bun run lint:fix fixes what it can
bunx tsc --noEmit       # type check
bun run test            # unit tests (Vitest)
```

If you changed `packages/desktop/src/renderer/`, the locale files, or `packages/desktop/src/common/config/i18n-config.json`:

```powershell
bun run i18n:types
node scripts/check-i18n.js
```

If you changed `core/`:

```powershell
cargo check --manifest-path core/Cargo.toml --workspace
```

Other test commands:

| Command                    | What it runs                               |
| -------------------------- | ------------------------------------------ |
| `bun run test:watch`       | Vitest in watch mode                       |
| `bun run test:coverage`    | Unit tests with a coverage report          |
| `bun run test:integration` | The tests in `tests/integration`           |
| `bun run test:e2e`         | Playwright end-to-end tests against `out/` |

`prek run --from-ref origin/main --to-ref HEAD` runs the hooks from `.pre-commit-config.yaml` on the files your branch changed. `just push` runs lint, format check, type check, the i18n checks and the tests, then pushes.

## Working on the backend

The backend is the cargo workspace in `core/`. Its crates are named `workbarn-*`, and the crate `workbarn-app` builds the binary `workbarncore.exe`.

```powershell
# Type-check everything
cargo check --manifest-path core/Cargo.toml --workspace

# The tests that gate a Windows build
cargo test --manifest-path core/Cargo.toml -p workbarn-session -p workbarn-mcp --lib

# Build the binary: core\target\release\workbarncore.exe
cargo build --manifest-path core/Cargo.toml --release -p workbarn-app
```

Some backend unit tests assume Linux or macOS paths and shells. That is why the build script runs only the two crates above on Windows.

To try a backend change in development mode, point `WORKBARN_BACKEND_BIN` at the binary you just built and restart `bun run start`. To ship it, run `Build-Platform.ps1` again.

## Install a new build over a running one

Use this when Workbarn is in use and you want to switch it to a new build with a data backup and a way back. It is the command-line form of what the self-improvement workbench does inside the app.

```powershell
# 1. Build a candidate into its own folder, with the whole test suite.
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Build-Platform.ps1 -ReleaseRoot releases\<run-id> -RunValidation

# 2. Register it.
bun scripts/workbarn/candidate.ts register --run-id <run-id> --workspace . --title "<short title>" --detail "<what changed>"

# 3. Rehearse: verify the files and try the data backup. Nothing is switched.
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Install-Candidate.ps1 -RunId <run-id> -CheckOnly

# 4. Get it ready. The running Workbarn is not closed.
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Install-Candidate.ps1 -RunId <run-id>
```

Rules the scripts enforce:

- The run id may contain letters, digits, `.`, `_` and `-`. The release folder must be `releases\<run-id>`.
- Registration needs `validation.json` in the release folder, so build with `-RunValidation`. Add `-SkipLiveValidation` to step 1 if Claude Code and Codex are not both signed in.
- Always pass `--workspace`. It is the source checkout the candidate was built from, and it must be a git working tree.

Step 4 never closes a running Workbarn. It verifies the release files against the seal written at registration, writes `data\platform\pending-release.json` and tells the user that a new version is ready.

The switch happens the next time Workbarn is opened while none is running (after quitting it, with **Restart now** in the tab bar, or after restarting the computer). `Start-Platform.ps1` then runs `Install-Candidate.ps1 -Finish`, which:

1. Copies the app data in `data\desktop` to `data\backups\<run-id>` and switches `current-release.json` to the new release.
2. Moves the shared helper programs of the release into `runtime\`.
3. Starts the new release and waits until its window and its backend stay up.

If that fails, the script returns to the previous release and its data, starts it, and writes the reason to `data\platform\pending-release.failed.json`, which the app shows. The log is `.updates\reports\<run-id>\install.log`.

Old releases are large. `Install-Candidate.ps1 -PruneOnly -DryRun` lists the registered release folders beyond the newest five, and `-PruneOnly` removes them together with their data backups. `-KeepReleases <n>` changes the number. The current release, the previous release, a release that is running and folders that no registered run owns are never removed. A successful install does the same cleanup when `data\platform\release-retention.json` exists and contains `{"keep": <n>}` with `n` of 2 or more.

## WebUI

`bun run webui` serves the interface to a browser without starting Electron. See [the WebUI guide](../guides/webui.md).

## Installer packaging is not ready

`package.json` still has `dist`, `dist:*` and `build-*` scripts. They drive electron-builder through `scripts/build-with-builder.js` and expect a prebuilt backend published as a release asset. No such asset exists, so these scripts do not produce a working installer today. Use `Build-Platform.ps1`.

## Environment variables

| Variable                | Read by                       | Meaning                                                                                                |
| ----------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `WORKBARN_BUILD_CACHE`  | build, install, start scripts | Folder for build caches and temporary files. Default: `.build-cache` in the repository.                |
| `CLAUDE_CLI_PATH`       | `Start-Platform.ps1`          | Full path of the Claude Code executable to use.                                                        |
| `WORKBARN_CODEX_CLI`    | `Start-Platform.ps1`          | Full path of the Codex executable to use.                                                              |
| `WORKBARN_BACKEND_BIN`  | the app, `bun run webui`      | Full path of the backend binary to start instead of the bundled one.                                   |
| `WORKBARN_PROJECT_ROOT` | the app                       | The repository root. `Start-Platform.ps1` sets it; you do not set it yourself.                         |
| `WORKBARN_APP_DATA_DIR` | the app                       | The app profile folder. `Start-Platform.ps1` sets it to `data\desktop`.                                |
| `WORKBARN_CDP_PORT`     | the app                       | `0` or `false` turns off agent control of the built-in browser. See [the CDP guide](../guides/cdp.md). |

## Tech stack

- **Electron** with **electron-vite**: main process, preload and renderer are bundled into `out/`
- **React 19** and **TypeScript** for the interface, **UnoCSS** for styling, **Arco Design** for components
- **Rust** for the backend
- **better-sqlite3** for local storage
- **Vitest** for unit tests, **Playwright** for end-to-end tests
