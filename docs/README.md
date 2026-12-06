# Workbarn Docs

Start with the [README](../README.md) for what Workbarn is and how to build it. The documents here go further, and are organized by reader.

| Directory                       | For whom          | What lives here                                       |
| ------------------------------- | ----------------- | ----------------------------------------------------- |
| [`guides/`](guides)             | Users & operators | Features, building, WebUI, custom themes, CDP.        |
| [`contributing/`](contributing) | Contributors      | Dev environment setup and file-structure conventions. |
| [`theming/`](theming)           | Theme authors     | Reference of the semantic theme tokens.               |

## Documents

| Document                                                                      | Contents                                                             |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [`contributing/development.md`](contributing/development.md)                  | Build, run, development mode, checks, installing a new build         |
| [`contributing/file-structure.md`](contributing/file-structure.md)            | Where files go and how they are named                                |
| [`guides/features.md`](guides/features.md) ([中文](guides/features.zh-CN.md)) | Every feature in detail                                              |
| [`guides/build.md`](guides/build.md) ([中文](guides/build.zh-CN.md))          | Requirements, build options, optional components, data folders       |
| [`guides/webui.md`](guides/webui.md)                                          | Using the interface from a web browser                               |
| [`guides/custom-theme.md`](guides/custom-theme.md)                            | Writing a color theme                                                |
| [`guides/cdp.md`](guides/cdp.md)                                              | How agents control the built-in browser, and how to turn it off      |
| [`guides/acp-image-output.zh-CN.md`](guides/acp-image-output.zh-CN.md)        | How images returned by agent tools are stored and shown (in Chinese) |
| [`theming/tokens.md`](theming/tokens.md)                                      | The theme token reference                                            |

Code style, linting, formatting and commit rules are in [`AGENTS.md`](../AGENTS.md) at the repo root. The scripts are listed in [`scripts/README.md`](../scripts/README.md).

## Where to put new docs

| Content type                                      | Destination     |
| ------------------------------------------------- | --------------- |
| User/ops-facing how-to                            | `guides/`       |
| Contributor convention, workflow, or tooling rule | `contributing/` |
| Theme reference                                   | `theming/`      |
