# 编译、运行和数据

[English](build.md) · [返回 README](../../README.zh-CN.md)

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

更多细节（开发模式、怎样把新版本装到正在运行的版本上）见 [docs/contributing/development.md](../contributing/development.md)。

## 可选组件

对话、项目、团队、定时任务、浏览器、应用库都不需要下面这些。

| 组件             | 增加什么                                                                | 怎么配置                                                                                                                                                                    |
| ---------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 连接程序         | Gmail、WhatsApp、挡在邮件前面的确认框，以及记忆语义检索用的本地向量计算 | 运行 `powershell -ExecutionPolicy Bypass -File scripts\workbarn\Setup-Connectors.ps1 -Model`，再到“设置”里添加连接。见 [connectors/README.md](../../connectors/README.md)。 |
| Outlook 和 Teams | 工作或个人的 Microsoft 365 邮箱和 Teams 聊天                            | 把 `@softeria/ms-365-mcp-server` 加成一个 MCP 连接，外面套上 `mail-guard`。                                                                                                 |
| 语音输入         | 本机语音识别                                                            | 需要 Python 3.10 到 3.12。在语音设置页点“安装”，Workbarn 会建环境并下载模型。                                                                                               |
| 舰队子舰         | 对其他电脑做远程 IT 支持                                                | 在 `fleet\agent` 下运行 `cargo build --release`，再告诉 Workbarn 产物在哪。见 [fleet/README.md](../../fleet/README.md)。                                                    |

连接 WhatsApp 之前，请先读 [connectors/README.md](../../connectors/README.md) 里的说明：它用的是非官方接口。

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
| `scripts/`                | 其他编译和开发脚本（[索引](../../scripts/README.md)）   |
| `tools/rebrand/`          | 合并上游代码后，把旧名字改成现在的名字                  |
| `tools/brand/`            | 生成图标和标志                                          |
| `tests/`                  | 单元测试、集成测试和端到端测试                          |
| `docs/`                   | 使用和开发文档（[索引](../README.md)）                  |

下面这些目录在编译和运行时生成，git 忽略它们：

| 路径                              | 内容                            |
| --------------------------------- | ------------------------------- |
| `data/`                           | 你的数据                        |
| `releases/`                       | 编译好的各个版本                |
| `runtime/`                        | 后台工作进程用的 Node.js 和脚本 |
| `resources/bundled-workbarncore/` | 随应用带上的后端程序和 Node.js  |
| `.build-cache/`                   | 编译缓存和临时文件              |
| `reports/`                        | 验收运行的输出                  |
