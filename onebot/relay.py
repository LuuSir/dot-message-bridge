"""Private OneBot 11 relay. No public listener, chat logs or stored message bodies."""

import hmac
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import sqlite3
import time

CHANNEL = "napcat-onebot-experimental"
CONFIG = Path("/run/relay.json")
STATE = Path("/state/relay.sqlite")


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


def api(cfg, path):
    if path not in ("/get_login_info", "/get_status"):
        raise ValueError("read-only relay")
    return post(
        http.client.HTTPConnection("127.0.0.1", 3017, timeout=8),
        path,
        {},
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


def remote(cfg, payload):
    return post(
        http.client.HTTPSConnection(cfg["host"], timeout=10),
        "/hooks/napcat",
        payload,
        cfg["ingress"],
    )


def connect():
    db = sqlite3.connect(STATE, timeout=4)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS seen(k TEXT PRIMARY KEY, ts INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS stats(k TEXT PRIMARY KEY, n INTEGER, updated INTEGER);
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


def process(db, cfg, e):
    # Invitations, friend requests, notices and self echoes stay local to QQ.
    if e.get("post_type") != "message":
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
    if target <= 0:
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
    if cfg.get("host"):
        result = remote(cfg, incoming)
        if result.get("filtered") is True:
            count(db, "worker_filtered")
        else:
            count(
                db, "forwarded" if result.get("accepted") is True else "no_subscription"
            )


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
        or len(cfg["ingress"]) < 32
    ):
        raise SystemExit("invalid worker configuration")
    db = connect()
    if sys.argv[1:] == ["status"]:
        print(
            json.dumps(
                {
                    "online": ready(cfg),
                    "worker": bool(cfg.get("host")),
                    "receive_only": True,
                    "stats": dict(db.execute("SELECT k,n FROM stats")),
                }
            )
        )
        return
    server = Server(("127.0.0.1", 3018), Handler)
    server.cfg, server.db = cfg, db
    server.serve_forever()


if __name__ == "__main__":
    main()
