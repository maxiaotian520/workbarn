<p align="center">
  <img src="docs/images/banner.svg" alt="Workbarn：把你已经在用的 AI agent 放进同一个桌面工作台" width="860">
</p>

<p align="center">
  <a href="README.md">English</a> · <b>简体中文</b>
</p>

<p align="center">
  <img alt="授权：MIT" src="https://img.shields.io/badge/license-MIT-b23a2e">
  <img alt="平台：Windows 10 和 11" src="https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-2b1b17">
  <img alt="状态：早期版本" src="https://img.shields.io/badge/status-early%20version%200.3-6b4a42">
</p>

# Workbarn

**Workbarn 是装在你自己电脑上的 AI 工作台。** 它把你已经登录的命令行 agent（Claude Code、Codex、Antigravity 以及其他 ACP agent）接进同一个桌面应用，并补上单个终端给不了的东西：项目、共享的记忆、队友、定时任务、浏览器、你的邮件，还有你负责维护的其他电脑。

订阅和登录还是你原来的那些。Workbarn 自己没有账号，也没有服务器：对话、记忆和设置都放在你硬盘上的一个文件夹里。

<!-- screenshots:start -->
<p align="center"><img src="docs/images/zh-CN/home.png" alt="Workbarn 首页：选 agent、选项目，开始一个任务" width="860"></p>

<table>
  <tr>
    <td width="50%" align="center"><img src="docs/images/zh-CN/inbox.png" alt="消息：邮件、Teams、WhatsApp 汇总在一处，助手起草，发出前由你确认"><br><sub>消息：邮件、Teams、WhatsApp 汇总在一处，助手起草，发出前由你确认</sub></td>
    <td width="50%" align="center"><img src="docs/images/zh-CN/improve.png" alt="自我改进工作台：让 agent 改 Workbarn 本身，改之前先建检查点，可以退回"><br><sub>自我改进工作台：让 agent 改 Workbarn 本身，改之前先建检查点，可以退回</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/images/zh-CN/fleet.png" alt="舰队：远程维护局域网里的电脑"><br><sub>舰队：远程维护局域网里的电脑</sub></td>
    <td width="50%" align="center"><img src="docs/images/zh-CN/mcp.png" alt="MCP 连接，所有 agent 共用"><br><sub>MCP 连接，所有 agent 共用</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/images/zh-CN/agents.png" alt="本机检测到的 agent"><br><sub>本机检测到的 agent</sub></td>
    <td width="50%" align="center"><img src="docs/images/zh-CN/scheduled.png" alt="定时任务"><br><sub>定时任务</sub></td>
  </tr>
</table>
<!-- screenshots:end -->

## 为什么用 Workbarn

- **一个窗口用所有 agent。** 用 Claude Code 开始一个对话，换 Codex 接着做；模型和思考强度在输入框上直接切换。
- **记忆属于项目，不属于某个 agent。** 每个对话都自动存档，并提炼成事实、决定和待办。换一个 agent，它已经知道上一个学到了什么。
- **多个 agent 一起干活。** 给项目设两个以上成员，Leader 会把任务拆开分下去；在任何对话里点“添加成员”，它就变成群聊。
- **任务跟到做完。** 每个任务都跟到收尾：回答没做完会自动接着做，中途被打断的任务重启后自己续上，做完或需要你回答时弹 Windows 通知。
- **不只是聊天。** agent 按结构化数据操作的浏览器、汇总邮件和聊天的收件箱、定时任务、本地应用库、不出电脑的语音输入，以及对一批电脑的远程 IT 支持。
- **它能改自己。** Workbarn 自带一个改 Workbarn 的工作台：在对话里改源码、编译候选版本、验收、安装，失败就退回。
- **本地优先。** 不用注册，默认不收集数据，Workbarn 自己不上传任何东西。

## 目录

