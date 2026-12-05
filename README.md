<p align="center">
  <img src="docs/images/banner.svg" alt="Workbarn: one desktop workbench for the AI agents you already use" width="860">
</p>

<p align="center">
  <b>English</b> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-b23a2e">
  <img alt="Platform: Windows 10 and 11" src="https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-2b1b17">
  <img alt="Status: early version" src="https://img.shields.io/badge/status-early%20version%200.3-6b4a42">
</p>

# Workbarn

**Workbarn is an AI workbench that runs on your own computer.** It puts the command-line agents you are already signed in to (Claude Code, Codex, Antigravity and other ACP agents) into one desktop app, and gives them what a single terminal cannot: projects, a memory they share, teammates, a schedule, a browser, your mail, and the other computers you look after.

You keep your existing subscriptions and sign-ins. Workbarn has no account of its own and no server: your conversations, memory and settings stay in a folder on your disk.

<!-- screenshots:start -->
<p align="center"><img src="docs/images/en-US/home.png" alt="Workbarn home: choose an agent, choose a project, start a task" width="860"></p>

<table>
  <tr>
    <td width="50%" align="center"><img src="docs/images/en-US/inbox.png" alt="Messages: mail, Teams and WhatsApp in one place, with an assistant that drafts and you confirm"><br><sub>Messages: mail, Teams and WhatsApp in one place, with an assistant that drafts and you confirm</sub></td>
    <td width="50%" align="center"><img src="docs/images/en-US/improve.png" alt="Self-improvement workbench: ask an agent to change Workbarn itself, with a checkpoint to go back to"><br><sub>Self-improvement workbench: ask an agent to change Workbarn itself, with a checkpoint to go back to</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/images/en-US/fleet.png" alt="Fleet: remote IT support for the computers on your network"><br><sub>Fleet: remote IT support for the computers on your network</sub></td>
    <td width="50%" align="center"><img src="docs/images/en-US/mcp.png" alt="MCP connections, shared by every agent"><br><sub>MCP connections, shared by every agent</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/images/en-US/agents.png" alt="Agents found on this computer"><br><sub>Agents found on this computer</sub></td>
    <td width="50%" align="center"><img src="docs/images/en-US/scheduled.png" alt="Scheduled tasks"><br><sub>Scheduled tasks</sub></td>
  </tr>
</table>
<!-- screenshots:end -->

## Why Workbarn

- **One window for every agent.** Start a conversation with Claude Code, continue it with Codex, and change the model or the thinking effort without leaving the chat box.
- **Memory that belongs to the project, not to the agent.** Every conversation is archived and distilled into facts, decisions and open tasks. Switch agents and the next one already knows what the last one learned.
- **Agents that work together.** Give a project two or more members and a leader splits the work between them; or add a member to any conversation and it becomes a group chat.
- **Work that gets finished.** Every task is followed to its end: an unfinished answer is continued automatically, an interrupted task resumes after a restart, and you get a Windows notification when it is done or needs you.
- **More than chat.** A browser the agents drive as structured data, one inbox for mail and chats, scheduled jobs, a library for your local apps, voice input that never leaves your computer, and remote IT support for a fleet of PCs.
- **It can rebuild itself.** Workbarn has a workbench for changing Workbarn: edit the source in a conversation, build a candidate version, validate it, install it, and roll back if it fails.
- **Local first.** No sign-up, no telemetry by default, nothing uploaded by Workbarn itself.

## Contents

