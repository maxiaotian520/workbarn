# Workbarn features

[简体中文](features.zh-CN.md) · [Back to README](../../README.md)

## Conversations

One chat box for every agent.

- Pick the agent, the model and the thinking effort per conversation, and change the lead agent in the middle of one.
- Up to 10 conversations stay open as tabs and keep running in the background.
- The send key turns into a stop key while the agent works. Stopping also stops its sub-agents and background commands.
- Drop or paste files and screenshots. Drafts are kept when you switch tabs.
- A task with three or more steps shows a live checklist. Tool calls are folded into "view steps", so the answer stays readable.

## Projects and shared memory

A project is a working folder plus a memory of its own.

- Conversations are grouped by project instead of one long list.
- A background worker archives each conversation, then distils it into entries: facts, decisions, preferences, open tasks.
- The first message of a conversation carries the project notes and the most relevant memories; agents fetch more with memory tools (`memory_search`, `memory_browse`, `memory_remember` and others).
- Search combines keywords with local vector search. Without the optional embedding model it falls back to full-text search.
- A project can be marked private, so its memory is not searched from other projects.
- A map of every module (what it holds and how to look inside) rides along with each conversation, so agents look things up instead of guessing.

## Conversation archive

Every conversation, tool messages included, is stored as model-neutral JSON. Changing the agent or the model, or deleting a chat in the interface, does not remove what was archived. Agents can search what was said and read the messages around a hit.

## Teams and group chats

- Create a project with two or more members and it becomes a team: the leader breaks the task down and hands parts to the others.
- Click "add member" in any conversation and it becomes a group chat with one shared record. Address a member by name, and change the leader at any time.
- Members can be different agents, or further accounts of the same agent.

## Auto mode and background workers

Turn on **Auto** in a conversation to let Workbarn select an agent, model and thinking effort. Auto and teams serve different needs: teams let you choose the members; Auto chooses how to allocate work from the accounts and models available to it.

- Independent tasks can be delegated to Claude Code and Codex background workers. Other compatible agents can be used in ordinary conversations; they are not all Auto worker backends.
- Worker cards show progress, results and changes. Work is queued according to dependencies, available resources and account quota.
- Code tasks use separate Git worktrees. Before merging, Workbarn runs the project tests or checks it detects; risk rules can require cross-brand review or your explicit approval, including when tests are unavailable.
- The lead agent can change during a conversation, with context passed to its successor. This handoff is a summary, not a transfer of the old agent's full internal state.
- Results still need review. Auto does not guarantee correct code or successful deployment.

**Example instruction:** “Find why this import fails. Delegate an independent investigation, fix the cause, and review the diff before merging.”

## Task follow-up

Workbarn keeps one task record per conversation and reads a hidden status line at the end of each answer: done, waiting for you, waiting for a restart, or waiting some minutes for a build.

- An answer without a status line counts as unfinished and is continued automatically, up to 10 times in a row.
- After a restart, open tasks pick up where they stopped.
- You get a Windows notification when a task finishes or needs an answer.

## Scheduled tasks

Give an agent an instruction and a schedule. At the set time it opens a conversation in the chosen project and does the work. Each job has a detail page and a run history.

## Built-in browser

A browser that agents use as data, not as pictures.

- Agents read a page as Markdown, find elements by text or role, click, type and fill forms, and read the JSON a page loaded, through `browser_*` tools.
- Each conversation has its own tabs. They keep working when the browser panel is closed.
- Sign-in pages, captchas and two-factor prompts are handed to you; the agent continues afterwards.
- A password vault lets an agent sign in with a login you saved without ever seeing the password.
- The panel can sit beside the conversation or open as its own window.

## Messages

One page for your mailboxes and chats (Gmail, Outlook, Teams chats, WhatsApp).

- Read, reply, save drafts, mark as read, archive and delete.
- A message assistant works across the whole list; each mail or chat has its own AI side panel.
- New messages are checked in the background and announced with a Windows notification.
- Sending always goes through you: `mail-guard` sits in front of the mail connection and shows a confirmation dialog before anything leaves.

The connections are optional programs in [`connectors/`](../../connectors/README.md). You sign in with your own accounts; nothing about them is part of this repository.

