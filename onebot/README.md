# OneBot 11 只收通道

中继只把实际好友私聊和已加入群的非自身新消息转给 Worker，随后由现有 `source=qq` 的 `message.received` 订阅接收。聊天事件标记 `channel=onebot`，编号以 `ob_` 开头。加好友、进群和退群由本人处理。请求和通知不转发，无审批、回执、轮询或发送任务。QQ 可能限制第三方客户端的登录或收发。

- 监听 `127.0.0.1:3018/event`，按原始请求体验证 [OneBot HTTP POST 签名](https://github.com/botuniverse/onebot-11/blob/master/communication/http-post.md)。HTTP Client 配置 array 消息、独立 token 和 `reportSelfMessage=false`，关闭调试日志。状态检查及附件解析使用带令牌的 `127.0.0.1:3017`，关闭 CORS，不发布公网端口。
- 以无特权用户在与 QQ 共享网络命名空间的 Python 3.11 容器执行 `python -IB /relay.py`。脚本与 `/run/relay.json` 只读挂载，`/state` 为私有 SQLite 目录。配置的 `owner`、`bot` 为整数，`since` 为启动接收的 Unix 秒数。`api`、`hook`、`ingress` 使用独立的随机凭据，长度至少 32。旧 `poll` 和 `test_ack` 已停用。通过 `python -IB /relay.py status` 检查 online、worker、receive_only。
- `host` 为 HTTPS 入口主机名。Worker 配置 Secret `ONEBOT_INGRESS`，与 `ingress` 一致。跨账号时[独立入口](../ingress/onebot.jsonc)使用相同 Secret 以及 `BRIDGE_ORIGIN` 指向主 Worker。只开放 POST `/hooks/napcat`（JSON）和 `/hooks/napcat/image`（二进制），两者均要求 `X-Dot2QQ-Channel: napcat-onebot-experimental` 和 Bearer 凭据。VPS 只需要出站 HTTPS。
- 事件字段为匿名化的 `id`、`sender`、`peer`，类型 `kind`（owner、friend、group），Unix 秒数 `time` 和文字 `text`。群里另有显示名 `sender_name`，依次取群名片、昵称。图片按消息段顺序生成附件，其余附件保留类型占位符。每条最多 6000 个字符，本机事件最多 128 KiB，每分钟最多 300 条新消息。无历史回补。Worker 过滤独立的 `/status` 及可识别的状态回复。
- QQ 号和官方 OpenID 不可互换。群里两个账号同时在线可能收到两份普通事件，只能用官方那份的消息编号原路回复。中继事件无法单独发起官方回复。

## 图片和合并转发

1. 中继解析数组中的 [image、forward、node](https://github.com/botuniverse/onebot-11/blob/master/message/segment.md)。优先解析内嵌内容，只有转发 ID 时用本机 [get_forward_msg](https://github.com/botuniverse/onebot-11/blob/master/api/public.md#get_forward_msg-获取合并转发消息)。每条最多 6 次转发查询、512 个节点、12 层。内层只提取图片和所在位置，不上传内层群号、昵称、文件路径或转发原包。
2. 下载仅限列明的 QQ CDN，使用 HTTPS 且不跟随重定向。无有效链接时用本机 `get_image` 解析受限文件标识。支持 PNG、JPEG、GIF、WebP，每条最多 24 张，每张最多 5 MiB。原图指 QQ 提供的文件，传输过程不转码。
3. 按消息匿名编号和从 0 开始的序号，使用 `X-Dot2QQ-Message`、`X-Dot2QQ-Slot` 和 `application/octet-stream` 上传。Worker 分块加密，暂存 3 分钟，OneBot 密文预算约 128 MiB。最后提交事件及 `images` 数组，每项只有从 1 开始的消息段位置 `element`。仅匹配订阅的事件会获得一小时读取权限。相同编号重复上传不可覆盖，事件去重。
4. Dot 逐个读取 `data.attachments[].image_id`。缺图保留位置和 `availability=missing_url`，不伪造编号。检查中继 `image_unavailable`、`image_upload_failed`、`forward_unavailable` 及 Worker `onebot_image_received`、`onebot_image_missing`、`onebot_image_read`。
5. VPS 先应答签名请求，再按序处理，内存队列最多 32 条，重启不会恢复未处理队列。对临时入口故障最多尝试 3 次，受时间窗口限制。Worker 到 Dot 独立重试，见[历史与失败记录](../README.md#群历史与推送失败记录)。

先更新主 Worker，再更新独立入口，最后仅重新加载中继。旧版中继仍可投递文本。上线后在测试群依次发送单图、两张图和图片合集，核对收到的附件数量与位置，再用 `qq_read_image` 的 `mode=original` 读取。无需重启 QQ。

在仓库根目录运行 `python -B onebot/test_relay.py -v`、`npm run typecheck` 和 `npm test`。使用回环 HTTP、临时 SQLite、签名模拟消息和模拟腾讯端点。
