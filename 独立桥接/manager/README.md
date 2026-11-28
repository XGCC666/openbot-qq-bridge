# IM 管理中心

Windows / Node.js 24。本工具从默认浏览器打开本机管理页。运行 `node manager/server.mjs`（从 `独立桥接` 目录执行）；保持运行窗口打开。再次用同一数据目录运行同一命令，会打开现有实例的新标签，不会重复连接机器人。`Ctrl+C` 停止桥接；关闭浏览器标签不会停桥接。工具不注册开机启动项，也不安装或修改 OpenBot。

| 启动参数 | 用途 |
| --- | --- |
| `--data-dir <目录>` | 另选本机独占数据目录；默认 `%LOCALAPPDATA%\OpenBotQQBridge`。不要放在网络共享或同步目录。 |
| `--vault <目录>` | 指定一个已存在的、当前 Windows 用户可访问的**逐 AppID 加密导入目录**。选用后，管理页可仅输入 AppID 并引用对应密钥。 |
| `--port <0-65535>` | 默认 `0`，由系统分配；始终绑定 IPv4 回环 `127.0.0.1`。 |
| `--no-open` | 后台启动测试使用，不打开默认浏览器；回到启动器用同一数据目录再次运行即可打开。 |

第一次启动为空列表，不连接 QQ。在官方 OpenBot 启用 Local scripts（本机脚本）并允许目标 Agent 接收脚本消息，然后回到管理页刷新。绑定时选择已有 Agent，Bot 初始停用。启用后，让发送者私聊或在群里 @ Bot；管理页会出现待授权记录。核对群和发送者后批准，再发送新的消息。授权最多覆盖每只机器人一个会话，群内逐人授权。请用专用 Agent：桥接不改变 Agent 原有工具权限，也不能选择或同步当前打开的普通对话。

## 其他消息平台

Telegram、Discord、Slack、WhatsApp 由官方 OpenBot 0.80.0 管理。各标签可通过客户端登记的 `openbot://plugins/<平台>` 链接打开对应页面；浏览器若未放行打开应用，进入客户端的「市场（Marketplace）→ 应用（Apps）」即可。连接、状态和权限请在官方客户端操作。

依据：[0.80.0 消息平台文档](https://github.com/nightly-labs/openbot/blob/v0.80.0/docs/messaging.md) · [应用链接定义](https://github.com/nightly-labs/openbot/blob/v0.80.0/packages/contracts/src/plugin-links.ts) · [桌面分发](https://github.com/nightly-labs/openbot/blob/v0.80.0/src/renderer/src/app-bootstrap.tsx#L26-L34) · [内置应用条目](https://github.com/nightly-labs/openbot/blob/v0.80.0/src/renderer/src/features/settings/marketplace-controller.ts#L876-L890) · [应用页导航](https://github.com/nightly-labs/openbot/blob/v0.80.0/src/renderer/src/features/settings/MarketplaceModal.tsx#L56-L70)。四条链接只包含平台名，不附带打开票据、会话令牌或授权参数；打开页面不会发起授权。

## 密钥

直接在本机管理页填入 AppSecret 是默认方式。每个值保存为 `%LOCALAPPDATA%\OpenBotQQBridge\credentials\<AppID>.dpapi`（自定义数据目录时替换根路径），用 Windows DPAPI `CurrentUser` 加密，额外数据为 ASCII `OpenBotQQBridge:v1:qq:<AppID>`。明文记录格式在内存中是 `{ "version": 1, "appId": "<AppID>", "appSecret": "<AppSecret>" }`。浏览器只提供 AppID，不接收导入路径。密钥不会写入响应、日志或命令行；更换密钥先停用 Bot。

可信离线流程可从该 Windows 用户自己生成的桥接密钥文件，复制**单只 Bot 的加密文件**到专用导入目录，并保留原文件名。桥接只打开本地 `credentials` 下的对应文件；若没有该文件，再读取导入目录的同名加密文件。导入目录只读，移除仅删桥接本地副本。不要指向官方 OpenBot 的通用 Vault：其全部条目共享一个密文，不能只解密指定 AppID。无专用副本时，请在管理页录入密钥，不要把密钥传给命令行。

管理页不接受任意路径、URL 或命令。打开票据只出现在 URL 片段中，有效期 90 秒且只能用一次；使用后浏览器清去片段，页面在内存里保留最长 12 小时的随机会话令牌。刷新整页或会话结束时，用同一启动器重新打开。另一个同账户程序仍处于 Windows DPAPI 的同用户信任边界内。

Windows 桌面安装和后台启停见[主说明](../../README.md#安装与启停)。后台启动器和手动命令使用同样的实例锁与本机认证；打开或关闭浏览器不会启动第二份已运行的管理器。

## 定向测试

在 `manager` 目录运行 `node --test manager.test.mjs`。用合成数据覆盖 HTTP 校验、授权流程、DPAPI 以及空配置接入真实 core 和重复启动；不会发送 QQ 消息或提交真正的 Agent 工作。
