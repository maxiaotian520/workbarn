<p align="center">
  <img src="docs/images/banner.svg" alt="Workbarn：把你已经在用的 AI agent 放进同一个桌面工作台" width="860">
</p>

<p align="center">
  <a href="README.md">English</a> · <b>简体中文</b>
</p>

<p align="center">
  <img alt="授权：MIT" src="https://img.shields.io/badge/license-MIT-0A72B5">
  <img alt="平台：Windows 10 和 11" src="https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-131D27">
  <img alt="状态：早期版本" src="https://img.shields.io/badge/status-early%20version%200.3-20303F">
</p>

# Workbarn

**把 AI 团队、项目记忆和日常工具，放在你的 Windows 桌面上。**

Workbarn 把 Claude Code、Codex、Antigravity 等兼容的 agent CLI 放进同一个工作台。用 **Auto 多 Agent 模式**分工，让**记忆系统**接住项目上下文，**开发和使用自己的应用**，再用**舰队**远程支持其他电脑。离开主窗口时，**桌面小助手**继续显示任务和提醒。

不需要 Workbarn 账号，也不依赖托管的 Workbarn 服务。对话和记忆保存在本机；调用云端 AI 和外部工具时，它们仍会收到任务所需的数据。你需要自己的 agent 账号，使用额度和费用按服务商的规则计算。