- [功能介绍](#功能介绍)
- [整体结构](#整体结构)
- [现状和限制](#现状和限制)
- [前置条件](#前置条件)
- [从源码编译和运行](#从源码编译和运行)
- [可选组件](#可选组件)
- [数据放在哪](#数据放在哪)
- [目录结构](#目录结构)
- [路线图](#路线图)
- [常见问题](#常见问题)
- [参与贡献](#参与贡献)
- [授权与来源](#授权与来源)

## 功能介绍

### 对话

所有 agent 共用一个对话框。

- 每个对话可以选 agent、模型和思考强度，对话中途也能换主 agent。
- 最多同时开 10 个对话标签，切走之后在后台继续运行。
- agent 工作时，发送键变成停止键。停止会连同它的子 agent 和后台命令一起停。
- 文件和截图可以拖进来或直接粘贴。切换标签时草稿会保留。
- 三步以上的任务显示实时任务清单。工具调用收进“查看步骤”，回答本身保持清爽。

### 项目和共享记忆

一个项目 = 一个工作文件夹 + 一格自己的记忆。

- 对话按项目组织，不再是一长串列表。
- 后台进程把每个对话存档，再提炼成条目：事实、决定、偏好、待办。
- 每个对话的第一条消息会带上项目说明和最相关的几条记忆；需要更多时，agent 用记忆工具去查（`memory_search`、`memory_browse`、`memory_remember` 等）。
- 检索把关键词和本地向量结合起来。没装可选的向量模型时，退回全文搜索。
- 项目可以设成私密，别的项目搜不到它的记忆。
- 每个对话都带一份“地图”：有哪些模块、各自放了什么、怎么查。agent 先查再答，不靠猜。

### 对话存档

每个对话（含工具消息）都存成和模型无关的 JSON。换 agent、换模型、在界面上删聊天，都不影响已存档的内容。agent 可以搜索以前说过的话，并读出命中位置前后的消息。

### 团队和群聊

- 新建项目时选两个以上成员，它就是一个团队：Leader 拆任务，分给其他成员。
- 在任何对话里点“添加成员”，就变成共用一条记录的群聊。可以点名让某个成员回答，也可以随时换 Leader。
- 成员可以是不同的 agent，也可以是同一个 agent 的另一个账号。

### 任务管家

Workbarn 给每个对话记一条任务，并读取每次回答末尾的隐藏状态行：做完了、等你回答、等重启，或者等编译若干分钟。

- 没有状态行的回答算没做完，会自动接着做，连续最多 10 次。
- 重启之后，没结束的任务从停下的地方继续。
- 任务完成或需要你回答时，弹 Windows 通知。

### 定时任务

给 agent 一条指令和一个时间表。到点后它在指定项目里开一个对话去执行。每个任务有详情页和执行历史。

### 内置浏览器

agent 把网页当数据用，不是当图片看。

- agent 通过 `browser_*` 工具把页面读成 Markdown、按文字或角色找元素、点击、输入、填表，还能直接读页面加载的 JSON。
- 每个对话有自己的一组标签页，关掉浏览器面板后它们照常工作。
- 登录页、验证码、两步验证交给你来做，做完 agent 接着往下走。
- 密码保险箱让 agent 用你存好的登录信息登录，但它看不到密码。
- 面板可以贴在对话旁边，也可以单独开一个窗口。

### 消息

一个页面汇总你的邮箱和聊天（Gmail、Outlook、Teams 聊天、WhatsApp）。

- 阅读、回复、存草稿、标已读、归档、删除。
- 有一个面向整个列表的消息助手；每封邮件、每个聊天旁边也有自己的 AI 面板。
- 后台定时检查新消息，有新消息弹 Windows 通知。
- 发送一定经过你：`mail-guard` 挡在邮箱连接前面，任何东西发出去之前先弹确认框。

这些连接是 [`connectors/`](connectors/README.md) 里的可选程序。用的是你自己的账号；账号相关的任何内容都不在这个仓库里。

### 应用库

登记一个本机网页应用（地址和源码目录，可以填启动命令），就能在 Workbarn 窗口里打开它。每个应用旁边有一个项目对话，维护这个应用的 agent 就坐在应用旁边。

### MCP 连接

- “设置”里有 MCP 服务器的卡片库。
- MCP 中转站让每个服务器只启动一次，所有对话通过本机 HTTP 共用，新对话不用再等服务器启动。
- 可以指定哪些连接是每个对话都带上的。

### 语音输入

输入框里的麦克风（或 `Ctrl+M`）。语音在本机识别，文字填进输入框，不会自动发送。

- 模型可选 Qwen3-ASR 或 Whisper，应用启动后不久就预先加载，第一句话不用等。
- “专有名词”表用来纠正产品名等词。
- 需要 Python 3.10 到 3.12；你点安装之后，Workbarn 会自己建环境、下载模型。

### 账号、模型和额度

- 同一个 CLI 可以登录多个账号。一个账号额度用完，对话自动换下一个账号接着做。
- 用量页显示已登录的账号和各自的限额。
- 每天检查 CLI 有没有新版本，并同步可用的模型目录。
- 智能分配：给团队成员、子 agent 和后台任务按难度挑模型和思考强度。

### 舰队：远程 IT 支持

Workbarn 是母舰，其他 Windows 电脑上运行一个小程序，叫子舰（[`fleet/`](fleet/README.md)）。

- 查看电脑信息、列目录读文件、扫描和清理磁盘、运行命令、双向传文件。
- 在对方知情的情况下看屏幕和操作、以当前登录用户的身份运行程序，或者在远程电脑上遥控一个干净的浏览器。
- 每个操作有 0 到 3 级：只读的自动执行；1 级问你一次；2 级问两次并要求输入电脑名；3 级直接拒绝。
- 连接走 TLS 并固定证书，可以经 Tailscale 远程连接。每个请求都写进审计日志。

### 桌面小助手

桌面上一个始终置顶的小球。角标是提醒数加上等你回答的对话数；点开能看对话状态、消息、应用、定时任务和用量，也可以直接对它下指令。可以在设置里关掉。

### 后台活动

标签栏旁边的按钮显示有几个对话正在忙。点开能看到哪些在回答、哪些在等你确认、哪些子 agent 或后台命令在运行，以及各自跑了多久。

### 文件预览

项目文件树、消息里的本地文件链接、附件卡片，都在同一个预览面板里打开。Markdown 可以看排版后的效果、原文，或者分屏对照。

### Code 规则和 coding 技能

每个项目一个开关。打开后，这个项目里的对话会带上你的编码规则和 `coding` 技能。后台有一个只读的复盘员，从被证明做对的工作里总结通用经验，写进这个技能。

### 改进工作台

在 Workbarn 里改 Workbarn 自己。

```text
[在对话里改源码] -> [编译候选版本] -> [测试 + 打包后的应用 + 真实回复]
        -> [完整性校验] -> [备份数据] -> [切换版本] -> [重启]   （失败就退回）
```

- 每次修改都有检查点，可以退回。
- 正在运行的版本不会被覆盖：每次编译放进 `releases\` 下的新目录，由一个指针文件决定启动哪个。
- 每周维护会找出过时的规则、异常的日志和上游的更新，列出来由你决定。

### 稳定性保护

- 界面卡住时，Workbarn 记下当时各个进程在做什么，并让你选择重新加载界面，正在跑的对话不受影响。
- 关闭主窗口前先确认；别的程序发来的关闭请求会被拦下，只有安装程序的例外。

## 整体结构

```mermaid
flowchart LR
  subgraph Desktop["Workbarn 桌面应用（Electron + React）"]
    UI["界面\n对话、项目、消息、舰队、设置"]
    Main["主进程\n记忆、浏览器、MCP 中转站、舰队服务、任务管家"]
  end
  Core["workbarncore.exe（Rust）\n会话、团队、定时任务、数据库"]
  CLIs["你的 agent CLI\nClaude Code、Codex、Antigravity、其他 ACP agent"]
  Workers["后台工作进程（Node.js）\n存档、记忆提炼、更新检查"]
  Conn["连接程序\nGmail、WhatsApp、mail-guard、向量计算"]
  Ships["子舰\n其他电脑上的 fleet-agent.exe"]
  Data[("硬盘上的 data/\n对话、记忆、设置")]

  UI <--> Main
  Main <--> Core
  Core <--> CLIs
  Main <--> Workers
  Main <--> Conn
  Main <-- "TLS" --> Ships
  Core --- Data
  Workers --- Data
```

- **桌面应用**是窗口和它背后的各项服务。
- **后端**（`core/`，Rust）负责 agent 会话、团队和定时任务，对话数据库归它管。
- **agent CLI** 就是你电脑上装的那些。Workbarn 启动它们并和它们通信，不代替它们的登录。
- **工作进程**把慢的活放在界面之外做：存档、记忆提炼、更新检查。
- **连接程序**和**子舰**是可选的。

## 现状和限制

Workbarn 还是早期版本（0.3.0）。

- 目前只支持 Windows 10 和 11（x64）。
- 还没有安装包，也没有编译好的下载。需要按下面的步骤从源码编译。
- 邮件、WhatsApp、记忆的语义检索、语音输入、舰队各需要多做一步配置（见[可选组件](#可选组件)）。
- 添加邮箱目前还不是界面上的引导流程。
- 会有不完善的地方，版本之间也会有变化。

## 前置条件

- Windows 10 或 11，x64
- [Git](https://git-scm.com/)
- [Bun](https://bun.sh) 1.3 或更新
- [Node.js](https://nodejs.org) 22 或 24（`package.json` 接受 `>=22 <25`）
- [Rust](https://rustup.rs) stable（MSVC 工具链），以及 Visual Studio C++ Build Tools（“使用 C++ 的桌面开发”）
- 要真正对话：至少装好并登录一个 agent CLI，例如 Claude Code 或 Codex

编译时要下载依赖，需要联网。

## 从源码编译和运行

在仓库根目录用 PowerShell 运行：

```powershell
git clone https://github.com/maxiaotian520/workbarn.git
cd workbarn
bun install

# 编译到 releases\initial（默认输出目录）
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Build-Platform.ps1 -SkipLiveValidation

# 启动应用
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Start-Platform.ps1
```

编译脚本做的事：

1. 第一次运行时调用 `scripts\workbarn\Setup-Runtime.ps1`：从 nodejs.org 下载 Node.js 24.11.0 并校验 SHA-256，再给后台工作进程装好 `better-sqlite3`。
2. 生成翻译类型，检查翻译，做类型检查，运行 `tests/unit/workbarn` 里的平台单元测试。
3. 编译桌面应用和内置的 MCP 服务器。
4. 用 cargo 测试并编译 `core/` 里的后端，产物是 `workbarncore.exe`。
5. 组装版本目录，生成后台工作进程，并在仓库根目录生成启动器 `Workbarn.exe`。
6. 把打包好的应用启动一次，检查各个页面能正常加载。

编译选项：

| 选项                  | 作用                                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------------------- |
| `-SkipLiveValidation` | 跳过最后一项检查。那项检查会通过 Claude Code 和 Codex 各发一条真实消息；两个 CLI 都装好并登录时才去掉这个选项。 |
| `-RunValidation`      | 运行全部测试，而不是只跑平台测试。                                                                              |
| `-ReleaseRoot <目录>` | 编译到 `releases\` 下的另一个目录。默认是 `releases\initial`。                                                  |

`Start-Platform.ps1` 启动仓库根目录 `current-release.json` 里写的那个版本。这个文件不存在时，它启动 `releases\initial`，所以上面的命令不用多做一步。如果编译到了别的目录，用完整路径把这个文件指过去：

```json
{ "path": "C:\\src\\workbarn\\releases\\my-build" }
```

编译成功后，也可以用仓库根目录的启动器 `Workbarn.exe` 启动，它运行的是同一个启动脚本。

正在运行的版本不能原地重新编译。先关掉 Workbarn，或者编译到新的目录。

启动脚本会在 `PATH` 和各 CLI 的默认安装位置里找 agent CLI。要指定某个可执行文件，设置 `CLAUDE_CLI_PATH` 或 `WORKBARN_CODEX_CLI`。

某个版本第一次启动时，Windows 防火墙可能会询问是否允许 `Workbarn.exe`。只有舰队需要允许入站连接，其他功能不需要。

更多细节（开发模式、怎样把新版本装到正在运行的版本上）见 [docs/contributing/development.md](docs/contributing/development.md)。

## 可选组件

对话、项目、团队、定时任务、浏览器、应用库都不需要下面这些。

| 组件             | 增加什么                                                                | 怎么配置                                                                                                                                                              |
| ---------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 连接程序         | Gmail、WhatsApp、挡在邮件前面的确认框，以及记忆语义检索用的本地向量计算 | 运行 `powershell -ExecutionPolicy Bypass -File scripts\workbarn\Setup-Connectors.ps1 -Model`，再到“设置”里添加连接。见 [connectors/README.md](connectors/README.md)。 |
| Outlook 和 Teams | 工作或个人的 Microsoft 365 邮箱和 Teams 聊天                            | 把 `@softeria/ms-365-mcp-server` 加成一个 MCP 连接，外面套上 `mail-guard`。                                                                                           |
| 语音输入         | 本机语音识别                                                            | 需要 Python 3.10 到 3.12。在语音设置页点“安装”，Workbarn 会建环境并下载模型。                                                                                         |
| 舰队子舰         | 对其他电脑做远程 IT 支持                                                | 在 `fleet\agent` 下运行 `cargo build --release`，再告诉 Workbarn 产物在哪。见 [fleet/README.md](fleet/README.md)。                                                    |

连接 WhatsApp 之前，请先读 [connectors/README.md](connectors/README.md) 里的说明：它用的是非官方接口。

## 数据放在哪

用 `Start-Platform.ps1` 启动的版本，把所有数据放在仓库的 `data/` 目录里。git 忽略这个目录。

| 目录             | 内容                                |
| ---------------- | ----------------------------------- |
| `data/desktop`   | 应用配置：设置和对话数据库          |
| `data/knowledge` | 项目共享记忆和项目说明              |
| `data/records`   | 对话存档                            |
| `data/platform`  | 平台状态，例如登记的版本和 CLI 账号 |
| `data/backups`   | 切换到新版本之前做的数据快照        |

Workbarn 没有自己的服务器，不用注册，也不上传这些数据。会用到网络的是：

- agent CLI，它们按各自服务商的条款和服务商通信；
- 你添加的邮箱、聊天和 MCP 服务器，以及你在内置浏览器里打开的网页；
- 你加入舰队的子舰；
- 对 GitHub 和 npm 的更新检查。

崩溃上报默认关闭，只有编译时设置了 `SENTRY_DSN` 才会开启。

开发模式（`bun run start`）和浏览器版界面 WebUI（`bun run webui`）使用仓库之外的各自目录，见开发说明。

## 目录结构

| 路径                      | 内容                                                    |
| ------------------------- | ------------------------------------------------------- |
| `packages/desktop`        | 桌面应用（Electron 主进程、preload、React 界面）        |
| `packages/web-host`       | 把界面提供给浏览器（WebUI）                             |
| `packages/web-cli`        | WebUI 的命令行入口                                      |
| `packages/shared-scripts` | 各个包共用的编译辅助脚本                                |
| `core/`                   | Rust 后端，一个 cargo 工作区，产物是 `workbarncore.exe` |
| `connectors/`             | 可选的 Gmail、WhatsApp、mail-guard 和向量计算程序       |
| `fleet/`                  | 子舰程序（Rust）和舰队协议文档                          |
| `scripts/workbarn/`       | 编译、安装和启动脚本                                    |
| `scripts/`                | 其他编译和开发脚本（[索引](scripts/README.md)）         |
| `tools/rebrand/`          | 合并上游代码后，把旧名字改成现在的名字                  |
| `tools/brand/`            | 生成图标和标志                                          |
| `tests/`                  | 单元测试、集成测试和端到端测试                          |
| `docs/`                   | 使用和开发文档（[索引](docs/README.md)）                |

下面这些目录在编译和运行时生成，git 忽略它们：

| 路径                              | 内容                            |
| --------------------------------- | ------------------------------- |
| `data/`                           | 你的数据                        |
| `releases/`                       | 编译好的各个版本                |
| `runtime/`                        | 后台工作进程用的 Node.js 和脚本 |
| `resources/bundled-workbarncore/` | 随应用带上的后端程序和 Node.js  |
| `.build-cache/`                   | 编译缓存和临时文件              |
| `reports/`                        | 验收运行的输出                  |

## 路线图

- **自己的架构。** 从上游项目派生的部分，正在按我们自己的设计一个模块一个模块地重写：一个只保留 Workbarn 实际用到的功能的 Rust 后端，和一个更轻的桌面外壳。每个模块验证通过后才替换旧的。
- **安装包**，不再只能从源码编译。
- **引导式配置**：在界面上添加 agent、账号和邮箱，凭据统一放进一个保险箱。
- **扩展**：把应用、连接、技能或 agent 打包，让别人可以安装。

## 常见问题

**Workbarn 自带模型或 API 密钥吗？**
不带。它运行的是你自己装的 agent CLI，用的是你已有的登录和订阅。

**我的数据会离开我的电脑吗？**
不会经由 Workbarn 离开。agent CLI 会把你的提问发给各自的服务商，和在终端里用它们时一样。见[数据放在哪](#数据放在哪)。

**只用一个 agent 可以吗？**
可以。有一个已登录的 CLI 就够了。团队和换 agent 才需要两个以上。

**能在 macOS 或 Linux 上运行吗？**
还不行。编译脚本、舰队子舰和好几项功能目前只支持 Windows。

**为什么要从源码编译？**
安装包在路线图上。在它经过充分测试之前，编译脚本是受支持的方式。

## 参与贡献

欢迎到 <https://github.com/maxiaotian520/workbarn> 提 issue 和 pull request。请先读 [CONTRIBUTING.zh.md](CONTRIBUTING.zh.md)（[English](CONTRIBUTING.md)）。代码规范在 [AGENTS.md](AGENTS.md)。

## 授权与来源

Workbarn 以 [MIT 许可证](LICENSE)发布。

其中包含从两个上游项目派生的代码，这部分代码仍适用 [Apache License 2.0](LICENSES/Apache-2.0.txt)：

- 桌面界面派生自 AionUi v2.2.2：<https://github.com/iOfficeAI/AionUi>
- `core/` 里的后端派生自 AionCore v0.2.2：<https://github.com/iOfficeAI/AionCore>

带有上游版权文件头的文件派生自这两个项目，并经 Workbarn 作者修改；`core/` 下的 Rust 源码同样如此。没有上游文件头的文件是为 Workbarn 编写的，适用 MIT 许可证。详情见 [NOTICE](NOTICE)。再分发 Workbarn 时，请保留 `NOTICE`、`LICENSE` 和 `LICENSES/Apache-2.0.txt`。

Workbarn 是独立项目，与上游作者没有隶属关系，也未获得其赞助或背书。感谢他们的工作，Workbarn 建立在这些工作之上。
