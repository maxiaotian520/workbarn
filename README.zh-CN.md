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

**一个装在你自己电脑上的 AI 工作台。** 把你已经登录的 Claude Code、Codex、Antigravity 放进同一个窗口，让它们共用项目、记忆和工具。

不用注册，没有服务器，数据都在你的硬盘上。

<p align="center"><img src="docs/images/zh-CN/home.png" alt="Workbarn 首页：选 agent、选项目，开始一个任务" width="860"></p>

## 能做什么

| 功能           | 一句话                                                     |
| -------------- | ---------------------------------------------------------- |
| **多 agent**   | 同一个对话里随时换 agent、模型和思考强度                   |
| **项目记忆**   | 对话自动存档、提炼成记忆；换了 agent，它也知道之前做过什么 |
| **团队**       | 多个 agent 一起干活，由 Leader 拆任务、分给成员            |
| **任务管家**   | 没做完自动接着做，重启后自己续上，做完弹通知               |
| **定时任务**   | 到点自动开对话执行指令                                     |
| **内置浏览器** | agent 把网页当数据读、点、填；登录和验证码交给你           |
| **消息**       | 邮件、Teams、WhatsApp 汇总在一处，发出前都要你确认         |
| **MCP 连接**   | 每个连接只启动一次，所有对话共用                           |
| **语音输入**   | 在本机识别，不上传                                         |
| **舰队**       | 远程维护你的其他 Windows 电脑，每一步都分级审批            |
| **自我改进**   | 让 agent 改 Workbarn 本身，失败可以退回                    |

每项的详细说明见 [功能详解](docs/guides/features.zh-CN.md)。

## 整体结构

<p align="center"><img src="docs/images/architecture.zh-CN.svg" alt="Workbarn 整体结构：桌面应用、Rust 后端、你的 agent CLI，以及可选的连接程序和舰队子舰" width="860"></p>

Workbarn 只负责启动和协调你电脑上的 agent CLI，不替它们登录，也不经过任何中间服务器。

## 截图

<!-- screenshots:start -->
<table>
  <tr>
    <td width="50%" align="center"><img src="docs/images/zh-CN/inbox.png" alt="消息"><br><sub>消息：汇总邮件和聊天，助手起草，你来确认</sub></td>
    <td width="50%" align="center"><img src="docs/images/zh-CN/improve.png" alt="自我改进"><br><sub>自我改进：改之前先建检查点</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/images/zh-CN/fleet.png" alt="舰队"><br><sub>舰队：远程维护局域网里的电脑</sub></td>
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

## 数据和隐私

- 对话、记忆、设置都在仓库的 `data/` 文件夹里，git 不收录它。
- Workbarn 自己不上传任何东西，崩溃上报默认关闭。
- 会联网的只有：agent CLI 访问它们的服务商（和在终端里用时一样）、你添加的邮箱和 MCP 连接、你加入的舰队子舰，以及版本更新检查。

## 现状和计划

- 早期版本 0.3，只支持 Windows，目前需要从源码编译。
- 计划：安装包；在界面上添加账号和邮箱；可安装的扩展。
- 从上游派生的代码正在一个模块一个模块地独立重写，进度见 [NOTICE](NOTICE)。

## 参与贡献

欢迎提 issue 和 pull request，先读 [CONTRIBUTING.zh.md](CONTRIBUTING.zh.md)。代码规范在 [AGENTS.md](AGENTS.md)。

## 授权

[MIT](LICENSE)。

部分代码派生自 [AionUi](https://github.com/iOfficeAI/AionUi) v2.2.2 和 [AionCore](https://github.com/iOfficeAI/AionCore) v0.2.2，这部分仍适用 [Apache License 2.0](LICENSES/Apache-2.0.txt)。已经重写完的模块不再属于这部分。具体哪些文件属于哪一类，见 [NOTICE](NOTICE)。再分发时请保留 `NOTICE`、`LICENSE` 和 `LICENSES/Apache-2.0.txt`。

Workbarn 是独立项目，与上游作者没有隶属关系，也未获得其赞助或背书。感谢他们的工作。
