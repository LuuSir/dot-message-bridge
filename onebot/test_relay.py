"""Local HTTP test with ephemeral ports, synthetic signed data and mocked QQ."""

import base64
import hmac
import queue
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest import TestCase, main, mock
import time

import relay


class TestRelay(TestCase):
    def setUp(self):
        self.cfg = dict(
            owner=10002,
            bot=10001,
            since=int(time.time()) - 1,
            hook="a" * 40,
            api="b" * 40,
            test_ack=True,
        )
        self.body = dict(
            post_type="message",
            message_type="private",
            sub_type="friend",
            message_id=-18,
            time=int(time.time()),
            user_id=10002,
            self_id=10001,
            message=[{"type": "text", "data": {"text": "synthetic-only"}}],
        )

    def test_private_and_duplicate(self):
        with (
            TemporaryDirectory() as tmp,
            mock.patch.object(relay, "STATE", Path(tmp) / "test.db"),
            mock.patch.object(relay, "api") as api,
            mock.patch.object(
                relay, "remote", return_value={"accepted": True}
            ) as remote,
            relay.Server(("127.0.0.1", 0), relay.Handler) as server,
        ):
            server.cfg = dict(self.cfg, host="test.invalid")

            server.jobs = queue.Queue(maxsize=32)
            consumer = Thread(
                target=relay.deliver, args=(server.jobs, server.cfg), daemon=True
            )
            consumer.start()

            def run():
                server.db = relay.connect()
                try:
                    server.serve_forever(0.05)
                finally:
                    server.db.close()

            thread = Thread(target=run, daemon=True)
            thread.start()
            try:
                for mod, invalid in [
                    ({}, True),
                    ({"user_id": 10004}, False),
                    ({"self_id": 10005}, False),
                    ({"message_type": "group"}, False),
                    ({"time": 1}, False),
                    ({"message": [{"type": "image"}]}, False),
                    ({}, False),
                    ({}, False),
                ]:
                    conn = relay.http.client.HTTPConnection(
                        *server.server_address, timeout=2
                    )
                    raw = json.dumps(dict(self.body, **mod)).encode()
                    sig = hmac.digest(self.cfg["hook"].encode(), raw, "sha1").hex()
                    conn.request(
                        "POST",
                        "/event",
                        iter([raw[:8], raw[8:]]),
                        {"X-Signature": "bad" if invalid else "sha1=" + sig},
                        encode_chunked=True,
                    )
                    res = conn.getresponse()
                    self.assertEqual(res.status, 403 if invalid else 200)
                    if not invalid:
                        self.assertEqual(res.read(), b"{}")
                    conn.close()
            finally:
                server.shutdown()
                thread.join()
                server.jobs.put(None)
                consumer.join(timeout=3)
                self.assertFalse(consumer.is_alive())
            api.assert_not_called()
            self.assertEqual(remote.call_count, 2)
            self.assertEqual(
                {call.args[1]["kind"] for call in remote.call_args_list},
                {"owner", "friend"},
            )
            self.assertEqual(
                set(remote.call_args.args[1]),
                {"text", "id", "time", "kind", "peer", "sender", "images"},
            )
            self.assertNotIn(b"synthetic-only", relay.STATE.read_bytes())

    def test_receive_only(self):
        with mock.patch.object(relay, "post") as post:
            for action in (
                "/send_private_msg",
                "/send_group_msg",
                "/set_friend_add_request",
                "/set_group_add_request",
            ):
                with self.assertRaises(ValueError):
                    relay.api(self.cfg, action)
            post.assert_not_called()
        self.assertFalse(hasattr(relay, "poll"))
        self.assertFalse(hasattr(relay, "send"))

    def test_no_approval_or_actions(self):
        with (
            TemporaryDirectory() as tmp,
            mock.patch.object(relay, "STATE", Path(tmp) / "db"),
            mock.patch.object(relay, "remote") as remote,
            mock.patch.object(relay, "api") as api,
        ):
            db = relay.connect()
            cfg = dict(self.cfg, host="test.invalid")
            for data in [
                dict(post_type="request", request_type="friend", flag="sample"),
                dict(post_type="request", request_type="group", sub_type="invite"),
                dict(post_type="notice", notice_type="group_increase"),
                dict(post_type="message_sent"),
                dict(user_id=cfg["bot"]),
                dict(sub_type="group"),
                dict(message_type="group", group_id=-1),
            ]:
                relay.process(db, cfg, dict(self.body, **data))
            remote.assert_not_called()
            for group in [21001, 21002, 21001]:
                relay.process(
                    db,
                    cfg,
                    dict(
                        self.body, group_id=group, message_type="group", user_id=10007
                    ),
                )
            self.assertEqual(remote.call_count, 2)
            first, second = [c.args[1] for c in remote.call_args_list]
            self.assertNotEqual(first["peer"], second["peer"])
            self.assertEqual(first["kind"], "group")
            self.assertNotIn("user_id", first)
            self.assertEqual(first["text"], "synthetic-only")
            remote.return_value = {"accepted": False, "filtered": True}
            relay.process(
                db,
                cfg,
                dict(
                    self.body,
                    message_id=42,
                    message=[{"type": "text", "data": {"text": "/status"}}],
                ),
            )
            self.assertEqual(
                db.execute("SELECT n FROM stats WHERE k='worker_filtered'").fetchone(),
                (1,),
            )
            api.assert_not_called()
            db.close()

    def test_group_images_and_forward(self):
        png = base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        )
        direct = {
            "type": "image",
            "data": {
                "url": "http://multimedia.nt.qq.com.cn/download?rkey=example&amp;x=1"
            },
        }
        file = {"type": "image", "data": {"file": "1234567890ABCDEF.png"}}
        forward = {"type": "forward", "data": {"id": "123456789012345678"}}
        fallback = {"type": "forward", "data": {"id": "record-2"}}
        inline = {
            "type": "forward",
            "data": {
                "content": [
                    {"sender": {"nickname": "private"}, "message": [direct, forward]}
                ]
            },
        }

        def mock_api(cfg, path, value):
            if path == "/get_image" and value == "1234567890ABCDEF.png":
                data = {"base64": base64.b64encode(png).decode()}
            elif path == "/get_forward_msg" and value == forward["data"]["id"]:
                data = {"messages": [{"message": [file, fallback]}]}
            elif path == "/get_forward_msg" and value == "record-2":
                data = {
                    "message": [
                        {"type": "node", "data": {"content": [], "message": [direct]}}
                    ]
                }
            else:
                raise AssertionError()
            return {"retcode": 0, "data": data}

        with (
            TemporaryDirectory() as tmp,
            mock.patch.object(relay, "STATE", Path(tmp) / "db"),
            mock.patch.object(relay, "api", side_effect=mock_api) as api,
            mock.patch.object(
                relay, "remote", return_value={"accepted": True}
            ) as remote,
            mock.patch.object(relay, "upload") as upload,
            mock.patch.object(relay.http.client, "HTTPSConnection") as https,
        ):
            response = https.return_value.getresponse.return_value
            response.status = 200
            response.length = len(png)
            response.read.return_value = png
            db = relay.connect()
            cfg = dict(self.cfg, host="mock.invalid")
            for i, (parts, paths) in enumerate(
                [
                    ([direct], ["1"]),
                    ([direct, self.body["message"][0], file, direct], ["1", "3", "4"]),
                    ([inline], ["1.1.1", "1.1.2.1.1", "1.1.2.1.2.1.1"]),
                ]
            ):
                e = dict(
                    self.body,
                    message_type="group",
                    group_id=20001,
                    message_id=i,
                    sender={
                        "card": "  群名片  " if i == 0 else " ",
                        "nickname": "昵称",
                    },
                    message=parts,
                )
                relay.process(db, cfg, e)
                relay.process(db, cfg, e)
                body = remote.call_args.args[1]
                self.assertEqual(body["kind"], "group")
                self.assertEqual(body["sender_name"], "群名片" if i == 0 else "昵称")
                self.assertEqual(body["images"], [{"element": path} for path in paths])
                for token in (
                    "url",
                    "rkey",
                    "example",
                    "base64",
                    "1234567890",
                    "private",
                    "20001",
                ):
                    self.assertNotIn(token, json.dumps(body))
                self.assertEqual(
                    [c.args[1:] for c in upload.call_args_list],
                    [(body["id"], slot, png) for slot in range(len(paths))],
                )
                upload.reset_mock()
            self.assertEqual(remote.call_count, 3)
            self.assertEqual(api.call_count, 4)
            https.assert_called_with("multimedia.nt.qq.com.cn", timeout=7)
            https.return_value.request.assert_called_with(
                "GET", "/download?rkey=example&x=1"
            )
            db.close()
            self.assertNotIn(b"rkey", relay.STATE.read_bytes())

    def test_limits_and_partial_failure(self):
        fwd = {"type": "forward", "data": {"id": "loop"}}
        img = {"type": "image", "data": {}}
        with (
            TemporaryDirectory() as tmp,
            mock.patch.object(relay, "STATE", Path(tmp) / "db"),
            mock.patch.object(
                relay, "get_data", return_value={"messages": [fwd, img]}
            ) as api,
            mock.patch.object(
                relay, "remote", return_value={"accepted": True}
            ) as remote,
            mock.patch.object(relay, "upload") as upload,
            mock.patch.object(relay, "original", side_effect=[ValueError(), b"second"]),
        ):
            db = relay.connect()
            cfg = dict(self.cfg, host="mock.invalid")
            relay.process(db, cfg, dict(self.body, message=[fwd, img]))
            body = remote.call_args.args[1]
            self.assertTrue(body["truncated"])
            self.assertEqual(body["images"], [{"element": "1.2"}, {"element": "2"}])
            api.assert_called_once()
            upload.assert_called_once_with(cfg, body["id"], 1, b"second")
            _, images, truncated = relay.parse_segments(
                db, cfg, [img] * 300, time.monotonic() + 2
            )
            self.assertEqual(len(images), 24)
            self.assertTrue(truncated)
            db.close()

    def test_untrusted_images(self):
        with (
            mock.patch.object(relay.http.client, "HTTPSConnection") as https,
            mock.patch.object(relay, "post") as post,
        ):
            for url in (
                "file:///etc/passwd",
                "https://127.0.0.1/a",
                "https://qpic.cn.evil.com/a",
                "https://evil.com@gchat.qpic.cn/a",
                "https://gchat.qpic.cn:3000/a",
                "https://gchat.qpic.cn/a\r\nx:y",
            ):
                with self.assertRaises(ValueError):
                    relay.original(self.cfg, {"url": url, "file": url})
            for path in ("../abc.png", "/tmp/file", "base64://abc"):
                with self.assertRaises(ValueError):
                    relay.api(self.cfg, "/get_image", path)
            post.assert_not_called()
            https.assert_not_called()
            for status, length in [(302, 32), (200, relay.MAX_IMAGE + 1)]:
                res = https.return_value.getresponse.return_value
                res.status = status
                res.length = length
                with self.assertRaises(ValueError):
                    relay.cdn_bytes("https://gchat.qpic.cn/a")
                res.read.assert_not_called()
            with self.assertRaises(ValueError):
                relay.checked_bytes(b"<html>" * 10)

    def test_transient_worker_error_reuses_message_id(self):
        with (
            TemporaryDirectory() as tmp,
            mock.patch.object(relay, "STATE", Path(tmp) / "db"),
            mock.patch.object(relay.time, "sleep"),
            mock.patch.object(
                relay,
                "remote",
                side_effect=[relay.Retryable(), TimeoutError(), {"accepted": True}],
            ) as remote,
        ):
            db = relay.connect()
            relay.process(db, dict(self.cfg, host="mock.invalid"), self.body)
            self.assertEqual(remote.call_count, 3)
            self.assertEqual(
                len({call.args[1]["id"] for call in remote.call_args_list}), 1
            )
            self.assertEqual(
                dict(db.execute("SELECT k,n FROM stats"))["worker_retry"], 2
            )
            db.close()

    def test_worker_only(self):
        cfg = dict(self.cfg, host="test.invalid", ingress="mock-ingress")
        with mock.patch.object(relay, "post") as post:
            relay.remote(cfg, {"example": True})
            self.assertEqual(
                post.call_args.args[1:],
                ("/hooks/napcat", {"example": True}, cfg["ingress"]),
            )


if __name__ == "__main__":
    main()
