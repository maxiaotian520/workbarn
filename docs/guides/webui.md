# WebUI

The WebUI serves the Workbarn interface to a web browser. There are two ways to start it.

| Way                             | Data it uses                          | Use it for                                         |
| ------------------------------- | ------------------------------------- | -------------------------------------------------- |
| From the desktop app            | The same data as the desktop app      | Reaching your running Workbarn from another device |
| `bun run webui` from a checkout | Its own folder, separate from the app | Working on the interface without Electron          |

There is no installer or standalone WebUI download. Both ways need a build from source; see [the development guide](../contributing/development.md).

## From the desktop app

1. Open **Settings → Remote**.
2. Turn on WebUI.
3. Copy the access URL and open it in a browser.

The desktop app serves the page itself and uses the backend it is already running, so the browser shows the same conversations and settings. The default port is 25808.

## From a checkout

```powershell
bun run webui
```

This runs `scripts/webui.ts`, which:

1. runs `bun run package` to rebuild the interface into `out/renderer` (skip with `--no-build`);
2. starts the backend and a web server on `127.0.0.1`;
3. prints the local URL, and on the first start the admin user name and an initial password;
4. opens the URL in your browser.

It needs a backend binary. It uses the file named by `WORKBARN_BACKEND_BIN`, then `resources\bundled-workbarncore\win32-x64\workbarncore.exe`, then `workbarncore.exe` on `PATH`. The second location exists after one run of `Build-Platform.ps1`.

This instance is separate from the desktop app. It keeps its database and logs in `%USERPROFILE%\.workbarn-web-dev` and does not see the desktop app's conversations.

### Package scripts

| Command                     | Port  | Notes                                                               |
| --------------------------- | ----- | ------------------------------------------------------------------- |
| `bun run webui`             | 25809 | Local access only                                                   |
| `bun run webui:remote`      | 25809 | Also reachable from other devices on your network                   |
| `bun run webui:prod`        | 25808 | `NODE_ENV=production`; data folder is `%USERPROFILE%\.workbarn-web` |
| `bun run webui:prod:remote` | 25808 | Production mode with network access                                 |

### Options

Pass options after the script name, for example `bun run webui --port 8080 --no-open`.

| Option                | Environment variable                                 | Meaning                                                                      |
| --------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------- |
| `--port <n>`          | `WORKBARN_PORT`                                      | Port to listen on                                                            |
| `--remote`            | `WORKBARN_ALLOW_REMOTE=1` or `WORKBARN_HOST=0.0.0.0` | Accept connections from other devices                                        |
| `--data-dir <path>`   | `WORKBARN_DATA_DIR`                                  | Folder for the database and logs                                             |
| `--no-build`          | `WORKBARN_NO_BUILD=1`                                | Do not rebuild the interface first                                           |
| `--open`, `--no-open` | `WORKBARN_OPEN_BROWSER=1` or `0`                     | Open the browser, or do not. By default it opens unless remote access is on. |
|                       | `WORKBARN_BACKEND_BIN`                               | Full path of the backend binary                                              |
|                       | `WORKBARN_LOG_DIR`                                   | Folder for logs. Default: `logs` inside the data folder.                     |
|                       | `WORKBARN_STATIC_DIR`                                | Serve a prebuilt interface from this folder instead of `out/renderer`        |

A command-line option wins over its environment variable.

## Remote access

With remote access on, the WebUI listens on all network interfaces and prints a network URL next to the local one. Anyone who can reach that address gets the login page.

- Use it only on a network you trust.
- Change the initial password after the first login.
- If Windows Firewall blocks the port, allow it for private networks only.

## Reset the admin password

```powershell
bun run resetpass
```

This generates a new random password for the WebUI started from a checkout and prints it. It works whether that WebUI is running or not. Use the same `--data-dir`, `--port` and `NODE_ENV` you start the WebUI with, so it targets the same database.

## Troubleshooting

- **`Cannot find "workbarncore.exe"`.** Build once with `Build-Platform.ps1`, or set `WORKBARN_BACKEND_BIN`.
- **`Renderer assets not found`.** You passed `--no-build` before the interface was ever built. Run `bun run package` or drop the option.
- **The port is in use.** Pass `--port <n>`.
- **Another device cannot connect.** Start with `--remote`, use the network URL that is printed, and check the firewall.
