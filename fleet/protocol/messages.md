# 母舰 ↔ 子舰 消息格式（草案 v0.2，待审阅）

> 母舰（Workbarn，TypeScript）和子舰（Rust）都按这份约定收发消息。
> 字段名用英文，方便两边代码直接对应。

## 1. 连接方式

| 项         | 约定                                                                                      |
| ---------- | ----------------------------------------------------------------------------------------- |
| 谁连谁     | **子舰主动连母舰**；子机不开任何入站端口                                                  |
| 通道       | 加密 WebSocket（`wss://`），双向证书验证                                                  |
| 地址       | 安装包里写入母舰地址列表（IP + 机器名）；都连不上时在局域网广播寻找，只认带正确签名的回应 |
| 端口       | 母舰默认 `47800`（暂定，可改）                                                            |
| 心跳       | 每 30 秒一次；90 秒没收到就算掉线                                                         |
| 重连       | 断线后 1 秒、2 秒、4 秒……最多每 60 秒重试一次                                             |
| 母舰关闭时 | 子舰持续按上面的节奏重试，Workbarn 打开后自动连上                                         |

## 2. 消息外壳

每条消息都是一个 JSON：

```json
{
  "v": 1,
  "id": "msg_01J...",
  "type": "op.request",
  "ts": "2026-10-20T10:44:00Z",
  "deviceId": "dev_7f3c...",
  "body": {}
}
```

## 3. 消息类型

| type             | 方向    | 作用                                                                                       |
| ---------------- | ------- | ------------------------------------------------------------------------------------------ |
| `enroll.request` | 子 → 母 | 第一次报到：注册码、电脑基本信息、子舰公钥                                                 |
| `enroll.result`  | 母 → 子 | 分配 `deviceId` 和子舰证书；注册码失效或过期则拒绝                                         |
| `hello`          | 子 → 母 | 每次连上时打招呼：版本、规则版本                                                           |
| `heartbeat`      | 子 → 母 | 心跳 + 实时指标（CPU、内存、磁盘、网络、登录用户）                                         |
| `inventory`      | 子 → 母 | 完整配置清单（系统、硬件、软件、网络），连上时和每天各发一次                               |
| `op.request`     | 母 → 子 | 请求执行一项操作；需要批准的操作必须带 `approval`                                          |
| `op.progress`    | 子 → 母 | 执行中的进度（长任务用）                                                                   |
| `op.result`      | 子 → 母 | 结果、输出、撤销编号、撤销程度                                                             |
| `op.rejected`    | 子 → 母 | 子舰按规则拒绝（例如缺批准、批准不匹配、触碰保护区）                                       |
| `undo.request`   | 母 → 子 | 撤销某项操作。你在界面点“撤销”本身就算批准；AI 发起的撤销如果涉及原有数据，要弹窗          |
| `undo.result`    | 子 → 母 | 撤销结果                                                                                   |
| `policy.update`  | 母 → 子 | 下发新规则（必须有批准；放宽规则需要再次确认）                                             |
| `toast.show`     | 母 → 子 | 在员工桌面右下角显示小提示（内容见 `docs/security.md` 第 6 节）                            |
| `agent.notice`   | 子 → 母 | 子舰事件：磁盘快满、备份区快满、子舰升级等                                                 |
| `tunnel.data`    | 双向    | 干净浏览器控制口的数据，走同一条加密连接（`browser.open` 之后才有，见 `rules.md` 第 8 节） |

## 4. 操作请求

```json
{
  "type": "op.request",
  "body": {
    "opId": "op_01J...",
    "kind": "file.modify",
    "params": { "path": "C:\\Users\\user\\AppData\\...\\outlook.ini", "patch": "..." },
    "reason": "AI 写的修改原因，弹窗里会显示",
    "approval": null
  }
}
```

`kind` 只有 `rules.md` 第 2 节列出的几个基本动作（子舰不认识任何“修复类”动作）：

