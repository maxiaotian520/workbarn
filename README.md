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

**An AI workbench that runs on your own computer.** Put the Claude Code, Codex and Antigravity you are already signed in to into one window, and let them share projects, memory and tools.

No sign-up, no server. Your data stays on your disk.

<p align="center"><img src="docs/images/en-US/home.png" alt="Workbarn home: choose an agent, choose a project, start a task" width="860"></p>

## What it does

| Feature              | In one line                                                                  |
| -------------------- | ---------------------------------------------------------------------------- |
| **Any agent**        | Switch agent, model and thinking effort in the middle of a conversation      |
| **Project memory**   | Conversations are archived and distilled; the next agent knows what was done |
| **Teams**            | Several agents work together; a leader splits the task between them          |
| **Task follow-up**   | Unfinished work continues by itself, resumes after a restart, then notifies  |
| **Scheduled tasks**  | Run an instruction in a new conversation at the time you set                 |
| **Built-in browser** | Agents read, click and fill pages as data; you handle sign-ins and captchas  |
| **Messages**         | Mail, Teams and WhatsApp in one place; nothing is sent without your OK       |
| **MCP connections**  | Each server starts once and every conversation shares it                     |
| **Voice input**      | Speech is recognised on your computer, never uploaded                        |
| **Fleet**            | Remote IT support for your other Windows PCs, with approval levels           |
| **Self-improvement** | Ask an agent to change Workbarn itself, with a way back if it fails          |

Details for each one: [Feature guide](docs/guides/features.md).

## How it fits together

<p align="center"><img src="docs/images/architecture.svg" alt="How Workbarn fits together: desktop app, Rust backend, your agent CLIs, and the optional connectors and fleet ships" width="860"></p>

Workbarn starts and coordinates the agent CLIs on your computer. It does not sign in for them, and nothing passes through a server in between.

## Screenshots

<!-- screenshots:start -->
<table>
  <tr>
    <td width="50%" align="center"><img src="docs/images/en-US/inbox.png" alt="Messages"><br><sub>Messages: mail and chats together, drafted by the assistant, confirmed by you</sub></td>
    <td width="50%" align="center"><img src="docs/images/en-US/improve.png" alt="Self-improvement"><br><sub>Self-improvement: a checkpoint before every change</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/images/en-US/fleet.png" alt="Fleet"><br><sub>Fleet: look after the PCs on your network</sub></td>
    <td width="50%" align="center"><img src="docs/images/en-US/mcp.png" alt="MCP connections"><br><sub>MCP connections, shared by every agent</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/images/en-US/agents.png" alt="Agents"><br><sub>Agents found on this computer</sub></td>
    <td width="50%" align="center"><img src="docs/images/en-US/scheduled.png" alt="Scheduled tasks"><br><sub>Scheduled tasks</sub></td>
  </tr>
</table>
<!-- screenshots:end -->

## Quick start

You need Windows 10/11 x64, [Git](https://git-scm.com/), [Bun](https://bun.sh) 1.3+, [Node.js](https://nodejs.org) 22 or 24, [Rust](https://rustup.rs) (MSVC toolchain and VS C++ Build Tools), and at least one signed-in agent CLI.

```powershell
git clone https://github.com/maxiaotian520/workbarn.git
cd workbarn
bun install
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Build-Platform.ps1 -SkipLiveValidation
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Start-Platform.ps1
```

Build options, optional components (mail, voice, fleet) and the folder layout: [Build, run and data](docs/guides/build.md).

## Data and privacy

- Conversations, memory and settings live in the repository's `data/` folder, which git ignores.
- Workbarn itself uploads nothing. Crash reporting is off by default.
- What goes online: the agent CLIs talking to their providers (as in a terminal), the mailboxes and MCP servers you add, the fleet ships you enrol, and update checks.

## Status and plans

- Early version 0.3. Windows only, built from source for now.
- Planned: an installer, adding accounts and mailboxes from the interface, installable extensions.
- The code derived from upstream projects is being rewritten independently, module by module. [NOTICE](NOTICE) shows the progress.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first. Code conventions are in [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE).

Part of the code is derived from [AionUi](https://github.com/iOfficeAI/AionUi) v2.2.2 and [AionCore](https://github.com/iOfficeAI/AionCore) v0.2.2 and stays under the [Apache License 2.0](LICENSES/Apache-2.0.txt). Modules that have been rewritten are no longer part of it. [NOTICE](NOTICE) says which files are which. If you redistribute Workbarn, keep `NOTICE`, `LICENSE` and `LICENSES/Apache-2.0.txt`.

Workbarn is an independent project, not affiliated with, sponsored by or endorsed by the upstream authors. Thanks to them for their work.
