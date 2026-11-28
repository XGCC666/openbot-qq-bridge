# OpenBot QQ 桥接 · IM 管理中心

独立运行的 Windows 程序，把 QQ 机器人的单聊和群 @ 消息转给官方 OpenBot 中已有的 Agent（助手）。IM 管理中心在默认浏览器打开，仅在本机监听。QQ 直接在这里管理；Telegram、Discord、Slack、WhatsApp 四个入口由官方 OpenBot 管理，页面提供官方链接和手动导航路径。

## 安装与启停

需要 64 位 Windows、按默认路径安装的 [Node.js 24](https://nodejs.org/)（含 npm）、[官方 OpenBot](https://github.com/nightly-labs/openbot) 和有对应消息权限的 QQ 机器人。Windows 自带的 .NET Framework 编译器用于在本机生成启动器；下载包不含 EXE 或官方宿主。

1. 解压整个 ZIP 到以后会保留的目录，可用中文或空格，双击 `Install-Windows.cmd`。安装时需要联网从 npm 下载锁定依赖；安装窗口只在这一步显示。
2. 在文件选择框选官方安装里的 `OpenBot.exe`，即可创建 **OpenBot（含 QQ 桥接）** 与 **IM 管理中心**。取消文件选择后仍可创建管理入口；更新已有一键入口时，会沿用能识别的官方路径。选择框在可识别官方 `openbot://` 注册时会定位到其目录。安装不会自动启动或停止桥接。
3. 日常双击 **OpenBot（含 QQ 桥接）** 同时启动官方 OpenBot 与后台桥接，不弹命令窗口或浏览器；双击 **IM 管理中心** 会在默认浏览器打开同一服务，未运行时自动启动。关闭网页或官方窗口不会停止桥接。要停止新版，在 Windows 通知区域（可能折叠在 `^` 下）右键 **IM 管理中心 · QQ 桥接 → 停止 QQ 桥接**。

**更新或搬移：**解压到新的本地目录，重跑安装器。现有同名桥接快捷方式和已识别的旧「QQ 桥接管理」会改指新目录，其他同名快捷方式不会被覆盖。重复安装会复用本目录已有依赖、启动器；版本更新请用新解压目录。所有版本按同一 Windows 用户和数据目录共用实例锁；旧服务仍运行时会复用它，页面可能仍是旧版。确认没有待回复工作后，按旧托盘停止或在旧控制台按 `Ctrl+C`，再从新入口启动。无需复制数据库、重绑或重填密钥。若旧命令使用自定义 `--data-dir` 或 `--vault`，使用同样的手动参数运行新版本，不用默认快捷方式另起一份真实 Bot。回滚可保留旧目录，暂停新版后在旧目录重新安装快捷方式，或直接运行旧启动命令；不要把新数据降级交给不兼容版本。

手动运行或排查时，从解压目录打开 PowerShell：

```powershell
npm.cmd --prefix qq-transport ci --include=dev --ignore-scripts --no-audit --no-fund
node .\独立桥接\manager\server.mjs
```

手动运行会保留控制台，按 `Ctrl+C` 停止。首次配置为空时不会连接 QQ。程序不注册开机自启，也不安装系统服务。

默认把运行数据存到 `%LOCALAPPDATA%\OpenBotQQBridge`。要使用另一套配置，可加 `--data-dir <目录>`，再次打开时沿用同一个目录。同一 AppID 不要在多套桥接实例里同时启用。可选启动参数见[管理器说明](独立桥接/manager/README.md)。

## 绑定与授权

1. 在运行目标 Agent 的官方 OpenBot 里，打开它的聊天侧栏，进入「助手设置 → 权限 → 本地脚本（Local scripts）」并启用。启动或回到桥接管理页，点「刷新」。
2. 输入 QQ AppID 和 AppSecret，选择已有 Agent，点击「绑定」。新绑定初始停用；点「启用」并等状态显示「已连接」。AppSecret 由 Windows DPAPI（当前用户的系统加密）保存，不要提交到代码仓库。
3. 让目标用户私聊机器人，或者在目标 QQ 群里 @ 它发送一条纯文本。首次消息只登记待批准标识，不交给 Agent，也不会收到回复。
4. 在该机器人的「等待批准」中核对会话和发送者，点击「批准」；然后从同一会话发一条新消息。每只机器人仅允许一个会话，群内逐人授权，可按需撤销。

QQ 消息通过官方本地脚本接口进入 Agent 的普通对话，沿用该 Agent 的上下文和工具权限；桥接无法另选当前聊天或隔离权限。适合绑定专用 Agent。停用或撤销授权可以阻止后续处理，但宿主已接收的工作可能继续，也无法撤回已提交的 QQ 回复。

## 更新兼容性

桥接与官方 OpenBot 分开运行，不改动官方安装或自动更新。四个平台的深链和官方管理路径以 0.80.0 为核对基线，若浏览器或系统不放行 `openbot://`，在官方客户端进入「市场 → 应用」手动打开。官方本地脚本接口或腾讯 QQ 接口更新后，需复核 Agent 列表、消息交付和原会话回复。运行数据不在源码包中；不要把密钥文件、数据库或运行目录加入仓库。

## 测试

装好依赖后，从项目根目录运行全部测试：

```powershell
node --test --test-concurrency=1 .\qq-transport\qq-transport.test.mjs .\独立桥接\core\bridge.test.mjs .\独立桥接\manager\manager.test.mjs
```

测试用模拟 QQ 和 OpenBot 服务及合成密钥，覆盖消息分流、授权、重连、去重、回环管理页及 Windows 加密存储。不需要真实 QQ 账号，也不会提交真实 Agent 工作。

维护者可运行 `./scripts/Build-Release.ps1`，按白名单创建 ZIP、重新解压并安装锁定依赖、运行测试。最终美化文件在同级工作目录时，可额外传 `-UiSource <独立桥接/manager 目录>` 一次同步页面及对应测试。

## 许可

桥接源码、页面及启动器按根目录 [MIT 许可证](LICENSE) 发布。npm 安装的 [腾讯 QQ SDK](https://www.npmjs.com/package/@tencent-connect/qqbot-nodejs/v/1.0.4) 和 [ws](https://www.npmjs.com/package/ws/v/8.21.0) 分别声明 MIT，以各自上游声明为准，源码包未附它们的依赖副本。链接指向官方文档和应用，源码包不附官方 OpenBot、品牌素材或其 PolyForm 非商用源码。