- 不用批准：`info` `cmd.readonly` `fs.list` `fs.read` `fs.search` `fs.create`，以及对子舰自建物的 `fs.write` / `fs.delete`
- 需要批准：`fs.write` `fs.delete` `fs.move`（针对原有文件）、`cmd.run`、`read.sensitive`、`browser.open`
- 不用批准：`browser.close`

`cmd.run` 的 `params` 必须同时带上 `backupCommand` 和 `undoCommand`（可以为空，但为空时弹窗会标明“不可撤销”）：

```json
{
  "kind": "cmd.run",
  "params": {
    "command": "Set-ItemProperty -Path 'HKCU:\\...' -Name X -Value 1",
    "backupCommand": "reg export \"HKCU\\...\" \"%BACKUP%\\op_01J.reg\"",
    "undoCommand": "reg import \"%BACKUP%\\op_01J.reg\"",
    "undoLevel": "full"
  }
}
```

`%BACKUP%` 由子舰替换成本次操作的备份目录。

## 5. 批准凭证（“同意”按钮产生的东西）

你在弹窗里点“同意”后，母舰生成一张凭证，随 `op.request` 一起发给子舰：

```json
{
  "opId": "op_01J...",
  "deviceId": "dev_7f3c...",
  "opHash": "sha256(kind + params 的规范化 JSON)",
  "issuedAt": "2026-10-20T10:44:00Z",
  "expiresAt": "2026-10-20T10:49:00Z",
  "nonce": "随机数，只能用一次",
  "sig": "母舰私钥的 Ed25519 签名"
}
```

子舰收到后逐项检查，任何一项不对就回 `op.rejected`，不执行：

1. 签名是不是安装时记住的那个母舰公钥签的；
2. `deviceId` 是不是本机；
3. `opHash` 和这次请求的操作内容是否完全一致（防止批准 A、执行 B）；
4. 是否在有效期内（5 分钟）；
5. `nonce` 是否用过（防止同一张凭证重复使用）。

## 6. 操作结果

```json
{
  "type": "op.result",
  "body": {
    "opId": "op_01J...",
    "ok": true,
    "output": "……",
    "undo": { "undoId": "und_01J...", "level": "full" },
    "ownedByAgent": false
  }
}
```

- `undo.level`：`full`（完全）/ `partial`（部分）/ `none`（不可）
- `ownedByAgent`：这项操作是否只涉及子舰自建的东西（用于界面显示“未询问的原因”）

## 7. 版本

- `v` 是消息格式版本；子舰收到看不懂的新版本消息时回 `op.rejected`，不猜测执行。
- 规则版本单独编号，`hello` 时上报，母舰界面会提示哪台电脑的规则版本旧了。

## 8. v0.4 新增（技术约定，母舰和子舰必须一致；规则见 rules.md 第 15 节）

### 8.1 `disk_scan` (tier 0)

params: `{ "protectedPaths": string[] (host-injected), "topFiles"?: number (default 30, max 100), "minFileBytes"?: number (default 104857600) }`

`output` is a JSON string:

```json
{
  "volumes": [{ "drive": "C:", "sizeBytes": 0, "freeBytes": 0 }],
  "categories": [
    { "id": "user_temp", "tier": 1, "bytes": 0, "files": 0, "roots": ["C:\\Users\\w\\AppData\\Local\\Temp"] }
  ],
  "folders": [{ "path": "C:\\Users\\w\\Downloads", "bytes": 0, "files": 0, "protected": false }],
  "largeFiles": [
    { "path": "C:\\Users\\w\\Downloads\\x.iso", "bytes": 0, "modified": "2026-01-02T03:04:05Z", "protected": false }
  ],
  "special": [
    { "id": "hiberfil", "path": "C:\\hiberfil.sys", "bytes": 0 },
    { "id": "pagefile", "path": "C:\\pagefile.sys", "bytes": 0 },
    { "id": "windows_old", "path": "C:\\Windows.old", "bytes": 0 }
  ],
  "truncated": false,
  "elapsedMs": 0
}
```

