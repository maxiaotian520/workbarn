# Build, run and data

[简体中文](build.zh-CN.md) · [Back to README](../../README.md)

## Requirements

- Windows 10 or 11, x64
- [Git](https://git-scm.com/)
- [Bun](https://bun.sh) 1.3 or newer
- [Node.js](https://nodejs.org) 22 or 24 (`package.json` accepts `>=22 <25`)
- [Rust](https://rustup.rs) stable with the MSVC toolchain, and the Visual Studio C++ Build Tools ("Desktop development with C++")
- To hold a conversation: at least one agent CLI installed and signed in, for example Claude Code or Codex

The build downloads dependencies, so it needs an internet connection.

## Build and run from source

Run these in PowerShell from the repository root.

```powershell
git clone https://github.com/maxiaotian520/workbarn.git
cd workbarn
bun install

# Build into releases\initial (the default output folder)
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Build-Platform.ps1 -SkipLiveValidation

# Start the app
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Start-Platform.ps1
```

What the build does:

1. On the first run it calls `scripts\workbarn\Setup-Runtime.ps1`, which downloads Node.js 24.11.0 from nodejs.org, checks its SHA-256, and installs `better-sqlite3` for the background workers.
2. It generates the translation types, checks the translations, type-checks the code and runs the platform unit tests in `tests/unit/workbarn`.
3. It builds the desktop app and the built-in MCP servers.
4. It tests and builds the backend in `core/` with cargo. The result is `workbarncore.exe`.
5. It assembles the release folder, builds the background workers, and creates a `Workbarn.exe` launcher in the repository root.
6. It starts the packaged app once and checks that its pages load.

Build options:

| Option                  | Effect                                                                                                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-SkipLiveValidation`   | Skips the last check, which sends one real message through Claude Code and one through Codex. Leave this option out only when both CLIs are installed and signed in. |
| `-RunValidation`        | Runs the whole test suite instead of only the platform tests.                                                                                                        |
| `-ReleaseRoot <folder>` | Builds into another folder under `releases\`. The default is `releases\initial`.                                                                                     |

`Start-Platform.ps1` starts the release named in `current-release.json` in the repository root. When that file does not exist, it starts `releases\initial`, which is why the commands above need no extra step. If you build into another folder, point the file at it with a full path:

```json
{ "path": "C:\\src\\workbarn\\releases\\my-build" }
```

After a successful build you can also start the app with the `Workbarn.exe` launcher in the repository root. It runs the same start script.

A release that is running cannot be rebuilt in place. Close Workbarn first, or build into a new folder.

The start script looks for the agent CLIs on `PATH` and in their default install locations. Set `CLAUDE_CLI_PATH` or `WORKBARN_CODEX_CLI` to use a specific executable.

Windows Firewall may ask about `Workbarn.exe` the first time a release starts. The fleet needs inbound connections allowed; nothing else does.

More detail, including development mode and how to install a new build over a running one, is in [docs/contributing/development.md](../contributing/development.md).

## Optional components

None of these is needed for conversations, projects, teams, scheduled tasks, the browser or the app library.

| Component         | What it adds                                                                                               | How to set it up                                                                                                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connectors        | Gmail, WhatsApp, the confirmation dialog in front of mail, and local embeddings for semantic memory search | `powershell -ExecutionPolicy Bypass -File scripts\workbarn\Setup-Connectors.ps1 -Model`, then add the connection under Settings. See [connectors/README.md](../../connectors/README.md). |
| Outlook and Teams | Work or personal Microsoft 365 mail and Teams chats                                                        | Add `@softeria/ms-365-mcp-server` as an MCP connection, wrapped by `mail-guard`.                                                                                                         |
| Voice input       | Local speech recognition                                                                                   | Needs Python 3.10 to 3.12. Choose "install" on the voice settings page; Workbarn creates the environment and downloads the model.                                                        |
| Fleet sub-ship    | Remote IT support for other PCs                                                                            | Build `fleet\agent` with `cargo build --release` and tell Workbarn where the result is. See [fleet/README.md](../../fleet/README.md).                                                    |

Read the notes in [connectors/README.md](../../connectors/README.md) before you connect WhatsApp: it uses an unofficial interface.

## Where your data lives

A release started with `Start-Platform.ps1` keeps everything it stores in the `data/` folder of the repository. Git ignores that folder.

| Folder           | Contents                                                      |
| ---------------- | ------------------------------------------------------------- |
| `data/desktop`   | The app profile: settings and the conversation database       |
| `data/knowledge` | Shared project memory and project notes                       |
| `data/records`   | Conversation archives                                         |
| `data/platform`  | Platform state, such as registered builds and CLI accounts    |
| `data/backups`   | Data snapshots taken before the app switches to a new version |

Workbarn has no server of its own, there is nothing to sign up for, and it does not upload this data. What does use the network:

- the agent CLIs, which talk to their own providers under those providers' terms;
- the mailboxes, chats and MCP servers you add, and the pages you open in the built-in browser;
- sub-ships you enrolled in the fleet;
- update checks against GitHub and the npm registry.

Crash reporting is off unless a `SENTRY_DSN` is set when the app is built.

Development mode (`bun run start`) and the browser-based WebUI (`bun run webui`) use their own folders outside the repository. See the development guide.

## Project layout

| Path                      | Contents                                                               |
| ------------------------- | ---------------------------------------------------------------------- |
| `packages/desktop`        | The desktop app (Electron main process, preload, React renderer)       |
| `packages/web-host`       | Serves the interface to a browser (WebUI)                              |
| `packages/web-cli`        | Command-line entry for the WebUI                                       |
| `packages/shared-scripts` | Build helpers shared between packages                                  |
| `core/`                   | The Rust backend, a cargo workspace that produces `workbarncore.exe`   |
| `connectors/`             | Optional Gmail, WhatsApp, mail-guard and embedding programs            |
| `fleet/`                  | The sub-ship agent (Rust) and the fleet protocol documents             |
| `scripts/workbarn/`       | Build, install and start scripts                                       |
| `scripts/`                | Other build and development scripts ([index](../../scripts/README.md)) |
| `tools/rebrand/`          | Renames legacy identifiers after upstream code is merged               |
| `tools/brand/`            | Generates the icons and logo                                           |
| `tests/`                  | Unit, integration and end-to-end tests                                 |
| `docs/`                   | Guides and contributor documentation ([index](../README.md))           |

These folders are created while building and running. Git ignores them:

| Path                              | Contents                                              |
| --------------------------------- | ----------------------------------------------------- |
| `data/`                           | Your data                                             |
| `releases/`                       | Built versions of the app                             |
| `runtime/`                        | Node.js and scripts for the background workers        |
| `resources/bundled-workbarncore/` | The backend binary and Node.js that ship with the app |
| `.build-cache/`                   | Build caches and temporary files                      |
| `reports/`                        | Output of validation runs                             |
