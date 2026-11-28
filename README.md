# OpenBot QQ 桥接

独立运行的 Windows 程序，把 QQ 机器人的单聊和群 @ 消息转给官方 OpenBot 中已有的 Agent（助手）。管理页在默认浏览器打开，只对本机开放。每个 QQ AppID 和 Agent 一对一绑定；使用多只机器人时，分别配置、启动和授权。

## 安装与启停

需要 Windows、Node.js 24、官方 OpenBot，以及已开通 WebSocket 接入和相应消息权限的 QQ 机器人。在解压后的项目根目录打开 PowerShell：

```powershell
npm.cmd --prefix qq-transport ci --include=dev --ignore-scripts --no-audit --no-fund
node .\独立桥接\manager\server.mjs
```

第一条命令按锁文件安装腾讯 SDK 和测试依赖，第二条命令启动桥接并打开管理页。首次配置为空时不会连接 QQ。保留运行窗口；再执行相同启动命令会打开现有实例，关闭网页不会停止桥接，按 `Ctrl+C` 停止。程序不注册开机自启。

默认把运行数据存到 `%LOCALAPPDATA%\OpenBotQQBridge`。要使用另一套配置，可加 `--data-dir <目录>`，再次打开时沿用同一个目录。同一 AppID 不要在多套桥接实例里同时启用。可选启动参数见[管理器说明](独立桥接/manager/README.md)。

## 绑定与授权

1. 在运行目标 Agent 的官方 OpenBot 里，打开它的聊天侧栏，进入「助手设置 → 权限 → 本地脚本（Local scripts）」并启用。启动或回到桥接管理页，点「刷新」。
2. 输入 QQ AppID 和 AppSecret，选择已有 Agent，点击「绑定」。新绑定初始停用；点「启用」并等状态显示「已连接」。AppSecret 由 Windows DPAPI（当前用户的系统加密）保存，不要提交到代码仓库。
3. 让目标用户私聊机器人，或者在目标 QQ 群里 @ 它发送一条纯文本。首次消息只登记待批准标识，不交给 Agent，也不会收到回复。
4. 在该机器人的「等待批准」中核对会话和发送者，点击「批准」；然后从同一会话发一条新消息。每只机器人仅允许一个会话，群内逐人授权，可按需撤销。

QQ 消息通过官方本地脚本接口进入 Agent 的普通对话，沿用该 Agent 的上下文和工具权限；桥接无法另选当前聊天或隔离权限。适合绑定专用 Agent。停用或撤销授权可以阻止后续处理，但宿主已接收的工作可能继续，也无法撤回已提交的 QQ 回复。

## 更新兼容性

桥接与官方 OpenBot 分开运行，不改动官方安装或自动更新。它依赖 OpenBot 的本地脚本接口及腾讯 QQ 接口；任一方更新后，应复核 Agent 列表、消息交付和原会话回复，不能保证未来版本无条件兼容。运行数据不在源码包中；不要把本机的密钥文件、数据库或运行目录加入仓库。

## 测试

装好依赖后，从项目根目录运行全部测试：

```powershell
node --test --test-concurrency=1 .\qq-transport\qq-transport.test.mjs .\独立桥接\core\bridge.test.mjs .\独立桥接\manager\manager.test.mjs
```

测试用模拟 QQ 和 OpenBot 服务及合成密钥，覆盖消息分流、授权、重连、去重、回环管理页及 Windows 加密存储。不需要真实 QQ 账号，也不会提交真实 Agent 工作。