- Profiles = every directory in `C:\Users` except `Public`, `Default`, `Default User`, `All Users`, and reparse points.
- `folders`: per profile `Desktop`, `Documents`, `Downloads`, `Pictures`, `Videos`, `Music`, every `OneDrive*` directory, `AppData\Local`, `AppData\Roaming`.
- `largeFiles`: files `>= minFileBytes` anywhere under `C:\Users`, largest first, at most `topFiles`. Names and sizes only.
- Walks never follow reparse points; total time budget 30 s, then `truncated: true` with partial numbers.
- `protected` uses the matcher of rules.md 15.3 with `protectedPaths`.

### 8.2 `disk_cleanup` (tier per tiers.json `diskCleanup`)

params: `{ "categories": string[], "files"?: string[], "protectedPaths": string[] (host-injected) }`

Category roots (contents deleted, roots kept; missing roots are skipped; `<P>` = each profile dir):

- `user_temp`: `<P>\AppData\Local\Temp`
- `windows_temp`: `C:\Windows\Temp`
- `wu_download`: `C:\Windows\SoftwareDistribution\Download`
- `delivery_optimization`: `C:\Windows\ServiceProfiles\NetworkService\AppData\Local\Microsoft\Windows\DeliveryOptimization\Cache`
- `browser_cache`: for `B` in `<P>\AppData\Local\Google\Chrome\User Data`, `<P>\AppData\Local\Microsoft\Edge\User Data`; for each profile dir `D` in `B` named `Default` or `Profile *`: `D\Cache`, `D\Code Cache`, `D\GPUCache`
- `teams_cache`: `<P>\AppData\Roaming\Microsoft\Teams\{Cache,Code Cache,GPUCache,tmp}`, `<P>\AppData\Local\Packages\MSTeams_8wekyb3d8bbwe\LocalCache\Microsoft\MSTeams\EBWebView\Default\{Cache,Code Cache,GPUCache}`
- `crash_dumps`: `<P>\AppData\Local\CrashDumps`, `C:\ProgramData\Microsoft\Windows\WER\ReportArchive`, `C:\ProgramData\Microsoft\Windows\WER\ReportQueue`
- `recycle_bin`: each subdirectory of `C:\$Recycle.Bin` (keep the SID directory and its `desktop.ini`)
- `hibernation`: run `powercfg.exe /hibernate off` (no file walk)

Rules: never follow reparse points (skip them); every deleted path's canonical form must stay inside its root; skip files matching `protectedPaths`; skip files that fail (in use); remove emptied sub-directories; overall budget 60 s. `files`: each must be an existing regular file (not a directory, not a reparse point) under `C:\Users\<profile>\`, not protected (operator list) and not under the hard protected prefixes of `tiers.json`; otherwise the whole op is refused. No quarantine, no restore point. Before deleting, the agent shows the employee notice (rules.md 15.4) with the categories and an estimated size from a quick pre-walk.

`output` JSON string:

```json
{
  "freeBefore": 0,
  "freeAfter": 0,
  "freedBytes": 0,
  "categories": [{ "id": "user_temp", "freedBytes": 0, "deleted": 0, "skipped": 0 }],
  "files": [{ "path": "C:\\Users\\w\\Downloads\\x.iso", "ok": true, "error": null }],
  "hibernation": "off | failed: <reason> | not-requested",
  "incomplete": false,
  "elapsedMs": 0
}
```

`undo`: `null`, level `none`.

### 8.3 `info` and `fs_list` (tier 0)

- `info` output JSON: `{ "hostname", "os", "osBuild", "uptimeSecs", "memTotalBytes", "memFreeBytes", "volumes": [...as 8.1], "account", "tailscale": <8.4 status>, "agentVersion" }`.
- `fs_list` params `{ "path", "limit"?: number (default 200, max 1000) }`, non-recursive; output JSON `{ "path", "entries": [{ "name", "dir": bool, "bytes": number|null, "modified": ISO, "reparse"?: true }], "truncated": bool }`. Names and sizes only (allowed for sensitive folders too); reparse points are listed with `"reparse": true` and never entered.

