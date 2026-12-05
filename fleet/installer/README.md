# 子舰安装包

> 安装包由母舰（Workbarn 舰队页「生成安装包」）生成，不需要 Inno Setup 等打包工具：程序本身就是安装器。要随包分发 Tailscale 时，需要自己从 Tailscale 官网下载 `tailscale.msi`（官方安装包，签名方 Tailscale Inc.，本仓库不附带），放到母舰舰队数据目录的 `components\` 下，或用环境变量 `WORKBARN_FLEET_TAILSCALE_MSI` 指向它。

## 安装包里有什么

```
fleet-agent.exe    子舰程序，母舰的配置（地址、证书指纹、公钥、一次性注册码、可选 Tailscale key）已内嵌在 exe 末尾
tailscale.msi      （可选）配置里带 Tailscale key 时随包分发
README.txt         给拷贝安装包的人看的说明
```

配置格式对应 `agent/src/config.rs` 的 `Config`，示例见 `fleet-config.example.json`。

## 双击后发生什么

```
[双击 fleet-agent.exe] -> [显示告知: 装了什么、不做什么]
  -> [清理旧版(按员工账户装的 v0.1)] -> [弹一次管理员确认]
  -> [复制到 C:\Program Files\Workbarn Fleet Agent]
  -> [数据目录 C:\ProgramData\Workbarn Fleet Agent，只允许 SYSTEM 和管理员访问]
  -> [有 key 时装 Tailscale 并以普通节点入网]
  -> [注册系统服务 WorkbarnFleetAgent：开机自启、崩溃自动重启]
  -> [托盘随每个员工登录启动] -> [用注册码向母舰报到] -> [窗口自动关闭]
```

- 一个安装包只能装一台电脑（注册码用一次就作废）；在已装过的电脑上重装，会按新电脑重新登记。
- 详细规则见 `../protocol/rules.md` 第 13 节。

## 卸载

在员工电脑上运行 `"C:\Program Files\Workbarn Fleet Agent\fleet-agent.exe" --uninstall`（会弹一次管理员确认）：停止并删除服务、删除托盘自启动项、删除程序目录。数据目录（审计日志、备份）保留；Tailscale 不卸载。

## 尚未做

- **代码签名**：需要用户自己的代码签名证书。不签名时，SmartScreen 或杀毒软件可能提示。签名会让内嵌配置的位置失效，签名方案要另行设计（例如配置另放一个文件）。
