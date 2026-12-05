# Workbarn Fleet agent

The fleet module is Workbarn's remote IT support: the desktop app is the **host** ("mother ship", code in
`packages/desktop/src/process/services/workbarn/fleet/`), and every other PC runs the small **agent**
("sub-ship", `fleet-agent.exe`) built from this folder.

The agent only opens the road. It dials out to the host, keeps the link alive, reports basic machine status,
and carries out a short list of primitive actions (read, list, write, run a command, ...). It holds no repair
logic of its own; what to do is decided on the host, and every action that changes something needs the
operator's approval.

## Layout

| Path         | What it is                                                                                   |
| ------------ | -------------------------------------------------------------------------------------------- |
| `agent/`     | Rust source of `fleet-agent.exe` (one binary: installer, Windows service, tray, desk helper)  |
| `protocol/`  | The contract both sides follow: `rules.md`, `messages.md`, `tiers.json` and shared examples   |
| `docs/`      | `security.md` — the safety model and the notices shown to employees                           |
| `installer/` | How the host turns the agent into an installer, plus an example config                        |
| `tray/`      | Notes on the tray mode (`fleet-agent.exe --tray`)                                             |

The protocol and design documents are written in Chinese.

## Build

The agent is Windows-only (it uses the Windows service and Win32 APIs).

Requirements: a stable Rust toolchain for the `x86_64-pc-windows-msvc` target (install with
[rustup](https://rustup.rs)) and the Visual Studio C++ build tools.

```powershell
cd fleet\agent
cargo build --release      # -> target\release\fleet-agent.exe
cargo test                 # unit tests; they also check the shared examples in ..\protocol
```

`fleet-agent.exe --version` prints the version and `--help` lists the modes.

## How the host finds the agent

`fleet-agent.exe` does not ship with the app. The host looks for it in this order:

1. the file named by the `WORKBARN_FLEET_AGENT_EXE` environment variable;
2. `components\fleet-agent.exe` inside the host's fleet data folder.

When it is missing, the "generate installer" step reports the `components` folder to drop it into. The
optional Tailscale installer is found the same way: `WORKBARN_FLEET_TAILSCALE_MSI`, or
`components\tailscale.msi` (download it from Tailscale; it is not part of this repository).

The host then appends its own settings (addresses, certificate fingerprint, public key, a one-time enrollment
code) to a copy of the exe, so the result is a single self-configured installer. See `installer/README.md`.

## Protocol

- `protocol/rules.md` — what the agent may do, tier by tier, and the forbidden list.
- `protocol/messages.md` — message envelope, operation kinds, parameters and limits.
- `protocol/tiers.json` — the machine-readable tier table. The agent compiles it in; the host keeps a copy in
  `packages/desktop/src/process/services/workbarn/fleet/tierRules.json`.
- `protocol/tier-examples.json`, `protocol/protect-examples.json` — examples both sides must judge the same way.

To make the host's unit tests also check that its copies match these originals, set
`WORKBARN_FLEET_PROTOCOL_DIR` to this `protocol` folder before running them.

## Security model

The agent connects out to the host over TLS and accepts only the host certificate whose SHA-256 fingerprint
was written into its installer; it opens no inbound port to the network. Every operation gets a tier, judged
independently by the host and by the agent from the same table:

| Tier | Meaning                                                    | How it is released                                         |
| ---- | ---------------------------------------------------------- | ---------------------------------------------------------- |
| 0    | Look, search, read ordinary files, create in normal places | Automatic, logged                                          |
| 1    | A change that can be fully undone                          | The operator confirms once on the host                     |
| 2    | Cannot be fully undone, or has a wide effect               | Two-step confirmation, typing the computer's name          |
| 3    | Forbidden list                                             | Refused by both sides, even if someone approves it         |

An approval is an Ed25519-signed token bound to one device and one operation, valid for five minutes and
usable once; the agent refuses a token whose tier is lower than the tier it worked out itself. Files are
backed up or moved to a quarantine before they are changed or deleted, and both sides keep an audit log.
Details and known limits are in `docs/security.md` and `protocol/rules.md`.
