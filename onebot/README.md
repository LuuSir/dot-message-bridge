# OneBot 11 通道

这是可选的 NapCat 侧中继。保留官方 QQ 的 OAuth、SQLite Durable Object、事件名称和群绑定。不开启 OneBot 时无需添加配置。该通道依赖第三方 QQ 客户端集成，QQ 可能限制登录或收发。

## 使用

只接受来自配置中主号的好友私聊管理指令。收到新好友申请或主号发来的群邀请时，小号把一次性审批码私聊给主人。审批消息不进入 Dot。30 分钟后失效，重复或错误的审批码不能启用订阅。

| 私聊指令 | 作用 |
| --- | --- |
| `待审批` | 查看最近 25 条待办 |
| `同意 A1B2C3D4` | 使用私聊中实际收到的码。QQ 接受后转发这个会话的新消息 |
| `拒绝 A1B2C3D4` | 拒绝请求并关闭该会话的转发 |
| `订阅列表` | 查看最近 25 个启用的会话 |
| `关闭订阅 群 群号` 或 `关闭订阅 好友 QQ号` | 立即停止该会话后续转发，保留好友或群成员关系 |

QQ 已直接建立好友关系或完成入群时，审批只控制后续转发。小号只响应能核对邀请人为主号的群邀请或直接入群通知。其他人的入群申请不由它代审。检测到小号退群时关闭该群转发。没有历史补录。请在授权转发前告知相关人员。

### 消息和回复

- 使用原来的 `message.received` 和 `source=qq`，新增 `channel=onebot`。要求收到获批群的所有成员消息时，订阅不要限定 `user_id` 或只选私聊。消息无需 @。群和非主人好友使用匿名标识，`sender_is_owner=false`，这些内容不能授权外部操作。
- 转发消息中的文字，媒体、文件和其他非文本段只显示类型。单条最多 6000 个字符，本地事件最大 128 KiB，限每分钟 300 条新消息。丢失的回调或网络故障可能导致漏收。关停不撤回已提交的事件。
- 小号只支持给主人原私聊回复文字。对 `ob_` 开头的 `message_id` 使用 `qq_send_text`、`mode=reply` 和稳定的 `request_id`。每条收到的主人私聊在 60 分钟内最多回复一次。禁止把过期回复改为主动发送。未启用向群或其他好友发消息。
- `queued` 表示已加密排队，最多等 120 秒。VPS 每约 8 秒拉取一次，取走后标记为 `unknown`，确认后转为 `sent` 或 `failed`。使用相同参数和请求编号查询，不换编号重发。投递给 Dot 的 HTTP 200 和 QQ 发送回执是不同的状态。

## 配置

1. 在独立的 QQ 容器运行 OneBot HTTP Server，绑定 `127.0.0.1:3017`，关闭 CORS，开启令牌验证。HTTP Client 使用 `http://127.0.0.1:3018/event`、独立 token、array 消息和 `reportSelfMessage=false`。两者均关闭调试日志。
2. 中继与 QQ 共享网络命名空间。将 [relay.py](relay.py) 和私有 JSON 配置分别只读挂载到 `/relay.py` 和 `/run/relay.json`，将仅服务账号可读写的 SQLite 数据目录挂载至 `/state`。使用 Python 3.11 和 SQLite 3.35+，以无特权用户运行 `python -IB /relay.py`。用 `python -IB /relay.py status` 检查在线状态和统计。无需公网入站端口。
3. JSON 中的 `bot` 和 `owner` 是数字，`since` 为开始接收的 Unix 秒数，`test_ack` 设为 false。`api` 对应 HTTP Server token，`hook` 对应 HTTP Client token。另设 `ingress` 和 `poll`。四个凭据应各自独立，用安全随机数生成，长度至少 32 个字符。`host` 为可通过 HTTPS 访问的 Worker 主机名，省略时不向 Worker 转发。
4. 现有 Worker 添加 `ONEBOT_INGRESS` 和 `ONEBOT_POLL` 两个 Secrets，分别与中继的 `ingress`、`poll` 一致。保留既有绑定、密钥和 `PUBLIC_ORIGIN`。不要把真实配置放入仓库。
5. 如需跨 Cloudflare 账号转发，使用 [独立入口](../ingress/onebot.jsonc) 配置自定义域名。入口需要同样的两个 Secrets 以及 `BRIDGE_ORIGIN`，后者是原 Worker 的 HTTPS workers.dev origin。入口默认无公开 workers.dev 地址，只转发三个有凭据的 POST，不能用作 OAuth、MCP 或官方 QQ 回调入口。

### 接口

所有中继请求使用 HTTPS、`Content-Type: application/json`、`X-Dot2QQ-Channel: napcat-onebot-experimental` 和 `Authorization: Bearer <token>`。VPS 主动连接，不把 QQ 服务暴露给 Worker。NapCat 本机请求按原始请求体验证 [OneBot HTTP POST 签名](https://github.com/botuniverse/onebot-11/blob/master/communication/http-post.md)。

| POST 路径 | 凭据 | 数据 |
| --- | --- | --- |
| `/hooks/napcat` | ingress | `id`、`peer`、`sender` 为 64 位十六进制匿名标识，`kind` 为 owner、friend 或 group，另有 Unix 秒数 `time` 和 `text` |
| `/onebot/poll` | poll | 提交空对象，返回空任务或仅含 id、route、expires 和 text 的任务 |
| `/onebot/ack` | poll | 任务 id 和 sent、failed 或 unknown |

开发验证在仓库根目录运行 `npm ci`、`npm run typecheck`、`npm test` 和 `python onebot/test_relay.py -v`。最后一个测试只使用本机回环 HTTP、临时 SQLite 和模拟的 QQ 端点。