### 8.4 Heartbeat additions

- `metrics` (numbers only): `disk` = C: used percent 0-100, `diskFreeGB`, `mem` = used percent. Refreshed at most every 60 s.
- `info.tailscale`: one of `running`, `needs-login`, `stopped`, `not-installed`, `no-key`, `error: <short reason, key redacted>`. Refreshed every 5 min.

### 8.5 Tailscale background retry (service mode)

If the config has a Tailscale key and `info.tailscale` is not `running`: 2 minutes after start and then every 15 minutes, run the same join as the installer (`tailscale.rs` `up_args`, 60 s timeout) on a background thread (never block the connection loop); if Tailscale is not installed but `tailscale.msi` exists next to the installed exe or in the data dir, install it first. Results go to the service log and `info.tailscale`.

### 8.6 Self-update

Host → agent envelope `type: "agent.update"`, body:

```json
{
  "version": "0.2.1",
  "sha256": "<hex of data bytes>",
  "size": 0,
  "data": "<base64 stock exe>",
  "sig": "<hex Ed25519 by host signing key>"
}
```

Signed message (UTF-8 bytes): `fleet-agent-update|<version>|<sha256>|<deviceId>`.

Agent: verify `sig` with `host_pubkey`, `sha256(data) == sha256`, `size` matches, `version` strictly greater than its own (numeric semver). Then append `EMBED_MARKER` + its current effective config JSON (with `device_id` set and `enrollment_code` cleared) to the bytes, write `<install_dir>\fleet-agent.new.exe`, rename the running `fleet-agent.exe` to `fleet-agent.old.exe` (delete an older `.old` first), rename `.new` to `fleet-agent.exe`, reply `agent.update.result {ok:true, version}`, flush, and exit with a non-zero code after 2 s so the service manager restarts it on the new binary. On any failure undo the renames and reply `{ok:false, error}`. At start, delete a leftover `fleet-agent.old.exe`. `fleet-agent.exe --version` prints the version and exits.

Host: only the operator can start an update (device drawer button, tier-2 style two-step confirm with the device name). The stock exe is `<fleet data dir>\components\fleet-agent.exe`, or the file the `WORKBARN_FLEET_AGENT_EXE` environment variable points at; its version is read by running it with `--version`.

### 8.7 Limits

`cmd_readonly` / `cmd_run`: 300 s timeout (process killed, result error `timeout`), stdout+stderr capped at 1 MB (truncated with a marker), no console window.

## 9. v0.6 additions (rules.md §17; agent 0.3.0)

Every new kind is an ordinary `op.request` / `op.result` unless noted. Tiers come from `tiers.json` (`kinds` + section `v06`); both sides classify identically and the agent still insists on an approval of at least its own tier. The agent reports what it supports in `hello.body.capabilities` (string array, e.g. `["desk","user_run","jobs","files","browser_do"]`); the host blocks a v0.6 kind for a device that does not list its capability (`blockedReason: "agent-too-old"`).

### 9.1 Remote desktop session: `desk_start` (1), `desk_stop` (0), `desk_screen` (0), `desk_input` (0)

`desk_start` params `{ "minutes": 1..30 (default 30), "purpose"?: string }`. Needs a signed-in console user (else error `no-console-user`). The agent (service, SYSTEM) starts `fleet-agent.exe --desk <port> <token> <untilUnixSecs>` in the console session with the employee's own token (`WTSQueryUserToken` + `CreateProcessAsUserW`, desktop `winsta0\default`). The helper dials back to the service on `127.0.0.1:<port>` (one-off random port, one-time 32-byte hex token) and stays until the session ends. While it runs, the employee's screen shows a coloured frame (topmost, click-through, excluded from capture) and a tray notice "IT is remotely viewing and controlling this PC until HH:MM". Output: `{"until": <unixSecs>, "user": "<DOMAIN\\name>"}`. A second `desk_start` while one is live replaces it.