**直接看特色：** [Auto 多 Agent](#auto-多-agent把任务交给合适的帮手) · [记忆系统](#记忆系统换对话换-agent项目接着做) · [自己开发应用](#自己开发应用边用边改的工作工具) · [舰队 IT / FDE](#舰队让-ai-帮你做远程-it-支持和现场交付) · [桌面小助手](#桌面小助手离开主窗口也能照看任务) · [快速开始](#快速开始)

<p align="center"><img src="docs/images/zh-CN/home.png" alt="Workbarn 首页：选 agent、选项目，开始一个任务" width="860"></p>

## Workbarn 的特色

### Auto 多 Agent：把任务交给合适的帮手

说清想要的结果，Auto 会为任务选择 agent、模型和思考强度。独立的工作可以分给后台的 Claude Code 和 Codex 工作者；代码任务各用一份独立的 Git 工作副本，合并时再汇总改动。

- 任务卡片显示进度和结果，你可以继续做别的事。
- 代码合并前运行检测到的项目检查；风险规则可以要求复核或由你批准。
- 对话中途可以换主 agent，用交接上下文接着做。

**试着说：**“查出这个 bug，修好后让另一个 agent 复查。”在对话里开启 **Auto**。[了解 Auto 的分工和边界](docs/guides/features.zh-CN.md#auto-模式和后台工作者)。

### 记忆系统：换对话、换 Agent，项目接着做

每个项目都有自己的文件夹、笔记和可搜索的对话历史。Workbarn 自动存档对话，提炼事实、决定和未完成任务。新开对话，或换一个 agent，都能检索这些上下文，减少重复交代背景。

本机关键词搜索可直接使用；安装可选的本地向量模型后，还能按意思搜索。设为私密的项目，不会被其他项目搜索。[记忆如何保存和检索](docs/guides/features.zh-CN.md#项目和共享记忆)。

### 自己开发应用：边用边改的工作工具

让 agent 写一个本地网页应用，再登记到**应用库**。应用在 Workbarn 窗口里打开，旁边就是它的项目对话：用着看板发现少了一项，直接让旁边的 agent 改源码。

**可以尝试开发：**报表查看器、内部工作看板、小型流程工具。你提出目标、验收结果；Workbarn 提供项目上下文、应用窗口和对话。写代码靠 agent 自己的开发工具。[登记和维护应用](docs/guides/features.zh-CN.md#应用库)。

### 舰队：让 AI 帮你做远程 IT 支持和现场交付

面向 IT 支持人员，也能辅助 **FDE（前线交付工程师，帮助用户在实际环境里把软件用起来的人）**。Workbarn 是母舰，加入的 Windows 电脑运行轻量子舰程序。

查看系统信息、读日志和文件、传部署文件、运行诊断命令，也能发起远程屏幕或浏览器协助。操作按风险分级审批，请求留有记录。使用前需要另行编译子舰、登记设备。[舰队安装与安全边界](fleet/README.md)。

### 桌面小助手：离开主窗口，也能照看任务

一个始终置顶的小球，显示提醒和等你回答的对话。点开就能看任务状态，打开消息、应用、定时任务等入口，也能直接下指令，不用先回主窗口。

在**设置 → 系统 → 桌面小助手**中开启。[小助手能显示什么](docs/guides/features.zh-CN.md#桌面小助手)。

## 工作台里的其他工具

| 功能           | 一句话                                                                          |
| -------------- | ------------------------------------------------------------------------------- |
| **多 agent**   | 同一个对话里随时换 agent、模型和思考强度                                        |
| **团队和群聊** | 自己指定成员、共用对话记录，随时更换 Leader                                     |
| **任务管家**   | 没做完自动接着做，重启后自己续上，做完弹通知                                    |
| **定时任务**   | 到点自动开对话执行指令                                                          |
| **内置浏览器** | agent 把网页当数据读、点、填；登录和验证码交给你                                |
| **消息**       | 邮件、Teams、WhatsApp 汇总在一处，邮件发送有确认保护                            |
| **MCP 连接**   | 每个连接只启动一次，所有对话共用                                                |
| **语音输入**   | 在本机识别，不上传                                                              |
| **截图问 AI**  | 按住 Alt 片刻，框选屏幕，自动复制可直接粘贴；也可以接着提问（回答浮在旁边）或存到「下载」 |
| **自我改进**   | 让 agent 改 Workbarn 本身，失败可以退回                                         |

每项的详细说明见 [功能详解](docs/guides/features.zh-CN.md)。

## 整体结构

<p align="center"><img src="docs/images/architecture.zh-CN.svg" alt="Workbarn 整体结构：桌面应用、Rust 后端、你的 agent CLI，以及可选的连接程序和舰队子舰" width="860"></p>

Workbarn 启动并协调你电脑上的 agent CLI。CLI 使用你的账号连接服务商；可选连接程序和舰队，让 agent 访问你配置的服务与设备。

## 截图

<!-- screenshots:start -->
<table>
  <tr>
    <td width="50%" align="center"><img src="docs/images/zh-CN/inbox.png" alt="消息"><br><sub>消息：汇总邮件和聊天，助手起草，你来确认</sub></td>
    <td width="50%" align="center"><img src="docs/images/zh-CN/improve.png" alt="自我改进"><br><sub>自我改进：改之前先建检查点</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/images/zh-CN/fleet.png" alt="舰队远程 IT 支持设备页"><br><sub>舰队：查看和支持已登记的 Windows 电脑</sub></td>
    <td width="50%" align="center"><img src="docs/images/zh-CN/mcp.png" alt="MCP 连接"><br><sub>MCP 连接：所有 agent 共用</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/images/zh-CN/agents.png" alt="agent 列表"><br><sub>自动找到本机装的 agent</sub></td>
    <td width="50%" align="center"><img src="docs/images/zh-CN/scheduled.png" alt="定时任务"><br><sub>定时任务</sub></td>
  </tr>
</table>
<!-- screenshots:end -->

## 快速开始

需要：Windows 10/11 x64、[Git](https://git-scm.com/)、[Bun](https://bun.sh) 1.3+、[Node.js](https://nodejs.org) 22 或 24、[Rust](https://rustup.rs)（MSVC 工具链和 VS C++ Build Tools），以及至少一个已登录的 agent CLI。

```powershell
git clone https://github.com/maxiaotian520/workbarn.git
cd workbarn
bun install
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Build-Platform.ps1 -SkipLiveValidation
powershell -ExecutionPolicy Bypass -File scripts\workbarn\Start-Platform.ps1
```

编译选项、可选组件（邮件、语音、舰队）和目录说明见 [编译、运行和数据](docs/guides/build.zh-CN.md)。

**第一次使用：**打开一个项目文件夹，选已登录的 agent，先交给它一个小任务。再试 Auto；有本地应用后登记到应用库；想在主窗口外接收提醒就开启桌面小助手。邮件和舰队需要另行配置。

## 数据和隐私

- 对话、记忆、设置都在仓库的 `data/` 文件夹里，git 不收录它。
- 本地保存不等于离线推理：agent CLI 会把任务上下文发给服务商，和在终端使用时一样。崩溃上报默认关闭。
- 邮箱、MCP 工具、浏览器任务、已登记的舰队设备和更新检查也可能联网。具体访问什么，取决于你的配置和指令。

## 现状和计划

- 早期版本 0.3，只支持 Windows，目前需要从源码编译。
- 可选组件需要单独配置。项目仍在演进，给别人部署前请先看[编译指南](docs/guides/build.zh-CN.md)。
- 从上游派生的代码正在一个模块一个模块地独立重写，进度见 [NOTICE](NOTICE)。

## 参与贡献

欢迎提 issue 和 pull request，先读 [CONTRIBUTING.zh.md](CONTRIBUTING.zh.md)。代码规范在 [AGENTS.md](AGENTS.md)。

如果 Workbarn 帮到了你，欢迎点 Star，让更多人发现它。也欢迎[提 issue](https://github.com/maxiaotian520/workbarn/issues)，分享使用场景、可复现的问题或文档建议。分享前请去掉日志和截图里的私人信息。

## 授权

[MIT](LICENSE)。

部分代码派生自 [AionUi](https://github.com/iOfficeAI/AionUi) v2.2.2 和 [AionCore](https://github.com/iOfficeAI/AionCore) v0.2.2，这部分仍适用 [Apache License 2.0](LICENSES/Apache-2.0.txt)。已经重写完的模块不再属于这部分。具体哪些文件属于哪一类，见 [NOTICE](NOTICE)。再分发时请保留 `NOTICE`、`LICENSE` 和 `LICENSES/Apache-2.0.txt`。

Workbarn 是独立项目，与上游作者没有隶属关系，也未获得其赞助或背书。感谢他们的工作。
