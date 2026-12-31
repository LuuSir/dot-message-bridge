"""Private OneBot 11 relay. No public listener, chat logs or stored message bodies."""

import hashlib
import hmac
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import sqlite3
import threading
import time
import secrets

CHANNEL = "napcat-onebot-experimental"
CONFIG = Path("/run/relay.json")
STATE = Path("/state/relay.sqlite")
ACK = "已收到你的私聊，OneBot 小号收发测试成功。这是 VPS 的一次性回执。"


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode()


def decode(raw, signature, cfg, now):
    if not 0 < len(raw) <= 131072 or not signature.isascii():
        raise ValueError()
    sig = "sha1=" + hmac.digest(cfg["hook"].encode(), raw, "sha1").hex()
    if not hmac.compare_digest(sig, signature):
        raise PermissionError()
    e = json.loads(raw)
    if (
        not isinstance(e, dict)
        or e.get("self_id") != cfg["bot"]
        or type(e.get("time")) is not int
        or abs(e["time"] - now) > 120
        or e["time"] < cfg["since"]
    ):
        return
    return e


def read_body(handler):
    h = handler.headers
    if "Transfer-Encoding" not in h:
        n = int(h.get("Content-Length", "0"))
        if not 0 < n <= 131072 or len(h.get_all("Content-Length")) != 1:
            raise ValueError()
        data = handler.rfile.read(n)
        if len(data) != n:
            raise ValueError()
        return data
    if "Content-Length" in h or [v.lower() for v in h.get_all("Transfer-Encoding")] != [
        "chunked"
    ]:
        raise ValueError()
    raw = bytearray()
    for _ in range(129):
        line = handler.rfile.readline(24)
        if not re.fullmatch(rb"[0-9a-fA-F]{1,8}\r\n", line):
            raise ValueError()
        size = int(line, 16)
        if size + len(raw) > 131072:
            raise ValueError()
        raw.extend(handler.rfile.read(size))
        if handler.rfile.read(2) != b"\r\n":
            raise ValueError()
        if not size:
            return bytes(raw)
    raise ValueError()


def valid_text(value):
    return (
        isinstance(value, str)
        and bool(value.strip())
        and len(value) <= 2000
        and len(value.encode()) <= 4000
    )


def post(conn, path, payload, token):
    try:
        conn.request(
            "POST",
            path,
            encode(payload),
            {
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
                "X-Dot2QQ-Channel": CHANNEL,
            },
        )
        res = conn.getresponse()
        if res.status != 200:
            raise ValueError()
        raw = res.read(16385)
        if len(raw) > 16384:
            raise ValueError()
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise ValueError()
        return data
    finally:
        conn.close()


def api(cfg, path, payload=None):
    return post(
        http.client.HTTPConnection("127.0.0.1", 3017, timeout=8),
        path,
        payload or {},
        cfg["api"],
    )


def ready(cfg):
    try:
        profile = api(cfg, "/get_login_info")
        state = api(cfg, "/get_status")
        return (
            profile["retcode"] == 0
            and profile["data"]["user_id"] == cfg["bot"]
            and state["retcode"] == 0
            and state["data"]["online"] is True
        )
    except Exception:
        return False


def send(cfg, text):
    if not valid_text(text) or not ready(cfg):
        return "failed"
    try:
        result = api(
            cfg,
            "/send_private_msg",
            {
                "user_id": cfg["owner"],
                "message": [{"type": "text", "data": {"text": text}}],
            },
        )
        if result.get("status") == "failed":
            return "failed"
        if (
            result["status"] == "ok"
            and result["retcode"] == 0
            and result["data"]["message_id"] is not None
        ):
            return "sent"
    except Exception:
        pass
    return "unknown"


def remote(cfg, path, payload):
    token = cfg["ingress"] if path == "/hooks/napcat" else cfg["poll"]
    return post(
        http.client.HTTPSConnection(cfg["host"], timeout=10), path, payload, token
    )


