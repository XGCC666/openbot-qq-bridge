# OpenBot QQ 传输模块

Node.js ESM 模块，使用腾讯发布的 `@tencent-connect/qqbot-nodejs@1.0.4` 的公开 `./protocol` 接口。每只 Bot 独立持有 SDK 的 WebSocket 连接和访问令牌管理器。仅请求单聊／群聊事件，不开启本地监听端口。需要 Node.js 20 或更新版本。

## 宿主接口

```js
import { createQqTransport } from './qq-transport/index.mjs';

// host 由调用方提供。每只 Bot 配一个稳定而唯一的 botId 和不同的 QQ AppID。
const qq = createQqTransport({
  botId: 'support',
  getCredentials: () => host.readQqCredentials('support'),
  onMessage: event => host.handleQqMessage(event, qq.replyText),
  onError: (error, { botId, phase }) => host.onQqTransportError(botId, phase, error.code),
  startupTimeoutMs: 20_000,
});

await qq.start();
// 宿主关闭时：await qq.stop();
```

- `getCredentials()` 在每次启动时调用一次；返回 `{ appId, appSecret }` 或对应 Promise。宿主负责安全存储与读取；模块只在内存中把材料传给 SDK，使用腾讯 HTTPS 令牌接口、鉴权 API 和网关。事件、返回值和错误均不含密钥或访问令牌。模块不读环境变量或凭据文件，不把凭据写入磁盘。凭据轮换后由宿主停止并重启实例。
- `start()` 等到网关 `READY`／`RESUMED`。已启动或启动中的重复调用共享同一次启动。`stop()` 停止接收及后续发送，取消 SDK 网关循环，可重复调用；并不等待宿主回调，也不能撤回已发出 HTTP 请求。关闭后可再启动。`status` 是生命周期状态（`stopped`、`starting`、`running`、`stopping`），`running` 包含 SDK 暂时断线重连的期间。
- `onMessage(event)` 接收冻结的普通对象 `{ botId, appId, kind, targetId, msgId, senderId, text, timestamp? }`。`kind` 为 `c2c` 或 `group`；`targetId` 是 QQ 发来的原用户／群 OpenID，`msgId` 是原消息 ID。按 Bot 的网关连接认领 `GROUP_AT_MESSAGE_CREATE`；只有 QQ 标记 `mentions[].is_you === true` 的普通群事件也会被认作 @，正文中的伪造标记不能触发。会去除 SDK 事件中可确定属于本 Bot 的 @ 标记，忽略未 @、空／只有标记、含附件（含图文混合）、引用和已知 Bot 发言。不下载附件、不处理频道和频道私信。回调可并发，不应阻塞网关。
- `await replyText(event, text)` 传入原事件（也可用宿主持久保存的原始字段），由 `botId + appId` 检查归属，且必须有原目标和 `msgId`。成功返回 `{ messageId }`。每次调用只提交一条 QQ 请求：原 `targetId`、`msg_id = event.msgId`、`msg_type = 0`、`msg_seq = 1`；正文作为字面文本传给 SDK。不拆分、不重试、不主动发送。**宿主只应从可信的入站记录传递路由，不能用 Agent 生成的目标字段。**
- 运行中网关错误／宿主回调异常交给可选 `onError(error, { botId, phase })`；启动拒绝和发送拒绝使用 Promise。`token_failed` 是拿令牌失败，发送请求未开始；`invalid_reply`、`transport_stopped` 是本地拒绝；`reply_rejected` 是 QQ 明确拒绝；`reply_unknown` 包括网络中断、超时、5xx 或未能确认收到有效消息 ID。后两者可带结构化 `httpStatus`／`bizCode`。错误信息不透传 SDK 原文；发送失败由调用者处理。

## 和桥接的分工

SDK 处理 WebSocket 鉴权、心跳、重连和运行期间的 `RESUME`，模块不叠加自动重连。SDK v1.0.4 的权限错误、正常关闭和耗尽重试只通过日志可见，模块识别这三类已锁版本的诊断并向宿主报 `gateway_unavailable`。断线重连可能重投事件；模块将这些事件交给宿主，不写入持久状态，也不承诺 QQ 侧恰好一次。宿主用 `(botId, appId, kind, targetId, msgId)` 做持久去重和一次发送占位，负责会话白名单、Bot 对 Agent 的绑定、Local scripts 回执关联及超时。结果不明不重新调用发送；固定序号本身不能替代持久去重。

## 复跑

PowerShell，从源码包根目录执行：

```powershell
npm.cmd --prefix qq-transport ci --include=dev --ignore-scripts --no-audit --no-fund
node --test .\qq-transport\qq-transport.test.mjs
```

`npm ci` 只安装锁定的依赖到 `qq-transport`；已安装依赖后可直接跑第二条命令。测试使用发布包的令牌获取、网关、事件映射和 QQ REST 请求实现。所有 HTTP 调用用模拟响应（未匹配的 HTTP 一律拒绝），WebSocket 只连回环模拟服务器。覆盖两 Bot 同群互不串路由、事件过滤、原路定序纯文本请求、拒绝及不确定发送无重试、启动和停止、SDK 恢复及重投。未使用真实账号，未测试腾讯侧权限、真实 @ 事件的具体格式、真实可见回复或 Webhook。