## App library

Register a local web app (its address and source folder, optionally a start command) and open it inside the Workbarn window. Each app has a project conversation beside it, so the agent that maintains the app sits next to the app.

To build your own tool:

1. Open a project folder and ask a coding agent to create a local web app, such as a report viewer or an operations dashboard.
2. Test it locally, then register its address, source folder and any start command in the App library.
3. Open the app, use it, and request changes in the adjacent project conversation. Check the result before relying on it.

The agent writes the code using its development tools. Workbarn provides the app view and project context; dependencies, servers and deployment remain part of your app's setup. Your own apps and business data are not bundled in this repository.

## MCP connections

- A card library for MCP servers under Settings.
- The MCP hub starts each server once and shares it between all conversations over local HTTP, so a new conversation does not wait for servers to start.
- Choose which connections every conversation carries.

## Voice input

A microphone in the chat box (or `Ctrl+M`). Speech is recognised on your computer and the text is placed in the input box, never sent by itself.

- Models: Qwen3-ASR or Whisper, loaded shortly after start so the first sentence does not wait.
- A vocabulary list corrects product names and other proper nouns.
- Needs Python 3.10 to 3.12; Workbarn creates the environment and downloads the model when you choose to install it.

## Accounts, models and usage

- Sign in to several accounts of the same CLI. When one runs out of quota, the conversation continues on the next.
- A usage page shows the signed-in accounts and their limits.
- CLI updates are checked daily, and the list of available models is kept in step.
- Smart allocation picks a model and an effort for team members, sub-agents and background jobs by difficulty.

## Fleet: remote IT support

Workbarn is the mother ship; other Windows PCs run a small agent, the sub-ship ([`fleet/`](../../fleet/README.md)).

This can support IT and forward-deployed engineering workflows: gather evidence from a user's machine, diagnose a problem, transfer a tool or configuration, and check the result with the user. It provides remote operations, not a ready-made enterprise deployment or ticketing system. Build the Fleet agent separately and enroll each device before using it.

- Look at system information, list and read files, scan and clean disks, run commands, transfer files in both directions.
- See and operate a user's screen with their knowledge, run something as the signed-in user, or drive a clean browser on the remote PC.
- Every operation has a tier from 0 to 3: tier 0 covers low-risk operations (including reading and some ordinary file creation) and runs automatically; tier 1 asks you once, tier 2 asks twice and makes you type the computer's name, tier 3 is refused.
- Connections use TLS with a pinned certificate and can travel over Tailscale. Every request is written to an audit log.

## Desk assistant

A small always-on-top ball on your desktop. Its badge counts reminders and conversations waiting for you; open it for conversation status, messages, apps, scheduled jobs and usage, or type an instruction straight into it. It can be switched off in Settings.

Enable it under **Settings → System** in the desktop app. For example, leave the main window while an agent works, notice that it needs your answer, and open its conversation from the assistant. This feature needs the Windows desktop app; the browser-only WebUI has no desktop ball.

## Background activity

A button beside the tabs shows how many conversations are busy. Open it to see which are answering, which wait for your confirmation, and which sub-agents or background commands are running and for how long.

## File preview

The project file tree, links to local files in messages and attachment cards all open in one preview panel. Markdown is shown formatted, as source, or side by side.

## Code rules and the coding skill

A switch per project. When it is on, conversations in that project carry your coding rules and a `coding` skill. A read-only reviewer distils general lessons from work that was shown to be right and adds them to the skill.

## Self-improvement workbench

Change Workbarn from inside Workbarn.

```text
[edit the source in a conversation] -> [build a candidate] -> [tests + packaged app + real replies]
        -> [integrity check] -> [back up data] -> [switch version] -> [restart]  (roll back on failure)
```

- Each change has a checkpoint you can return to.
- A running release is never overwritten: a build goes into a new folder under `releases\`, and a pointer file decides which one starts.
- Weekly maintenance looks for stale rules, noisy logs and upstream updates, and lists what it found for you to decide.

## Stability guards

- If the interface stops answering, Workbarn records what every process was doing and offers to reload the interface without touching running conversations.
- Closing the main window asks first, and a close request from another program is refused unless it comes from the installer.
