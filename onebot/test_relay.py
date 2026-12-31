"""Local HTTP test with ephemeral ports, synthetic signed data and mocked QQ."""

import hmac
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
            api.assert_not_called()
            self.assertEqual(remote.call_count, 2)
            self.assertEqual(
                {call.args[1]["kind"] for call in remote.call_args_list},
                {"owner", "friend"},
            )
            self.assertEqual(
                set(remote.call_args.args[1]),
                {"text", "id", "time", "kind", "peer", "sender"},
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
