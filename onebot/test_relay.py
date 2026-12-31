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
            mock.patch.object(relay, "send", return_value="sent") as send,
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
            send.assert_called_once_with(server.cfg, relay.ACK)
            remote.assert_called_once()
            self.assertEqual(
                set(remote.call_args.args[2]),
                {"text", "id", "time", "kind", "peer", "sender"},
            )
            self.assertNotIn(b"synthetic-only", relay.STATE.read_bytes())

    def test_owner_only(self):
        with (
            mock.patch.object(relay, "ready", return_value=True),
            mock.patch.object(relay, "api") as api,
        ):
            api.return_value = {
                "retcode": 0,
                "status": "ok",
                "data": {"message_id": 99},
            }
            self.assertEqual(relay.send(self.cfg, "sample"), "sent")
            self.assertEqual(api.call_args.args[2]["user_id"], self.cfg["owner"])
            api.side_effect = TimeoutError
            self.assertEqual(relay.send(self.cfg, "sample"), "unknown")
            self.assertEqual(api.call_count, 2)

    def test_approval_gate(self):
        with (
            mock.patch.object(relay, "STATE", ":memory:"),
            mock.patch.object(relay, "ready", return_value=True),
            mock.patch.object(relay, "send", return_value="sent"),
            mock.patch.object(
                relay, "remote", return_value={"accepted": True}
            ) as remote,
            mock.patch.object(
                relay, "api", return_value={"status": "ok", "retcode": 0}
            ) as api,
        ):
            db = relay.connect()
            cfg = dict(self.cfg, host="test.invalid")
            req = dict(
                self.body,
                post_type="request",
                request_type="group",
                sub_type="invite",
                group_id=20001,
                flag="example",
            )
            group = dict(self.body, user_id=60001, group_id=20001, message_type="group")

            def owner(text, seq=111):
                return dict(
                    self.body,
                    message_id=seq,
                    message=[{"type": "text", "data": {"text": text}}],
                )

            def publish(x):
                relay.process(db, cfg, x)

            publish(group)
            publish(dict(req, user_id=10003))
            self.assertEqual(
                db.execute("SELECT count(*) FROM pending").fetchone()[0], 0
            )
            publish(req)
            publish(req)
            code = db.execute("SELECT code FROM pending").fetchone()[0]
            publish(dict(owner("同意 " + code), user_id=10003))
            api.assert_not_called()
            remote.assert_not_called()
            publish(owner("同意 " + code))
            publish(owner("同意 " + code))
            api.assert_called_once_with(
                cfg,
                "/set_group_add_request",
                {"flag": "example", "approve": True, "sub_type": "invite"},
            )
            publish(dict(group, time=int(time.time())))
            self.assertEqual(remote.call_args.args[2]["kind"], "group")
            publish(owner("关闭订阅 群 20001", 112))
            publish(dict(group, message_id=123))
            self.assertEqual(remote.call_count, 1)
            publish(dict(req, request_type="friend", user_id=10003, flag="foo"))
            code = db.execute("SELECT code FROM pending").fetchone()[0]
            publish(owner("拒绝 " + code, 113))
            api.assert_called_with(
                cfg, "/set_friend_add_request", {"flag": "foo", "approve": False}
            )
            publish(dict(self.body, user_id=10003))
            self.assertEqual(remote.call_count, 1)
            publish(
                dict(
                    self.body,
                    post_type="notice",
                    notice_type="friend_add",
                    user_id=10004,
                )
            )
            publish(dict(self.body, user_id=10004))
            self.assertEqual(remote.call_count, 1)
            code = db.execute("SELECT code FROM pending").fetchone()[0]
            publish(owner("待审批", 114))
            publish(owner("同意 " + code, 115))
            self.assertEqual(api.call_count, 2)
            publish(dict(self.body, user_id=10004, time=int(time.time())))
            self.assertEqual(remote.call_count, 2)
            publish(owner("订阅列表", 116))
            publish(owner("关闭订阅 好友 10004", 117))
            publish(dict(self.body, user_id=10004, message_id=892))
            self.assertEqual(remote.call_count, 2)
            notice = dict(
                req,
                post_type="notice",
                notice_type="group_increase",
                user_id=10001,
                operator_id=10002,
            )
            publish(notice)
            code = db.execute("SELECT code FROM pending").fetchone()[0]
            publish(owner("同意 " + code, 118))
            publish(dict(group, time=int(time.time()), message_id=789))
            publish(dict(notice, notice_type="group_decrease"))
            publish(dict(group, time=int(time.time()), message_id=790))
            self.assertEqual(remote.call_count, 3)
            self.assertEqual(api.call_count, 2)
            db.close()

    def test_timeout_and_api_error_keep_channel_closed(self):
        with (
            mock.patch.object(relay, "STATE", ":memory:"),
            mock.patch.object(relay, "send", return_value="sent"),
            mock.patch.object(
                relay, "api", return_value={"status": "failed", "retcode": 100}
            ) as api,
            mock.patch.object(relay, "ready", return_value=True),
        ):
            db = relay.connect()
            for index in range(2):
                req = dict(
                    self.body,
                    post_type="request",
                    request_type="friend",
                    user_id=10009,
                    flag=5555 + index,
                )
                relay.process(db, self.cfg, req)
                code = db.execute("SELECT code FROM pending").fetchone()[0]
                if index == 0:
                    with db:
                        db.execute("UPDATE pending SET until=1")
                relay.process(
                    db,
                    self.cfg,
                    dict(
                        self.body,
                        message_id=index,
                        message=[{"type": "text", "data": {"text": "同意 " + code}}],
                    ),
                )
                self.assertEqual(
                    db.execute("SELECT count(*) FROM channels").fetchone()[0], 0
                )
            self.assertEqual(api.call_count, 1)
            db.close()


if __name__ == "__main__":
    main()
