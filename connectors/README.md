# Connectors

Small programs Workbarn starts next to the app. Each one is optional. Their sources live here; `scripts\workbarn\Setup-Connectors.ps1` copies them to `runtime\<name>\` (where the app looks for them) and installs their dependencies.

| Folder          | What it does                                                                                                                                                                                                                       | Dependencies                                                    |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `mail-guard`    | Sits in front of a mail connection: an allow-list of tools, and a Windows confirmation dialog before anything is sent.                                                                                                             | none                                                            |
| `gmail-mcp`     | Gmail connection as an MCP server. Uses the Gmail API with a sign-in on your own computer; the refresh token is kept in Windows Credential Manager.                                                                                | `@modelcontextprotocol/sdk`, `keytar`, `zod`                    |
| `whatsapp-mcp`  | WhatsApp connection as an MCP server, through a linked device.                                                                                                                                                                     | `baileys`, `pino`, `qrcode`, `zod`, `@modelcontextprotocol/sdk` |
| `memory-engine` | Turns text into vectors on your computer, for semantic search in project memory.                                                                                                                                                   | `@huggingface/transformers` and one model file (about 135 MB)   |
| `paseo`         | Shows Workbarn as an agent in [Paseo](https://paseo.sh), so its phone app can follow and direct conversations. Off until `data\platform\paseo-bridge.json` holds `{"enabled":true}`; Paseo starts it from here, nothing is copied. | none                                                            |

## Install

```powershell
# everything, including the embedding model
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Setup-Connectors.ps1 -Model

# or only some of them
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Setup-Connectors.ps1 -Only mail-guard,gmail-mcp
```

`gmail-mcp` and `whatsapp-mcp` load `..\mail-guard\confirm.mjs` and `sendFile.mjs`, so install `mail-guard` with them.

## Things to know before you use them

- **Your accounts stay yours.** No account, token or message is part of this repository. Sign-in data is written under `data\` on your computer and to Windows Credential Manager.
- **Gmail needs your own Google OAuth client.** Create a desktop OAuth client in Google Cloud, enable the Gmail API, and point the connection at the downloaded client file.
- **WhatsApp uses an unofficial interface.** `baileys` talks to WhatsApp the way WhatsApp Web does. This is not an official API; using it may break WhatsApp's terms, and an account can be restricted. Decide for yourself whether to connect one.
- **Licences of dependencies.** The sources in this folder are MIT. `baileys` (MIT) depends on `libsignal`, which is GPL-3.0. It is installed on your computer by `npm` and is not shipped in this repository. Anyone who redistributes an installed copy has to follow that licence for that part.
- **Attachments go by file path.** Outlook drafts take files up to 150 MB through `attach-file-to-draft`; Gmail drafts take up to 25 MB through `attachments` of `gmail_create_draft`. Files outside the usual folders (see `mail-guard\sendFile.mjs`) first need your approval, sign-in and key files are refused, and the send dialog lists the attachments.
- **Sending without a dialog** is off unless you write a rule yourself in `data\platform\gmail-auto-send-rules.json`. A rule covers mail to the account's own address, or to exactly the addresses you list in it. See the top of `gmail-mcp\autosend.mjs`.

## Self-tests

```powershell
node connectors\gmail-mcp\selftest.mjs
node connectors\mail-guard\selftest.mjs
```

Both run without a network connection and without a mailbox.
