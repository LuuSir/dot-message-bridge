import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHmac, sign, createPrivateKey } from "node:crypto";
import { normalize, validation, verified, qq } from "../src/qq";
import { validSecret, signature, target, post } from "../src/webhook";
import { hash, random, seal, unseal, type Env } from "../src/common";

const env = {
  BRIDGE_KEY: "ab".repeat(32),
  app_id: "11111111",
  // Public test vector from Tencent’s QQ webhook signing documentation.
  app_secret: "DG5g3B4j9X2KOErG",
  QQ_OPENID: "test_owner",
} as Env;
const fixture = {
  author: { user_openid: env.QQ_OPENID },
  id: "test-message",
  timestamp: "2026-10-14T05:01:02+08:00",
  content: "🌊",
};
const secret = "whsec_" + Buffer.alloc(32, 7).toString("base64");
test("Tencent published op13 vector", async () => {
  const result = await validation(
    env.app_secret,
    "1725442341",
    "Arq0D5A61EgUu4OxUvOp",
  );
  assert.equal(
    result.signature,
    "87befc99c42c651b3aac0278e71ada338433ae26fcb24307bdc5ad38c1adc2d01bcfcadc0842edac85e85205028a1132afe09280305f13aa6909ffc2d652c706",
  );
});
test("Independently signed QQ dispatch covers exact bytes and expires", async () => {
  const raw = Buffer.from('{ "op": 0,"d": {}, "t": "GATEWAY_EVENT_NAME"}');
  const secret = "test-message-key";
  const key = createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.from(secret.repeat(2)),
    ]),
    format: "der",
    type: "pkcs8",
  });
  const sig = sign(
    null,
    Buffer.concat([Buffer.from("1725442341"), raw]),
    key,
  ).toString("hex");
  const check = (body: Buffer, time = 1725442341000) =>
    verified(secret, body, "1725442341", sig, time);
  assert.equal(await check(raw), true);
  assert.equal(
    await check(Buffer.from(JSON.stringify(JSON.parse(raw.toString())))),
    false,
  );
  assert.equal(await check(raw, 1725442741000), false);
});
test("op13 does not sign a dispatch and rejects mismatched application", async () => {
  for (const [token, app] of [
    ['{"op":0}', env.app_id],
    ["foo", "foreign"],
  ]) {
    const req = new Request("https://worker.test/qq/webhook", {
      method: "POST",
      headers: { "X-Bot-Appid": app },
      body: JSON.stringify({
        op: 13,
        d: { plain_token: token, event_ts: "1725442341" },
      }),
    });
    assert.ok((await qq(req, env, async () => assert.fail())).status >= 400);
  }
});
test("allowlist excludes unpaired, foreign, bot, or missing user_openid", () => {
  for (const author of [
    { user_openid: "other" },
    { user_openid: env.QQ_OPENID, bot: true },
    { id: env.QQ_OPENID },
    {},
  ])
    assert.equal(normalize({ ...fixture, author }, env), undefined);
  assert.equal(normalize(fixture, { ...env, QQ_OPENID: undefined }), undefined);
});
test("dedup uses QQ msg_idx and falls back to msg_seq", () => {
  const event = (index: string, seq = 1) =>
    normalize(
      {
        ...fixture,
        msg_seq: seq,
        message_scene: { ext: ["msg_idx=" + index, "auth_token=XYZ"] },
      },
      env,
    )!;
  assert.equal(event("a").eventId, event("a", 2).eventId);
  assert.notEqual(event("a").eventId, event("b").eventId);
  assert.notEqual(event("").eventId, event("", 2).eventId);
  assert.equal(event("a").timestamp, "2026-10-13T21:01:02.000Z");
  assert.ok(!JSON.stringify(event("a")).includes("XYZ"));
});
test("forwarded nested messages and attachments omit URLs and usernames", () => {
  const event = normalize(
    {
      ...fixture,
      message_type: 102,
      msg_elements: [
        {
          content: "A",
          msg_elements: [
            {
              content: "B",
              attachments: [
                {
                  filename: "notes.png",
                  content_type: "image/png",
                  url: "private",
                },
              ],
            },
          ],
        },
      ],
      author: { ...fixture.author, username: "private" },
    },
    env,
  )!;
  assert.deepEqual(event.data.parts, ["A", "B"]);
  assert.equal(event.data.attachments[0].name, "notes.png");
  assert.ok(!JSON.stringify(event).includes("private"));
});
test("large messages preserve scalar boundaries and fit webhook size", () => {
  const e = normalize({ ...fixture, content: "🌊".repeat(70000) }, env)!;
  assert.ok(e.data.truncated && !e.data.text.includes("�"));
  assert.ok(Buffer.byteLength(JSON.stringify(e)) <= 262144);
});
test("only public HTTPS OpenAI hostnames are eligible", () => {
  for (const url of [
    "http://chatgpt.com/a",
    "https://127.0.0.1/a",
    "https://[::1]/a",
    "https://10.0.0.1/a",
    "https://attacker.test/a",
    "https://evilchatgpt.com/a",
    "https://chatgpt.com.attacker.test/a",
    "https://x@chatgpt.com/a",
    "https://chatgpt.com:8443/a",
    "https://chatgpt.com/a#frag",
    "https://chatgpt.com\\@attacker.test/a",
  ])
    assert.throws(() => target(url));
  assert.equal(target("https://chatgpt.com/cb"), "https://chatgpt.com/cb");
});
test("signing key lengths and canonical encoding", () => {
  for (const length of [0, 16, 23, 24, 30, 64, 65])
    assert.equal(
      validSecret("whsec_" + Buffer.alloc(length).toString("base64")),
      length >= 24 && length <= 64,
    );
  assert.ok(!validSecret("whsec_" + random() + "!"));
});
test("rotation signs identical bytes with both keys, blocks redirects", async () => {
  const next = "whsec_" + Buffer.alloc(24, 5).toString("base64");
  const body = '{"content":"晚安"}';
  const r = await post(
    {
      url: "https://chatgpt.com/sub",
      secret: next,
      previous: secret,
      rotateUntil: Date.now() + 10000,
    },
    "s",
    "event",
    body,
    async (url, init) => {
      assert.equal(init.redirect, "manual");
      assert.equal(init.body, body);
      const headers = new Headers(init.headers),
        ts = headers.get("webhook-timestamp");
      assert.equal(
        headers.get("webhook-signature"),
        [next, secret]
          .map(
            (k) =>
              "v1," +
              createHmac("sha256", Buffer.from(k.slice(6), "base64"))
                .update("event." + ts + "." + body)
                .digest("base64"),
          )
          .join(" "),
      );
      return new Response(null, { status: 302 });
    },
  );
  assert.equal(r.status, 302);
  assert.equal(
    (
      await post(
        { url: "https://chatgpt.com/sub", secret },
        "s",
        "event",
        "x".repeat(262145),
        async () => assert.fail(),
      )
    ).status,
    413,
  );
});
test("sealed records reject wrong context and do not expose content", () => {
  const encrypted = seal(env, "abc", fixture);
  assert.ok(!encrypted.includes("test_owner"));
  assert.deepEqual(unseal(env, "abc", encrypted), fixture);
  assert.throws(() => unseal(env, "other", encrypted));
});