`desk_stop` params `{}`: ends the session (helper exits, frame disappears). Output `stopped` or `no session`.

`desk_screen` params `{ "maxWidth"?: 400..3840 (default 1600), "quality"?: 30..90 (default 70), "monitor"?: n (0 = primary), "region"?: { "x", "y", "width", "height" } }`. `region` zooms into part of the previous screenshot (in its image pixels); else `monitor` captures one screen; else the whole virtual screen (all monitors). Only inside a live session (else error `no-desk-session`). Output (JSON string):

```json
{
  "format": "jpeg",
  "width": 1600,
  "height": 900,
  "screenX": 0,
  "screenY": 0,
  "screenWidth": 2560,
  "screenHeight": 1440,
  "data": "<base64 JPEG>",
  "monitors": [{ "x": 0, "y": 0, "width": 2560, "height": 1440 }]
}
```

Input coordinates are in the latest image's pixel space (whatever it covered). `note` is added when the capture is black (locked screen, secure prompt).

`desk_input` params `{ "actions": [ ... up to 50 ], "screenshot"?: bool, "maxWidth"?, "quality"? }`. Only inside a live session. Actions (coordinates are image pixels of the latest `desk_screen`; before any screenshot they are physical screen pixels):

- `{ "type": "move", "x", "y" }`
- `{ "type": "click", "x", "y", "button"?: "left"|"right"|"middle", "double"?: bool }`
- `{ "type": "drag", "x", "y", "toX", "toY" }`
- `{ "type": "scroll", "x", "y", "dy": notches (positive = down) }`
- `{ "type": "type", "text": "..." }` (Unicode, up to 2000 chars)
- `{ "type": "key", "keys": "ctrl+l" | "enter" | "alt+tab" | "ctrl+shift+esc" ... }` (names: ctrl, alt, shift, win, enter, tab, esc, backspace, delete, home, end, pageup, pagedown, up, down, left, right, space, f1..f12, a..z, 0..9)
- `{ "type": "wait", "ms": <=5000 }`
  Output JSON `{ "done": <actions run> }`, plus the `desk_screen` fields when `screenshot` is true (taken ~400 ms after the last action).

### 9.2 Commands as the employee: `user_run`

Params `{ "command": "<PowerShell>", "timeoutSecs"?: 1..300 (default 120), "visible"?: bool }`. Runs `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <command>` in the console session with the employee's normal (non-elevated) token; `visible:false` (default) hides the console window, but programs it starts appear on the employee's desktop. Tier: forbidden → 3, elevated → 2, else 1 (`user-command`); the protection-list text check applies as for `cmd_run`. Output: stdout+stderr (1 MB cap) followed by `\n[exit <code>]`. No console user → error `no-console-user`. Timeout → error `timeout`.

### 9.3 Background jobs: `job_start` (as `cmd_run`, or as `user_run` with `asUser`), `job_status` (0), `job_cancel` (0)

`job_start` params `{ "command", "asUser"?: bool, "timeoutMins"?: 1..240 (default 60), "cwd"?: string }`. Returns at once with output `{"jobId":"<op_id>"}`. At most 4 running jobs. Output goes to `<data>\jobs\<jobId>.log` (stdout+stderr, capped at 20 MB). Jobs die if the service restarts.

`job_status` params `{ "jobId", "offset"?: bytes, "maxBytes"?: <=1048576 (default 65536) }`. Without `offset` it returns the last `maxBytes`. Output JSON:

```json
{
  "jobId": "...",
  "state": "running|exited|killed|timeout|failed",
  "exitCode": 0,
  "startedAt": 0,
  "endedAt": 0,
  "size": 0,
  "offset": 0,
  "nextOffset": 0,
  "data": "<text>"
}
```

`job_cancel` params `{ "jobId" }`: kills the process tree. Output `killed` / `not running`.

### 9.4 File transfer: `file_pull` (0, or 1 with `sensitive`), `file_push` (0 new / 1 overwrite)

