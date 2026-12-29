import { Buffer } from "node:buffer";
import {
  day,
  hasSpeech,
  principal,
  readBody,
  TooLarge,
  unseal,
  type Obj,
} from "./common";
import { mediaBytes, mediaFailure, MediaError } from "./media";
import type { Storage } from "./storage";
import type { VoiceRef } from "./voice";

const maxBytes = 5_000_000;
const maxSeconds = 30;
const silkHeader = Buffer.from("\x02#!SILK_V3");
function checkSilk(bytes: Buffer) {
  if (!bytes.subarray(0, 10).equals(silkHeader) || bytes.length < 13)
    throw new MediaError("invalid_qq_silk");
  let frames = 0;
  for (let at = 10; at < bytes.length;) {
    if (at + 2 > bytes.length) throw new MediaError("invalid_qq_silk");
    const n = bytes.readUInt16LE(at);
    at += 2 + n;
    if (!n || n > 1024 || at > bytes.length)
      throw new MediaError("invalid_qq_silk");
    if (++frames > maxSeconds * 50) throw new MediaError("voice_over_30s");
  }
  return bytes;
}

// Validate and downmix PCM before passing it to the encoder. Streaming TTS
// WAV headers can have a placeholder size on their final data chunk.
function pcm(wav: Buffer) {
  const invalid = new MediaError("expected_pcm16_wav_or_qq_silk");
  if (
    wav.length < 44 ||
    wav.toString("ascii", 0, 4) !== "RIFF" ||
    wav.toString("ascii", 8, 12) !== "WAVE"
  )
    throw invalid;
  let channels = 0,
    rate = 0;
  for (let i = 12; i + 8 <= wav.length;) {
    const tag = wav.toString("ascii", i, i + 4),
      n = wav.readUInt32LE(i + 4);
    i += 8;
    if (tag === "fmt ") {
      if (
        n < 16 ||
        i + n > wav.length ||
        wav.readUInt16LE(i) !== 1 ||
        wav.readUInt16LE(i + 14) !== 16
      )
        throw invalid;
      channels = wav.readUInt16LE(i + 2);
      rate = wav.readUInt32LE(i + 4);
      if (![1, 2].includes(channels) || rate < 8000 || rate > 48000)
        throw invalid;
    }
    if (tag === "data") {
      const size = n === 0xffffffff || n === 0x7fffffff ? wav.length - i : n;
      if (!channels || size % (2 * channels) || i + size > wav.length)
        throw invalid;
      const samples = size / (channels * 2);
      if (samples > rate * maxSeconds) throw new MediaError("voice_over_30s");
      if (samples < rate / 50) throw new MediaError("voice_too_short");
      const hz = [8000, 12000, 16000, 24000].includes(rate) ? rate : 24000;
      const count = Math.ceil((samples * hz) / rate);
      const mono = Buffer.alloc(Math.ceil(count / (hz / 50)) * (hz / 50) * 2);
      const sample = (pos: number) => {
        const p = i + pos * channels * 2,
          first = wav.readInt16LE(p);
        return channels === 1 ? first : (first + wav.readInt16LE(p + 2)) / 2;
      };
      for (let j = 0; j < count; j++) {
        const pos = (j * rate) / hz,
          a = Math.floor(pos),
          delta = pos - a;
        mono.writeInt16LE(
          Math.round(
            sample(a) * (1 - delta) +
              sample(Math.min(a + 1, samples - 1)) * delta,
          ),
          j * 2,
        );
      }
      return { mono, hz };
    }
    i += n + (n % 2);
  }
  throw invalid;
}
async function asSilk(data: Buffer) {
  if (data.subarray(0, 10).equals(silkHeader)) return checkSilk(data);
  const { mono, hz } = pcm(data);
  try {
    const { encode } = await import("../.generated/silk.mjs");
    const encoded = await encode(mono, hz);
    return checkSilk(Buffer.from(encoded.data));
  } catch {
    throw new MediaError("silk_encoding_failed");
  }
}

async function speak(db: Storage, text: string) {
  if (!hasSpeech(db.env))
    throw new MediaError("speech_synthesis_not_configured");
  const key = "tts:" + new Date().toISOString().slice(0, 10);
  const count = Number(db.get(key) ?? 0);
  if (count >= 20) throw new MediaError("daily_speech_limit");
  db.put(key, String(count + 1), 2 * day);
  const escaped = text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const r = await fetch(
    "https://" +
      db.env.AZURE_SPEECH_REGION +
      ".tts.speech.microsoft.com/cognitiveservices/v1",
    {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
      headers: {
        "Content-Type": "application/ssml+xml",
        "Ocp-Apim-Subscription-Key": db.env.AZURE_SPEECH_KEY!,
        "X-Microsoft-OutputFormat": "riff-24khz-16bit-mono-pcm",
        "User-Agent": "DotMessageBridge",
      },
      body:
        '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN"><voice name="zh-CN-XiaoxiaoNeural">AI 合成语音。' +
        escaped +
        "</voice></speak>",
    },
  );
  if (!r.ok) {
    await r.body?.cancel();
    throw new MediaError("tts_http_" + r.status);
  }
  return readBody(r, maxBytes);
}
export async function outgoingVoice(db: Storage, args: Obj, file?: Obj) {
  try {
    if (typeof args.text === "string")
      return await asSilk(await speak(db, args.text));
    if (file)
      return await asSilk(
        await mediaBytes(file.download_url as string, "chatgpt", maxBytes),
      );
    const key = "voice:" + principal(db.env) + ":" + args.audio_id;
    const saved = db.get(key);
    if (!saved) throw new MediaError("voice_expired_or_not_found");
    const ref = unseal<VoiceRef>(db.env, key, saved);
    let reason = "missing_voice_url";
    for (const url of new Set([ref.url, ref.wav])) {
      if (!url) continue;
      try {
        const bytes = await asSilk(await mediaBytes(url, "qq", maxBytes));
        if (!db.get(key)) throw new MediaError("voice_expired_or_not_found");
        return bytes;
      } catch (e) {
        reason = e instanceof TooLarge ? "voice_too_large" : mediaFailure(e);
      }
    }
    throw new MediaError(reason);
  } catch (e) {
    if (e instanceof TooLarge) throw new MediaError("voice_too_large");
    throw e;
  }
}

// Tencent sometimes supplies the original SILK recording without a WAV URL.
export async function wavFromSilk(input: Buffer) {
  checkSilk(input);
  const { decode } = await import("../.generated/silk.mjs");
  const { data } = await decode(input, 16000);
  if (!data.length || data.length > maxSeconds * 32000)
    throw new MediaError("invalid_qq_silk");
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(data.length + 36, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}
