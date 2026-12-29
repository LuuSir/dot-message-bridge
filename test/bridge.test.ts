import assert from "node:assert/strict";
import { test } from "node:test";
import { normalize, recordImages } from "../src/qq";
import { allowedGroup, chatKind, eligible, matchesFilter } from "../src/group";
import { audioMime } from "../src/voice";
import type { Env } from "../src/common";
const env = {
  BRIDGE_KEY: "de".repeat(32),
  app_id: "bot-id",
  QQ_OPENID: "owner-id",
  OWNER_PASSWORD: "x".repeat(40),
  QQ_GROUP_OPENID: "test-group",
  QQ_GROUP_MEMBER_OPENID: "owner-member",
  QQ_GROUP_MODE: "all",
} as Env;
const base = {
  author: { user_openid: env.QQ_OPENID },
  id: "msg1",
  timestamp: "2026-12-29T12:00:00Z",
};
const group = {
  ...base,
  group_openid: env.QQ_GROUP_OPENID,
  author: { member_openid: "another-member" },
};
test("only paired group, both event kinds, owner and subscription filters", () => {
  assert.equal(chatKind("GROUP_AT_MESSAGE_CREATE", group), "mention");
  assert.equal(chatKind("GROUP_MESSAGE_CREATE", group), "group");
  assert.equal(
    chatKind("GROUP_MESSAGE_CREATE", {
      ...group,
      mentions: [{ is_you: true }],
    }),
    "mention",
  );
  assert.equal(
    chatKind("GROUP_MESSAGE_CREATE", {
      ...group,
      author: { ...group.author, bot: true },
    }),
    undefined,
  );
  assert.equal(
    allowedGroup(env, { ...group, group_openid: "other-group" }, "mention"),
    false,
  );
  assert.equal(
    allowedGroup({ ...env, QQ_GROUP_MODE: "mentions" }, group, "group"),
    false,
  );
  assert.equal(
    allowedGroup({ ...env, QQ_GROUP_MODE: "mentions" }, group, "mention"),
    true,
  );
  assert.equal(
    allowedGroup({ ...env, QQ_GROUP_MODE: undefined }, group, "mention"),
    false,
  );
  const g = normalize(group, env, undefined, undefined, "group")!;
  const at = normalize(group, env, undefined, undefined, "mention")!;
  assert.equal(g.eventId, at.eventId);
  assert.notEqual(g.eventId, normalize(base, env)!.eventId);
  assert.equal(g.data.sender_is_owner, false);
  assert.ok(!JSON.stringify(g).includes("another-member"));
  assert.equal(eligible(env, g.data), true);
  assert.equal(
    eligible({ ...env, QQ_GROUP_OPENID: "other-group" }, g.data),
    false,
  );
  assert.equal(eligible({ ...env, QQ_GROUP_MODE: "mentions" }, g.data), false);
  assert.equal(matchesFilter(g.data, { chat_type: "direct" }, env), false);
  assert.equal(matchesFilter(g.data, { source: "qq" }, env), true);
  assert.equal(matchesFilter(g.data, { user_id: env.QQ_OPENID }, env), false);
});
test("flattened records replace Tencent media links but never fetch arbitrary links", () => {
  const urls = new Map<string, string>();
  const content =
    "=== 消息 1 ===\n[消息内容] 图片 1： https://multimedia.nt.qq.com.cn/download?appid=1&amp;rkey=hidden&spec=0\n[图片] //example.qpic.cn/a?key=hidden\nhttps://example.org/news";
  const { data } = normalize(
    { ...base, message_type: 102, content },
    env,
    urls,
  )!;
  assert.equal(urls.size, 2);
  assert.equal(data.attachments.length, 2);
  assert.equal(new Set(data.attachments.map((a) => a.image_id)).size, 2);
  assert.ok(!JSON.stringify(data).includes("hidden"));
  assert.ok(data.text.includes("example.org"));
  assert.ok([...urls.values()][0].includes("&rkey="));
  const plain = normalize({ ...base, content }, env)!;
  assert.equal(
    plain.data.attachments.some((a) => a.image_id),
    false,
  );
  recordImages(
    "图片 https://example.qpic.cn.bad.test/a [图片] https://example.org/b",
    () => assert.fail(),
  );
});
test("images in nested records, previews, missing data, and quoted speech", () => {
  const voices = new Map(),
    images = new Map();
  const url = "https://mock.qpic.cn/test";
  const { data } = normalize(
    {
      ...base,
      message_type: 102,
      msg_elements: [
        {
          msg_elements: [
            {
              attachments: [{ filename: "my.JPEG", content_type: "file", url }],
            },
          ],
        },
        { ark_data: { fields: { preview: url + "2" } } },
        { content: "[图片]" },
        {
          attachments: [
            { content_type: "image/png" },
            {
              content_type: "voice",
              asr_refer_text: "一句话",
              voice_wav_url: "https://audio.qq.com/v.wav",
            },
          ],
        },
      ],
    },
    env,
    images,
    voices,
  )!;
  assert.equal(images.size, 2);
  assert.equal(data.attachments[0].element, "1.1");
  assert.equal(data.attachments[1].availability, "preview");
  assert.equal(data.attachments[2].availability, "placeholder");
  assert.equal(data.attachments[3].availability, "missing_url");
  assert.equal(data.attachments[4].transcript_source, "qq");
  assert.equal(voices.size, 1);
  assert.ok(!data.text.includes("一句话"));
  assert.ok(data.parts.some((s) => s.includes("一句话")));
  assert.ok(!JSON.stringify(data).includes("https:"));
});
test("voice transcript and audio handle, no unsupported hosts or invented ASR", () => {
  const voices = new Map();
  const data = normalize(
    {
      ...base,
      attachments: [
        {
          content_type: "voice",
          voice_wav_url: "//voice.qq.com/v.wav",
          asr_refer_text: "测试语音",
        },
        { content_type: "voice", url: "https://foreign.test/secret" },
      ],
    },
    env,
    undefined,
    voices,
  )!.data;
  assert.equal(data.text, "[语音转写] 测试语音");
  assert.ok(data.attachments[0].audio_id?.startsWith("aud_"));
  assert.equal(voices.size, 1);
  assert.ok(!JSON.stringify(data).includes("v.wav"));
  assert.equal(data.attachments[1].audio_id, undefined);
  assert.throws(() => audioMime(Buffer.from("#!SILK_V3")), /silk_without_wav/);
  assert.throws(() => audioMime(Buffer.from("<html>")), /unsupported_voice/);
});
