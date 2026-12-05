# Agent Browser Control (CDP)

Agents operate the built-in browser through the Chrome DevTools Protocol (CDP). Workbarn does not open Chromium's application-wide remote debugging port for this. It runs a small bridge of its own:

- The bridge exposes only the built-in browser's page. The main window is never reachable through it.
- It listens on `127.0.0.1` only.
- The operating system assigns its port, so the port changes from start to start.
- A client must present a token to connect.

There is no fixed debugging port. Instructions that connect an external tool to `http://127.0.0.1:9230` do not apply to Workbarn.

## Turning it on and off

Agent browser control is on by default. With it off, agents cannot operate the built-in browser.

| Where                | How                                                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Settings             | **Settings → System**, developer settings: the CDP switch. It also shows the current port.                              |
| Config file          | `cdp.config.json` in the app profile folder (`data\desktop` for a built release): `{ "enabled": false }`                |
| Environment variable | `WORKBARN_CDP_PORT=0` or `false` turns it off. Any other non-empty value turns it on. The number is not used as a port. |

The environment variable wins over the config file. A change takes effect after Workbarn restarts.

## Where the code is

| File                                                                     | Role                                            |
| ------------------------------------------------------------------------ | ----------------------------------------------- |
| `packages/desktop/src/process/utils/configureChromium.ts`                | Reads the setting and decides whether to enable |
| `packages/desktop/src/process/resources/builtinMcp/cdpBridge.ts`         | The bridge: HTTP discovery and WebSocket server |
| `packages/desktop/src/process/resources/builtinMcp/cdpTargetProtocol.ts` | Answers the CDP `Target.*` commands locally     |
| `packages/desktop/src/process/resources/builtinMcp/browserServer.ts`     | The built-in browser MCP server that agents use |