`file_pull` params `{ "path", "offset"?: 0, "length"?: <=4194304 (default 4194304), "sensitive"?: bool }`. Same location checks as `fs_read`: a sensitive path without `sensitive:true` is refused; protection list / agent data → 3. With `sensitive:true` (tier 1) the employee gets the sensitive-read notice. Output JSON `{ "size": <file size>, "offset", "length": <bytes returned>, "eof": bool, "data": "<base64>" }`.

`file_push` params `{ "path", "sha256": "<hex>", "size": <bytes <= 1 GiB>, "transferId": "[a-z0-9_-]{1,64}", "overwrite"?: bool, "source"?: "<host path, display only>" }`. Before sending the op the host streams the bytes as non-op envelopes, in order, on the same connection:

```json
{ "type": "file.chunk", "body": { "transferId": "...", "offset": 0, "data": "<base64, <= 1 MiB raw>" } }
```

The agent appends each chunk to `<data>\staging\<transferId>.part` (offset 0 truncates; an offset that does not equal the current length marks the transfer broken; total capped at `size`/1 GiB; staging older than 24 h is deleted). On `file_push` it checks the staged size and SHA-256, then places the file: a new path is recorded in the ledger as agent-created (undo = remove, full); an existing file needs `overwrite:true` and tier 1 unless it is agent-owned, and is backed up first (undo = restore, full). Output `{"written": <bytes>, "path": "..."}`.

### 9.5 Clean-browser control: `browser_do` (0)

Only while a clean browser opened by `browser_open` is live (else error `no-browser`). The agent talks to the browser's DevTools port on `127.0.0.1` itself (first `page` target). Params `{ "action", ... }`:

- `navigate` `{ "url" }` – waits up to 15 s for `document.readyState == "complete"`.
- `read` `{ "maxChars"?: <=200000 (default 50000) }` → `{ "url", "title", "text" }`.
- `eval` `{ "js" }` → `{ "value": <returnByValue result> }` (awaits promises, 15 s).
- `click` `{ "selector" }`, `type` `{ "selector", "text" }` (focus + insertText).
- `screenshot` `{ "quality"?: 30..90 }` → `{ "format": "jpeg", "data": "<base64>" }`.
  Output is the JSON above.

### 9.6 Maintenance window: `maint_window` (1, host only)

Params `{ "minutes": 5..60 (default 30) }`. Never sent to an agent: when the operator approves it, the host opens a window for that device until now + minutes. Inside the window new tier-1 requests for that device are approved automatically (audit `op.approved` with `detail: "window"`); tier 2 still needs the two-step confirmation and tier 3 stays blocked. The operator can end a window at any time. Windowed tier-1 ops do not count towards the 5-per-minute pause; more than 60 requests of tier ≥ 1 per minute in a window still pause the device.

### 9.7 Host-side result handling

- Results that carry an image (`desk_screen`, `desk_input` with `screenshot`, `browser_do` `screenshot`): the host writes the JPEG to `<fleet dir>\shots\<opId>.jpg`, removes `data` from the stored output and adds `"image": "<path>"`. The AI tool `fleet_op` returns the picture as image content. Shots older than 24 h are deleted.
- `file_pull` results: the host writes the bytes to `<fleet dir>\transfers\<deviceId>\<file name>` (offset 0 starts the file, a later offset appends only when it equals the current size), removes `data` and adds `"savedTo"`.
- `file_push` requests from the AI name a host file in `source`; the host reads it (not under Workbarn's `data` folder, at most 1 GiB), fills in `sha256`, `size` and `transferId`, and streams the chunks right before the op.

### 9.8 Limits (agent 0.3.0)

`desk_*` sessions ≤ 30 min; `user_run` ≤ 300 s; jobs ≤ 240 min, ≤ 4 at once, log ≤ 20 MB; `file_pull` chunk ≤ 4 MiB; `file_push` ≤ 1 GiB; `browser_do` 15 s per action.
