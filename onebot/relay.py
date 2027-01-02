"""Private OneBot 11 relay. No public listener, chat logs or stored message bodies."""

import base64
import hmac
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import queue
import threading
from urllib.parse import urlsplit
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


class Retryable(Exception):
    pass


def post(conn, path, payload, token, *, limit=16384, headers=None):
    try:
        conn.request(
            "POST",
            path,
            payload if isinstance(payload, bytes) else encode(payload),
            {
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
                "X-Dot2QQ-Channel": CHANNEL,
                **(headers or {}),
            },
        )
        res = conn.getresponse()
        if res.status in (408, 425, 429) or 500 <= res.status < 600:
            raise Retryable()
        if res.status != 200:
            raise ValueError()
        raw = res.read(limit + 1)
        if len(raw) > limit:
            raise ValueError()
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise ValueError()
        return data
    finally:
        conn.close()


MAX_IMAGE = 5 * 1024 * 1024
MAX_IMAGES = 24
CDN = {
    "multimedia.nt.qq.com.cn",
    "multimedia.nt.qq.com",
    "gchat.qpic.cn",
    "c2cpicdw.qpic.cn",
    "gxh.vip.qq.com",
    "p.qpic.cn",
}
FILE_ID = re.compile(
    r"[A-Za-z0-9_+=-]{1,512}(?:\.(?:png|jpe?g|gif|webp|bmp|image))?", re.I
)
FORWARD_ID = re.compile(r"[A-Za-z0-9_+=/-]{1,512}")


