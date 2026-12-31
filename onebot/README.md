# OneBot 11 只收通道

中继只把实际好友私聊和已加入群的非自身新消息转给 Worker，随后由现有 `source=qq` 的 `message.received` 订阅接收。聊天事件标记 `channel=onebot`，编号以 `ob_` 开头。加好友、进群和退群由本人处理。请求和通知不转发，无审批、回执、轮询或发送任务。QQ 可能限制第三方客户端的登录或收发。

- 监听 `127.0.0.1:3018/event`，按原始请求体验证 [OneBot HTTP POST 签名](https://github.com/botuniverse/onebot-11/blob/master/communication/http-post.md)。HTTP Client 配置 array 消息、独立 token 和 `reportSelfMessage=false`，关闭调试日志。仅为本机状态检查保留带令牌的 `127.0.0.1:3017`，关闭 CORS，不发布公网端口。
- 以无特权用户在与 QQ 共享网络命名空间的 Python 3.11 容器执行 `python -IB /relay.py`。脚本与 `/run/relay.json` 只读挂载，`/state` 为私有 SQLite 目录。配置的 `owner`、`bot` 为整数，`since` 为启动接收的 Unix 秒数。`api`、`hook`、`ingress` 使用独立的随机凭据，长度至少 32。旧 `poll` 和 `test_ack` 已停用。通过 `python -IB /relay.py status` 检查 online、worker、receive_only。
- `host` 为 HTTPS 入口主机名。Worker 配置 Secret `ONEBOT_INGRESS`，与 `ingress` 一致。跨账号时[独立入口](../ingress/onebot.jsonc)使用相同 Secret 以及 `BRIDGE_ORIGIN` 指向主 Worker。只开放 POST `/hooks/napcat`，要求 JSON、`X-Dot2QQ-Channel: napcat-onebot-experimental` 和 Bearer 凭据。VPS 只需要出站 HTTPS。
- 事件字段为匿名化的 `id`、`sender`、`peer`，类型 `kind`（owner、friend、group），Unix 秒数 `time` 和文字 `text`。附件转为类型占位符。每条最多 6000 个字符，本机事件最多 128 KiB，每分钟最多 300 条新消息。无历史回补。Worker 过滤独立的 `/status` 及可识别的状态回复。
- QQ 号和官方 OpenID 不可互换。群里两个账号同时在线可能收到两份普通事件，只能用官方那份的消息编号原路回复。中继事件无法单独发起官方回复。

在仓库根目录运行 `python -B onebot/test_relay.py -v`、`npm run typecheck` 和 `npm test`。使用回环 HTTP、临时 SQLite、签名模拟消息和模拟腾讯端点。