def connect():
    db = sqlite3.connect(STATE, timeout=4)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS seen(k TEXT PRIMARY KEY, ts INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS stats(k TEXT PRIMARY KEY, n INTEGER, updated INTEGER);
        CREATE TABLE IF NOT EXISTS pending(code TEXT PRIMARY KEY, kind TEXT, target INTEGER, flag TEXT UNIQUE, until INTEGER);
        CREATE TABLE IF NOT EXISTS channels(kind TEXT, target INTEGER, since INTEGER, PRIMARY KEY(kind,target));
        CREATE TABLE IF NOT EXISTS routes(id TEXT PRIMARY KEY, kind TEXT, target INTEGER, until INTEGER);
    """)
    return db


def count(db, key):
    with db:
        db.execute(
            """INSERT INTO stats VALUES (?,1,?)
                    ON CONFLICT(k) DO UPDATE SET n=n+1, updated=excluded.updated""",
            (key, int(time.time())),
        )


def reserve(db, key, limit):
    now = int(time.time())
    with db:
        db.execute("DELETE FROM seen WHERE ts<? AND k!='ack'", (now - 86400,))
        if (
            db.execute(
                "SELECT count(*) FROM seen WHERE ts>? AND substr(k,1,1)=?",
                (now - 60, key[0]),
            ).fetchone()[0]
            >= limit
        ):
            return False
        return (
            db.execute("INSERT OR IGNORE INTO seen VALUES (?,?)", (key, now)).rowcount
            == 1
        )


def control(db, cfg, e, now):
    owner = cfg["owner"]
    uid = e.get("user_id")
    with db:
        db.execute("DELETE FROM pending WHERE until<=?", (now,))
        db.execute("DELETE FROM routes WHERE until<=?", (now,))
    notice = e.get("post_type") == "notice"
    if notice and e.get("notice_type") == "group_decrease" and uid == cfg["bot"]:
        with db:
            disable(db, "group", e.get("group_id"))
        return True
    if notice or e.get("post_type") == "request":
        kind, target = e.get("request_type"), uid
        if notice:
            if e.get("notice_type") == "friend_add" and uid not in (owner, cfg["bot"]):
                kind = "friend"
            elif (
                e.get("notice_type") == "group_increase"
                and uid == cfg["bot"]
                and e.get("operator_id") == owner
            ):
                kind, target = "group", e.get("group_id")
            else:
                return True
        elif kind == "group" and e.get("sub_type") == "invite" and uid == owner:
            target = e.get("group_id")
        elif kind != "friend" or uid in (owner, cfg["bot"]):
            return True
        flag = "local:" + secrets.token_hex(16) if notice else e.get("flag")
        if type(flag) is int:
            flag = str(flag)
        if (
            type(target) is not int
            or target <= 0
            or not isinstance(flag, str)
            or not 0 < len(flag) <= 2048
        ):
            return True
        if not notice and flag.startswith("local:"):
            return True
        if (
            notice
            and db.execute(
                "SELECT 1 FROM channels WHERE kind=? AND target=?", (kind, target)
            ).fetchone()
        ):
            return True
        if not reserve(
            db,
            "q"
            + hashlib.sha256(
                encode([kind, target, e["time"] if notice else flag])
            ).hexdigest(),
            10,
        ):
            return True
        code = secrets.token_hex(4).upper()
        with db:
            db.execute("DELETE FROM pending WHERE kind=? AND target=?", (kind, target))
            db.execute(
                "INSERT INTO pending VALUES(?,?,?,?,?)",
                (code, kind, target, flag, now + 1800),
            )
        what = (
            f"好友申请，QQ {target}" if kind == "friend" else f"你邀请我加入群 {target}"
        )
        if notice:
            what = (
                ("QQ 已添加好友 " if kind == "friend" else "QQ 已加入群 ")
                + str(target)
                + "，本次仅审批是否开启转发"
            )
        count(
            db,
            "prompt_"
            + send(
                cfg,
                f"{what}。同意后转发该会话全部新消息到 Dot，附件以类型显示。30 分钟内私聊回复「同意 {code}」或「拒绝 {code}」。",
            ),
        )
        return True
    if (e.get("post_type"), e.get("message_type"), e.get("sub_type"), uid) != (
        "message",
        "private",
        "friend",
        owner,
    ):
        return False
    parts = e.get("message")
    if not isinstance(parts, list) or len(parts) != 1 or parts[0].get("type") != "text":
        return False
    line = parts[0]["data"]["text"].strip()
    decision = re.fullmatch(r"(同意|批准|拒绝)\s+([a-fA-F0-9]{8})", line)
    close = re.fullmatch(r"关闭订阅\s+(好友|群)\s+(\d{4,12})", line)
    listing = line in ("待审批", "订阅列表")
    if not decision and not close and not listing:
        return False
    if not reserve(db, "c" + str(e["message_id"]), 12):
        return True
    if listing:
        query = (
            "SELECT kind,target,code FROM pending ORDER BY until DESC"
            if line == "待审批"
            else "SELECT kind,target,'' FROM channels ORDER BY since DESC"
        )
        items = [
            ("群" if k == "group" else "好友") + f" {target} {code}".rstrip()
            for k, target, code in db.execute(query + " LIMIT 25")
        ]
        send(cfg, line + "（最近 25 项）\n" + ("\n".join(items) if items else "暂无"))
        return True
    if close:
        kind = "friend" if close[1] == "好友" else "group"
        with db:
            disable(db, kind, int(close[2]))
        send(cfg, "已关闭该会话的转发，不删除好友、不退群。")
        return True
    with db:
        row = db.execute(
            "DELETE FROM pending WHERE code=? RETURNING kind,target,flag",
            (decision[2].upper(),),
        ).fetchone()
    if not row:
        send(cfg, "审批码已使用、已过期或不正确。")
        return True
    kind, target, flag = row
    yes = decision[1] != "拒绝"
    with db:
        disable(db, kind, target)
    if flag.startswith("local:"):
        if yes:
            with db:
                db.execute(
                    "INSERT INTO channels VALUES(?,?,?)",
                    (kind, target, int(time.time())),
                )
        send(cfg, str(target) + (" 已开启转发。" if yes else " 转发保持关闭。"))
        return True
    params = {"flag": flag, "approve": yes}
    if kind == "group":
        params["sub_type"] = "invite"
    try:
        if not ready(cfg):
            raise ValueError()
        result = api(cfg, "/set_" + kind + "_add_request", params)
        if result.get("status") != "ok" or result.get("retcode") != 0:
            raise ValueError()
    except Exception:
        send(cfg, "QQ 未确认处理结果。该会话的转发保持关闭，请在手机核对。")
        return True
    if yes:
        with db:
            db.execute(
                "INSERT INTO channels VALUES(?,?,?)", (kind, target, int(time.time()))
            )
    send(
        cfg,
        ("QQ 已接受请求，已开启转发。" if yes else "QQ 已拒绝请求，转发已关闭。")
        + str(target),
    )
    return True


def disable(db, kind, target):
    db.execute("DELETE FROM channels WHERE kind=? AND target=?", (kind, target))
    db.execute("DELETE FROM routes WHERE kind=? AND target=?", (kind, target))
    db.execute("DELETE FROM pending WHERE kind=? AND target=?", (kind, target))


def process(db, cfg, e):
    now = int(time.time())
    if control(db, cfg, e, now) or e.get("post_type") != "message":
        return
    uid = e.get("user_id")
    if (
        type(uid) is not int
        or uid <= 0
        or uid == cfg["bot"]
        or type(e.get("message_id")) is not int
    ):
        return
    if e.get("message_type") == "private" and e.get("sub_type") == "friend":
        kind, target = ("owner" if uid == cfg["owner"] else "friend"), uid
    elif e.get("message_type") == "group" and type(e.get("group_id")) is int:
        kind, target = "group", e["group_id"]
    else:
        return
    if (
        kind != "owner"
        and not db.execute(
            "SELECT 1 FROM channels WHERE kind=? AND target=? AND since<=?",
            (kind, target, e["time"]),
        ).fetchone()
    ):
        return
    parts = e.get("message")
    if not isinstance(parts, list) or not parts:
        return

    def opaque(*args):
        return hmac.digest(cfg["hook"].encode(), encode(args), "sha256").hex()

    msgid = opaque(kind, target, e["time"], e["message_id"])
    if not reserve(db, "i" + msgid, 300):
        return
    text = "".join(
        p["data"]["text"]
        if p["type"] == "text"
        else "[" + p["type"] + "]"
        if re.fullmatch("[a-z_]{1,30}", p["type"])
        else "[附件]"
        for p in parts
    )
    if len(text) > 6000:
        text = text[:5999] + "…"
    if not text.strip():
        return
    incoming = dict(
        id=msgid,
        time=e["time"],
        text=text,
        kind=kind,
        peer=opaque(kind, target),
        sender=opaque(kind, target, uid),
    )
    count(db, "inbound")
    if kind == "owner" and cfg.get("test_ack") and reserve(db, "ack", 1):
        count(db, "test_" + send(cfg, ACK))
    if cfg.get("host"):
        if kind == "owner":
            with db:
                db.execute(
                    "INSERT INTO routes VALUES(?,?,?,?)",
                    (msgid, kind, target, e["time"] + 3600),
                )
        result = remote(cfg, "/hooks/napcat", incoming)
        count(db, "forwarded" if result.get("accepted") is True else "no_subscription")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        if self.path != "/event":
            self.send_error(404)
            return
        try:
            incoming = decode(
                read_body(self),
                self.headers.get("X-Signature", ""),
                self.server.cfg,
                int(time.time()),
            )
        except (ValueError, PermissionError, RecursionError):
            count(self.server.db, "rejected")
            self.send_error(403)
            return
        # Never turn a remote response into a OneBot quick operation.
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")
        if incoming:
            try:
                process(self.server.db, self.server.cfg, incoming)
            except Exception:
                count(self.server.db, "process_error")


class Server(HTTPServer):
    def handle_error(self, *_):
        pass

    def get_request(self):
        sock, addr = super().get_request()
        sock.settimeout(4)
        return sock, addr


def poll(cfg):
    db = connect()
    while True:
        delay = 8
        try:
            if not ready(cfg):
                time.sleep(delay)
                continue
            job = remote(cfg, "/onebot/poll", {}).get("job")
            count(db, "poll")
            if job:
                key = job["id"]
                if (
                    re.fullmatch(r"[A-Za-z0-9_-]{43}", key)
                    and valid_text(job["text"])
                    and 0 < job["expires"] - time.time() * 1000 <= 125000
                    and db.execute(
                        "SELECT 1 FROM routes WHERE id=? AND kind='owner' AND until>?",
                        (job["route"], int(time.time())),
                    ).fetchone()
                    and reserve(db, "o" + key, 8)
                ):
                    status = send(cfg, job["text"])
                    count(db, "reply_" + status)
                    remote(cfg, "/onebot/ack", {"id": key, "status": status})
        except Exception:
            count(db, "poll_error")
            delay = 30
        time.sleep(delay)


def main():
    import sys

    os.umask(0o077)
    cfg = json.loads(CONFIG.read_text())
    if (
        not all(type(cfg[k]) is int and cfg[k] > 0 for k in ("owner", "bot"))
        or cfg["owner"] == cfg["bot"]
        or min(len(cfg[k]) for k in ("hook", "api")) < 32
    ):
        raise SystemExit("invalid relay configuration")
    if cfg.get("host") and (
        not re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+", cfg["host"])
        or min(len(cfg[k]) for k in ("ingress", "poll")) < 32
        or cfg["ingress"] == cfg["poll"]
    ):
        raise SystemExit("invalid worker configuration")
    db = connect()
    if sys.argv[1:] == ["status"]:
        print(
            json.dumps(
                {
                    "online": ready(cfg),
                    "worker": bool(cfg.get("host")),
                    "stats": dict(db.execute("SELECT k,n FROM stats")),
                }
            )
        )
        return
    server = Server(("127.0.0.1", 3018), Handler)
    server.cfg, server.db = cfg, db
    if cfg.get("host"):
        threading.Thread(target=poll, args=(cfg,), daemon=True).start()
    server.serve_forever()


if __name__ == "__main__":
    main()