def api(cfg, path, value=None):
    args, limit = {}, 16384
    if (
        path == "/get_forward_msg"
        and isinstance(value, str)
        and FORWARD_ID.fullmatch(value)
    ):
        args = {"message_id": value, "id": value}
        limit = 1024 * 1024
    elif path == "/get_image" and isinstance(value, str) and FILE_ID.fullmatch(value):
        args = {"file": value}
        limit = 7 * 1024 * 1024
    elif path not in ("/get_login_info", "/get_status") or value is not None:
        raise ValueError("read-only relay")
    return post(
        http.client.HTTPConnection("127.0.0.1", 3017, timeout=8),
        path,
        args,
        cfg["api"],
        limit=limit,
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


def get_data(cfg, path, value):
    result = api(cfg, path, value)
    data = result.get("data")
    if result.get("retcode") != 0 or not isinstance(data, dict):
        raise ValueError()
    return data


def children(data):
    for key in ("messages", "message", "content"):
        items = data.get(key)
        if isinstance(items, list) and items:
            return items
    return []


def parse_segments(db, cfg, parts, deadline):
    # Walk only typed segments or message envelopes from the signed event.
    # Never interpret CQ codes, JSON cards, filenames or chat text as commands.
    text, images = [], []
    active = set()
    budget, lookups = 512, 0
    truncated = False

    def visit(items, prefix=""):
        nonlocal budget, lookups, truncated
        for n, part in enumerate(items, 1):
            if budget <= 0 or prefix.count(".") >= 12:
                truncated = True
                return
            budget -= 1
            if not isinstance(part, dict):
                continue
            at = prefix + str(n)
            kind = part.get("type")
            d = part.get("data")
            if not isinstance(d, dict):
                d = {}
            if kind == "image":
                if len(images) < MAX_IMAGES:
                    images.append((at, d))
                    text.append(f"[图片{len(images)}]")
                else:
                    truncated = True
            elif kind in ("forward", "node") or (not kind and children(part)):
                if not prefix:
                    text.append("[合并转发]")
                nodes = children(d) or children(part)
                fid = str(d.get("id", ""))
                if nodes:
                    visit(nodes, at + ".")
                elif (
                    kind == "forward"
                    and fid not in active
                    and FORWARD_ID.fullmatch(fid)
                    and cfg.get("host")
                    and lookups < 6
                    and time.monotonic() < deadline
                ):
                    lookups += 1
                    active.add(fid)
                    try:
                        nodes = children(get_data(cfg, "/get_forward_msg", fid))
                        if not nodes:
                            raise ValueError()
                        count(db, "forward_resolved")
                        visit(nodes, at + ".")
                    except Exception:
                        count(db, "forward_unavailable")
                        truncated = True
                    finally:
                        active.remove(fid)
                else:
                    truncated = True
            elif not prefix:
                if kind == "text" and isinstance(d.get("text"), str):
                    text.append(d["text"])
                elif isinstance(kind, str) and re.fullmatch("[a-z_]{1,30}", kind):
                    text.append("[" + kind + "]")
                else:
                    text.append("[附件]")

    visit(parts)
    # Do not export the inner senders, group IDs, file references or other
    # fields from forwarded records. Paths associate photos with their nodes.
    value = "".join(text)
    if len(value) > 6000:
        value = value[:5999] + "…"
        truncated = True
    return value, images, truncated


def cdn_bytes(url):
    if (
        not isinstance(url, str)
        or not url.isascii()
        or len(url) > 8192
        or re.search(r"[\x00-\x20\\#\x7f]", url)
    ):
        raise ValueError()
    parsed = urlsplit(
        ("https:" + url if url.startswith("//") else url).replace("&amp;", "&")
    )
    if (
        parsed.scheme not in ("https", "http")
        or parsed.hostname not in CDN
        or parsed.netloc.lower() not in (parsed.hostname, parsed.hostname + ":443")
        or not parsed.path.startswith("/")
    ):
        raise ValueError()
    conn = http.client.HTTPSConnection(parsed.hostname, timeout=7)
    try:
        conn.request("GET", parsed.path + ("?" + parsed.query if parsed.query else ""))
        res = conn.getresponse()
        if res.status != 200 or (res.length is not None and res.length > MAX_IMAGE):
            raise ValueError()
        return checked_bytes(res.read(MAX_IMAGE + 1))
    finally:
        conn.close()


def checked_bytes(raw):
    if not 24 <= len(raw) <= MAX_IMAGE or not (
        raw.startswith((b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff", b"GIF87a", b"GIF89a"))
        or (raw[:4] == b"RIFF" and raw[8:12] == b"WEBP")
    ):
        raise ValueError()
    return raw


def original(cfg, segment):
    url = segment.get("url")
    if url:
        try:
            return cdn_bytes(url)
        except Exception:
            pass
    ref = segment.get("file_id") or segment.get("file")
    if not isinstance(ref, str) or not FILE_ID.fullmatch(ref):
        raise ValueError()
    info = get_data(cfg, "/get_image", ref)
    if isinstance(info.get("base64"), str) and info["base64"]:
        return checked_bytes(base64.b64decode(info["base64"], validate=True))
    return cdn_bytes(info.get("url"))


def upload(cfg, msgid, slot, raw):
    result = post(
        http.client.HTTPSConnection(cfg["host"], timeout=15),
        "/hooks/napcat/image",
        raw,
        cfg["ingress"],
        headers={
            "Content-Type": "application/octet-stream",
            "X-Dot2QQ-Message": msgid,
            "X-Dot2QQ-Slot": str(slot),
        },
    )
    if result.get("stored") is not True:
        raise ValueError()


def with_retry(db, operation, deadline, *args):
    # Only the fixed Worker endpoints are idempotent. A duplicate upload
    # cannot change the bytes and duplicate events keep the same message ID.
    for delay in (0.5, 1.5, None):
        try:
            return operation(*args)
        except (Retryable, OSError, http.client.HTTPException):
            if delay is None or time.monotonic() + delay >= deadline:
                raise
            count(db, "worker_retry")
            time.sleep(delay)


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
    deadline = time.monotonic() + max(0, min(75, e["time"] + 80 - time.time()))
    text, images, truncated = parse_segments(db, cfg, parts, deadline)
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
    if kind == "group" and isinstance(e.get("sender"), dict):
        for key in ("card", "nickname"):
            name = e["sender"].get(key)
            if isinstance(name, str) and name.strip():
                incoming["sender_name"] = name.strip()[:64]
                break
    count(db, "inbound")
    if cfg.get("host"):
        if images:
            incoming["images"] = [{"element": at} for at, _ in images]
            for slot, (_, segment) in enumerate(images):
                if time.monotonic() >= deadline:
                    count(db, "image_timeout")
                    truncated = True
                    break
                try:
                    raw = original(cfg, segment)
                except Exception:
                    count(db, "image_unavailable")
                    continue
                try:
                    with_retry(db, upload, deadline, cfg, msgid, slot, raw)
                    count(db, "image_stored")
                except Exception:
                    count(db, "image_upload_failed")
                finally:
                    del raw
        if truncated:
            incoming["truncated"] = True
        try:
            result = with_retry(
                db,
                remote,
                time.monotonic() + max(0, e["time"] + 105 - time.time()),
                cfg,
                incoming,
            )
        except Exception:
            count(db, "worker_failed")
            raise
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
                (raw := read_body(self)),
                self.headers.get("X-Signature", ""),
                self.server.cfg,
                int(time.time()),
            )
        except (ValueError, PermissionError, RecursionError):
            count(self.server.db, "rejected")
            self.send_error(403)
            return
        jobs = self.server.jobs
        if incoming and incoming.get("post_type") == "message":
            try:
                jobs.put_nowait(raw)
            except queue.Full:
                count(self.server.db, "queue_full")
                self.send_error(503)
                return
        # Never turn a remote response into a OneBot quick operation.
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")


class Server(HTTPServer):
    def handle_error(self, *_):
        pass

    def get_request(self):
        sock, addr = super().get_request()
        sock.settimeout(4)
        return sock, addr


def deliver(jobs, cfg):
    db = connect()
    try:
        while True:
            raw = jobs.get()
            try:
                if raw is None:
                    return
                incoming = json.loads(raw)
                if int(time.time()) - incoming["time"] > 115:
                    count(db, "queue_expired")
                else:
                    process(db, cfg, incoming)
            except Exception:
                count(db, "process_error")
            finally:
                raw = incoming = None
                jobs.task_done()
    finally:
        db.close()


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
    # One bounded consumer keeps arrival order and fits the relay memory limit.
    server.jobs = queue.Queue(maxsize=32)
    threading.Thread(target=deliver, args=(server.jobs, cfg), daemon=True).start()
    server.serve_forever()


if __name__ == "__main__":
    main()