- [Feature tour](#feature-tour)
- [How it fits together](#how-it-fits-together)
- [Status and limits](#status-and-limits)
- [Requirements](#requirements)
- [Build and run from source](#build-and-run-from-source)
- [Optional components](#optional-components)
- [Where your data lives](#where-your-data-lives)
- [Project layout](#project-layout)
- [Roadmap](#roadmap)
- [Questions](#questions)
- [Contributing](#contributing)
- [License and origins](#license-and-origins)

## Feature tour

### Conversations

One chat box for every agent.

- Pick the agent, the model and the thinking effort per conversation, and change the lead agent in the middle of one.
- Up to 10 conversations stay open as tabs and keep running in the background.
- The send key turns into a stop key while the agent works. Stopping also stops its sub-agents and background commands.
- Drop or paste files and screenshots. Drafts are kept when you switch tabs.
- A task with three or more steps shows a live checklist. Tool calls are folded into "view steps", so the answer stays readable.

### Projects and shared memory

A project is a working folder plus a memory of its own.

- Conversations are grouped by project instead of one long list.
- A background worker archives each conversation, then distils it into entries: facts, decisions, preferences, open tasks.
- The first message of a conversation carries the project notes and the most relevant memories; agents fetch more with memory tools (`memory_search`, `memory_browse`, `memory_remember` and others).
- Search combines keywords with local vector search. Without the optional embedding model it falls back to full-text search.
- A project can be marked private, so its memory is not searched from other projects.
- A map of every module (what it holds and how to look inside) rides along with each conversation, so agents look things up instead of guessing.

### Conversation archive

Every conversation, tool messages included, is stored as model-neutral JSON. Changing the agent or the model, or deleting a chat in the interface, does not remove what was archived. Agents can search what was said and read the messages around a hit.

### Teams and group chats

- Create a project with two or more members and it becomes a team: the leader breaks the task down and hands parts to the others.
- Click "add member" in any conversation and it becomes a group chat with one shared record. Address a member by name, and change the leader at any time.
- Members can be different agents, or further accounts of the same agent.

### Task follow-up

Workbarn keeps one task record per conversation and reads a hidden status line at the end of each answer: done, waiting for you, waiting for a restart, or waiting some minutes for a build.

- An answer without a status line counts as unfinished and is continued automatically, up to 10 times in a row.
- After a restart, open tasks pick up where they stopped.
- You get a Windows notification when a task finishes or needs an answer.

### Scheduled tasks

Give an agent an instruction and a schedule. At the set time it opens a conversation in the chosen project and does the work. Each job has a detail page and a run history.

### Built-in browser

A browser that agents use as data, not as pictures.

- Agents read a page as Markdown, find elements by text or role, click, type and fill forms, and read the JSON a page loaded, through `browser_*` tools.
- Each conversation has its own tabs. They keep working when the browser panel is closed.
- Sign-in pages, captchas and two-factor prompts are handed to you; the agent continues afterwards.
- A password vault lets an agent sign in with a login you saved without ever seeing the password.
- The panel can sit beside the conversation or open as its own window.

### Messages

One page for your mailboxes and chats (Gmail, Outlook, Teams chats, WhatsApp).

- Read, reply, save drafts, mark as read, archive and delete.
- A message assistant works across the whole list; each mail or chat has its own AI side panel.
- New messages are checked in the background and announced with a Windows notification.
- Sending always goes through you: `mail-guard` sits in front of the mail connection and shows a confirmation dialog before anything leaves.

The connections are optional programs in [`connectors/`](connectors/README.md). You sign in with your own accounts; nothing about them is part of this repository.

### App library

Register a local web app (its address and source folder, optionally a start command) and open it inside the Workbarn window. Each app has a project conversation beside it, so the agent that maintains the app sits next to the app.

### MCP connections

- A card library for MCP servers under Settings.
- The MCP hub starts each server once and shares it between all conversations over local HTTP, so a new conversation does not wait for servers to start.
- Choose which connections every conversation carries.

### Voice input

A microphone in the chat box (or `Ctrl+M`). Speech is recognised on your computer and the text is placed in the input box, never sent by itself.

- Models: Qwen3-ASR or Whisper, loaded shortly after start so the first sentence does not wait.
- A vocabulary list corrects product names and other proper nouns.
- Needs Python 3.10 to 3.12; Workbarn creates the environment and downloads the model when you choose to install it.

### Accounts, models and usage

- Sign in to several accounts of the same CLI. When one runs out of quota, the conversation continues on the next.
- A usage page shows the signed-in accounts and their limits.
- CLI updates are checked daily, and the list of available models is kept in step.
- Smart allocation picks a model and an effort for team members, sub-agents and background jobs by difficulty.

### Fleet: remote IT support

Workbarn is the mother ship; other Windows PCs run a small agent, the sub-ship ([`fleet/`](fleet/README.md)).

- Look at system information, list and read files, scan and clean disks, run commands, transfer files in both directions.
- See and operate a user's screen with their knowledge, run something as the signed-in user, or drive a clean browser on the remote PC.
- Every operation has a tier from 0 to 3: read-only runs by itself, tier 1 asks you once, tier 2 asks twice and makes you type the computer's name, tier 3 is refused.
- Connections use TLS with a pinned certificate and can travel over Tailscale. Every request is written to an audit log.

### Desk assistant

A small always-on-top ball on your desktop. Its badge counts reminders and conversations waiting for you; open it for conversation status, messages, apps, scheduled jobs and usage, or type an instruction straight into it. It can be switched off in Settings.

### Background activity

A button beside the tabs shows how many conversations are busy. Open it to see which are answering, which wait for your confirmation, and which sub-agents or background commands are running and for how long.

### File preview

The project file tree, links to local files in messages and attachment cards all open in one preview panel. Markdown is shown formatted, as source, or side by side.

### Code rules and the coding skill

A switch per project. When it is on, conversations in that project carry your coding rules and a `coding` skill. A read-only reviewer distils general lessons from work that was shown to be right and adds them to the skill.

### Self-improvement workbench

Change Workbarn from inside Workbarn.

```text
[edit the source in a conversation] -> [build a candidate] -> [tests + packaged app + real replies]
        -> [integrity check] -> [back up data] -> [switch version] -> [restart]  (roll back on failure)
```

- Each change has a checkpoint you can return to.
- A running release is never overwritten: a build goes into a new folder under `releases\`, and a pointer file decides which one starts.
- Weekly maintenance looks for stale rules, noisy logs and upstream updates, and lists what it found for you to decide.

### Stability guards

- If the interface stops answering, Workbarn records what every process was doing and offers to reload the interface without touching running conversations.
- Closing the main window asks first, and a close request from another program is refused unless it comes from the installer.

## How it fits together

```mermaid
flowchart LR
  subgraph Desktop["Workbarn desktop app (Electron + React)"]
    UI["Interface\nconversations, projects, messages, fleet, settings"]
    Main["Main process\nmemory, browser, MCP hub, fleet server, task follow-up"]
  end
  Core["workbarncore.exe (Rust)\nsessions, teams, schedule, database"]
  CLIs["Your agent CLIs\nClaude Code, Codex, Antigravity, other ACP agents"]
  Workers["Background workers (Node.js)\narchive, memory extraction, updates"]
  Conn["Connectors\nGmail, WhatsApp, mail-guard, embeddings"]
  Ships["Sub-ships\nfleet-agent.exe on other PCs"]
  Data[("data/ on your disk\nconversations, memory, settings")]

  UI <--> Main
  Main <--> Core
  Core <--> CLIs
  Main <--> Workers
  Main <--> Conn
  Main <-- "TLS" --> Ships
  Core --- Data
  Workers --- Data
```

- The **desktop app** is the window and the services behind it.
- The **backend** (`core/`, Rust) runs the agent sessions, teams and scheduled jobs and owns the conversation database.
- The **agent CLIs** are the ones installed on your computer. Workbarn starts them and talks to them; it does not replace their sign-in.
- **Workers** do the slow work off the interface: archiving, memory extraction, update checks.
- **Connectors** and **sub-ships** are optional.

## Status and limits

Workbarn is an early version (0.3.0).

- It runs on Windows 10 and 11 (x64) only.
- There is no installer and no prebuilt download yet. You build it from source, as described below.
- Mail, WhatsApp, semantic memory search, voice input and the fleet each need an extra setup step ([Optional components](#optional-components)).
- Adding a mailbox is not yet a guided flow in the interface.
- Expect rough edges and changes between versions.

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

More detail, including development mode and how to install a new build over a running one, is in [docs/contributing/development.md](docs/contributing/development.md).

## Optional components

None of these is needed for conversations, projects, teams, scheduled tasks, the browser or the app library.

| Component         | What it adds                                                                                               | How to set it up                                                                                                                                                                   |
| ----------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connectors        | Gmail, WhatsApp, the confirmation dialog in front of mail, and local embeddings for semantic memory search | `powershell -ExecutionPolicy Bypass -File scripts\workbarn\Setup-Connectors.ps1 -Model`, then add the connection under Settings. See [connectors/README.md](connectors/README.md). |
| Outlook and Teams | Work or personal Microsoft 365 mail and Teams chats                                                        | Add `@softeria/ms-365-mcp-server` as an MCP connection, wrapped by `mail-guard`.                                                                                                   |
| Voice input       | Local speech recognition                                                                                   | Needs Python 3.10 to 3.12. Choose "install" on the voice settings page; Workbarn creates the environment and downloads the model.                                                  |
| Fleet sub-ship    | Remote IT support for other PCs                                                                            | Build `fleet\agent` with `cargo build --release` and tell Workbarn where the result is. See [fleet/README.md](fleet/README.md).                                                    |

Read the notes in [connectors/README.md](connectors/README.md) before you connect WhatsApp: it uses an unofficial interface.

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

| Path                      | Contents                                                             |
| ------------------------- | -------------------------------------------------------------------- |
| `packages/desktop`        | The desktop app (Electron main process, preload, React renderer)     |
| `packages/web-host`       | Serves the interface to a browser (WebUI)                            |
| `packages/web-cli`        | Command-line entry for the WebUI                                     |
| `packages/shared-scripts` | Build helpers shared between packages                                |
| `core/`                   | The Rust backend, a cargo workspace that produces `workbarncore.exe` |
| `connectors/`             | Optional Gmail, WhatsApp, mail-guard and embedding programs          |
| `fleet/`                  | The sub-ship agent (Rust) and the fleet protocol documents           |
| `scripts/workbarn/`       | Build, install and start scripts                                     |
| `scripts/`                | Other build and development scripts ([index](scripts/README.md))     |
| `tools/rebrand/`          | Renames legacy identifiers after upstream code is merged             |
| `tools/brand/`            | Generates the icons and logo                                         |
| `tests/`                  | Unit, integration and end-to-end tests                               |
| `docs/`                   | Guides and contributor documentation ([index](docs/README.md))       |

These folders are created while building and running. Git ignores them:

| Path                              | Contents                                              |
| --------------------------------- | ----------------------------------------------------- |
| `data/`                           | Your data                                             |
| `releases/`                       | Built versions of the app                             |
| `runtime/`                        | Node.js and scripts for the background workers        |
| `resources/bundled-workbarncore/` | The backend binary and Node.js that ship with the app |
| `.build-cache/`                   | Build caches and temporary files                      |
| `reports/`                        | Output of validation runs                             |

## Roadmap

- **An architecture of our own.** The parts derived from upstream projects are being rewritten module by module to our own design: a Rust backend that holds only what Workbarn uses, and a lighter desktop shell. Each module is validated before it replaces the old one.
- **An installer**, so that building from source is no longer the only way in.
- **Guided setup** for agents, accounts and mailboxes, with credentials kept in one vault.
- **Extensions**: package an app, a connection, a skill or an agent so others can install it.

## Questions

**Does Workbarn include a model or an API key?**
No. It runs the agent CLIs you installed, with the sign-ins and subscriptions you already have.

**Does my data leave my computer?**
Not through Workbarn. The agent CLIs send your prompts to their providers, as they do in a terminal. See [Where your data lives](#where-your-data-lives).

**Can I use only one agent?**
Yes. One signed-in CLI is enough. Teams and switching between agents need more than one.

**Does it run on macOS or Linux?**
Not yet. The build scripts, the fleet agent and several features are Windows-only today.

**Why build from source?**
An installer is on the roadmap. Until it has been tested properly, the build scripts are the supported path.

## Contributing

Issues and pull requests are welcome at <https://github.com/maxiaotian520/workbarn>. Read [CONTRIBUTING.md](CONTRIBUTING.md) first ([中文](CONTRIBUTING.zh.md)). Code conventions are in [AGENTS.md](AGENTS.md).

## License and origins

Workbarn is released under the [MIT License](LICENSE).

It includes code derived from two upstream projects. That code stays under the [Apache License 2.0](LICENSES/Apache-2.0.txt):

- The desktop interface is derived from AionUi v2.2.2: <https://github.com/iOfficeAI/AionUi>
- The backend in `core/` is derived from AionCore v0.2.2: <https://github.com/iOfficeAI/AionCore>

Files that carry the upstream copyright header are derived from those projects and have been modified by the Workbarn authors. The same applies to the Rust sources under `core/`. Files without an upstream header were written for Workbarn and are under the MIT License. [NOTICE](NOTICE) has the details. If you redistribute Workbarn, keep `NOTICE`, `LICENSE` and `LICENSES/Apache-2.0.txt`.

Workbarn is an independent project. It is not affiliated with, sponsored by or endorsed by the upstream authors. Thanks to them for the work Workbarn builds on.
