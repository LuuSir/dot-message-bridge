import { test } from "node:test";
import assert from "node:assert/strict";
import { outgoingVoice } from "../src/speech";
import { hasSpeech, type Env } from "../src/common";
import type { Storage } from "../src/storage";
import { sendTools } from "../src/send";
function fixture() {
  const map = new Map<string, string>();
  return {
    env: { AZURE_SPEECH_KEY: "example", AZURE_SPEECH_REGION: "eastasia" },
    get: (k: string) => map.get(k),
    put: (k: string, v: string) => map.set(k, v),
  } as unknown as Storage;
}
test("only configured speech synthesis enables text, uses a fixed Azure host, escapes SSML, counts attempts", async (t) => {
  const db = fixture();
  assert.equal(
    hasSpeech({ ...db.env, AZURE_SPEECH_REGION: "evil.invalid/path" } as Env),
    false,
  );
  assert.ok(
    sendTools(db).some(
      (x) => x.name === "qq_send_voice" && "text" in x.inputSchema.properties,
    ),
  );
  const requests: Request[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (url: string, options: RequestInit) => {
      requests.push(new Request(url, options));
      return new Response("private error", { status: 403 });
    },
  );
  for (let i = 0; i < 20; i++)
    await assert.rejects(
      outgoingVoice(db, { text: "测试<break/>&" }),
      /^Error: tts_http_403$/,
    );
  await assert.rejects(
    outgoingVoice(db, { text: "再试" }),
    /daily_speech_limit/,
  );
  assert.equal(requests.length, 20);
  const r = requests[0];
  assert.equal(
    r.url,
    "https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1",
  );
  assert.equal(r.redirect, "manual");
  assert.equal(r.headers.get("Ocp-Apim-Subscription-Key"), "example");
  assert.match(await r.text(), /AI 合成语音。测试&lt;break\/&gt;&amp;/);
});
test("reject spoofed WAV, oversized uploads, invalid SILK and untrusted URLs", async (t) => {
  const db = fixture();
  const fake = "https://files.oaiusercontent.com/test";
  const audio = (url = fake) => outgoingVoice(db, {}, { download_url: url });
  const bodies = [
    Buffer.from("RIFF"),
    Buffer.from("\x02#!SILK_V3\xff\xffx", "latin1"),
    Buffer.alloc(5_000_001),
  ];
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(new Uint8Array(bodies.shift()!)),
  );
  await assert.rejects(
    audio("https://example.invalid/voice.wav"),
    /untrusted_media_origin/,
  );
  await assert.rejects(audio(), /expected_pcm16/);
  await assert.rejects(audio(), /invalid_qq_silk/);
  await assert.rejects(audio(), /voice_too_large/);
});
