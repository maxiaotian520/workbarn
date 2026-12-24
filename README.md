<p align="center">
  <img src="docs/images/banner.svg" alt="Workbarn: one desktop workbench for the AI agents you already use" width="860">
</p>

<p align="center">
  <b>English</b> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-0A72B5">
  <img alt="Platform: Windows 10 and 11" src="https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-131D27">
  <img alt="Status: early version" src="https://img.shields.io/badge/status-early%20version%200.3-20303F">
</p>

# Workbarn

**Your AI team, project memory and everyday tools — together on your Windows desktop.**

Workbarn brings Claude Code, Codex, Antigravity and other compatible agent CLIs into one workspace. Delegate work in **Auto mode**, keep context across conversations, **build your own apps**, and support remote PCs with **Fleet**. A **desktop assistant** keeps tasks and reminders within reach while you work elsewhere.

No Workbarn account or hosted Workbarn service is required. Conversations and memory are stored locally; connected AI providers and tools still receive the data needed for the tasks you give them. Bring your own agent accounts; their usage limits and charges apply.

**Explore:** [Auto](#auto-let-the-agents-share-the-work) · [Memory](#memory-pick-up-where-you-left-off) · [Build apps](#apps-build-the-tool-you-wish-you-had) · [Fleet for IT / FDE](#fleet-bring-ai-to-remote-it-support) · [Desktop assistant](#desktop-assistant-stay-close-to-your-work) · [Quick start](#quick-start)

<p align="center"><img src="docs/images/en-US/home.png" alt="Workbarn home: choose an agent, choose a project, start a task" width="860"></p>

## What makes Workbarn useful

### Auto: let the agents share the work

Describe the outcome, then let Auto choose an agent, model and thinking effort for the task. Independent parts can go to background Claude Code and Codex workers; code workers use separate Git worktrees so their edits stay apart until merge time.

- Keep working while task cards show progress and results.
- Code merges run detected project checks; risk rules can require review or your approval.
- Switch the lead agent during a conversation, with a handoff of context.

**Try:** “Investigate this bug, fix it, and have another agent review the change.” Turn on **Auto** in the conversation. [How Auto works](docs/guides/features.md#auto-mode-and-background-workers).

### Memory: pick up where you left off

Each project has its own folder, notes and searchable conversation history. Workbarn archives conversations and extracts facts, decisions and open tasks. A new conversation — including one with a different agent — can retrieve that context instead of asking you to explain the project again.

Keyword search works locally; optional local embeddings add semantic search. Private projects are excluded from searches from other projects. [Memory and its boundaries](docs/guides/features.md#projects-and-shared-memory).

### Apps: build the tool you wish you had

Ask an agent to build a local web app, then register it in the **App library**. Open the app inside Workbarn with its project conversation alongside it: use a dashboard, spot something missing, and ask the agent to change the source beside it.

**Ideas to build:** a report viewer, an internal operations dashboard, or a small workflow tool. You supply the goal and review the result; Workbarn supplies the workspace, app view and project context. App development uses your agent's coding tools. [Register and maintain an app](docs/guides/features.md#app-library).

### Fleet: bring AI to remote IT support

For IT operators and **forward-deployed engineers (FDEs)** who help users get software working on their own machines. Workbarn is the host; enrolled Windows PCs run a small Fleet agent.

Inspect system information, read logs and files, transfer deployment files, run diagnostic commands, and start remote screen or browser assistance. Changes follow approval tiers and requests are logged. Fleet requires a separately built agent and device enrollment. [Fleet setup and security](fleet/README.md).

### Desktop assistant: stay close to your work

An always-on-top desktop ball gives you reminders, conversations waiting for an answer, task status and shortcuts to messages, apps and schedules. Open it to give an instruction without returning to the main window.

Enable it in **Settings → System → desktop assistant**. [What the assistant shows](docs/guides/features.md#desk-assistant).

## More tools in the same workspace

| Feature                  | In one line                                                                                  |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| **Any agent**            | Switch agent, model and thinking effort in the middle of a conversation                      |
| **Teams and group chat** | Choose members explicitly, share a conversation and change the leader                        |
| **Task follow-up**       | Unfinished work continues by itself, resumes after a restart, then notifies                  |
| **Scheduled tasks**      | Run an instruction in a new conversation at the time you set                                 |
| **Built-in browser**     | Agents read, click and fill pages as data; you handle sign-ins and captchas                  |
| **Messages**             | Mail, Teams and WhatsApp in one place, with guarded mail sending                             |
| **MCP connections**      | Each server starts once and every conversation shares it                                     |
| **Voice input**          | Speech is recognised on your computer, never uploaded                                        |
| **Screen ask**           | Tap Alt twice, mark part of the screen: it is copied, ready to paste; ask about it or save it to Downloads |
| **Self-improvement**     | Ask an agent to change Workbarn itself, with a way back if it fails                          |

Details for each one: [Feature guide](docs/guides/features.md).

## How it fits together

<p align="center"><img src="docs/images/architecture.svg" alt="How Workbarn fits together: desktop app, Rust backend, your agent CLIs, and the optional connectors and fleet ships" width="860"></p>

Workbarn starts and coordinates agent CLIs on your computer. The CLIs connect to their providers using your accounts; optional connectors and Fleet add access to the services and devices you configure.

## Screenshots

<!-- screenshots:start -->
<table>
  <tr>
    <td width="50%" align="center"><img src="docs/images/en-US/inbox.png" alt="Messages"><br><sub>Messages: mail and chats together, drafted by the assistant, confirmed by you</sub></td>
    <td width="50%" align="center"><img src="docs/images/en-US/improve.png" alt="Self-improvement"><br><sub>Self-improvement: a checkpoint before every change</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/images/en-US/fleet.png" alt="Fleet remote IT support device view"><br><sub>Fleet: inspect and support enrolled Windows PCs</sub></td>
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

**First session:** open a project folder, choose a signed-in agent, and give it a small task. Try Auto next, register a local app when you have one, and enable the desktop assistant if you want reminders outside the main window. Mail and Fleet need their own setup.

## Data and privacy

- Conversations, memory and settings live in the repository's `data/` folder, which git ignores.
- Local storage does not mean offline inference: agent CLIs send task context to their providers, as they do in a terminal. Crash reporting is off by default.
- Mailboxes, MCP tools, browser tasks, enrolled Fleet devices and update checks can also use the network. What they access depends on your configuration and instructions.

## Status and plans

- Early version 0.3. Windows only, built from source for now.
- Optional components have separate setup steps. This is an evolving project; see the [build guide](docs/guides/build.md) before deploying it for others.
- The code derived from upstream projects is being rewritten independently, module by module. [NOTICE](NOTICE) shows the progress.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first. Code conventions are in [AGENTS.md](AGENTS.md).

If Workbarn helps you, a GitHub star helps others find it. [Open an issue](https://github.com/maxiaotian520/workbarn/issues) to share a workflow, a reproducible bug, a feature idea or documentation feedback. Sanitize logs and screenshots before sharing.

## License

[MIT](LICENSE).

Part of the code is derived from [AionUi](https://github.com/iOfficeAI/AionUi) v2.2.2 and [AionCore](https://github.com/iOfficeAI/AionCore) v0.2.2 and stays under the [Apache License 2.0](LICENSES/Apache-2.0.txt). Modules that have been rewritten are no longer part of it. [NOTICE](NOTICE) says which files are which. If you redistribute Workbarn, keep `NOTICE`, `LICENSE` and `LICENSES/Apache-2.0.txt`.

Workbarn is an independent project, not affiliated with, sponsored by or endorsed by the upstream authors. Thanks to them for their work.
