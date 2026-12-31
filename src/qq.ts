import { Buffer } from "node:buffer";
import {
  EVENT,
  keyId,
  minute,
  object,
  readBody,
  response,
  validId,
  type BridgeEvent,
  type Env,
  type Message,
  type Obj,
} from "./common";

import type { FileRef } from "./files";
import type { VoiceRef } from "./voice";
import { mediaUrl } from "./media";
import { allowedGroup, groupKey, chatKind, type Chat } from "./group";
export const ack = () => response({ op: 12, d: 0 });
// Tencent's 32-byte Ed25519 seed is the repeated/truncated UTF-8 AppSecret.
async function keyPair(secret: string) {
  const bytes = Buffer.from(secret);
  if (bytes.length === 0) throw Error("missing bot credential");
  const seed = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) seed[i] = bytes[i % bytes.length];
  const der = Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    seed,
  ]);
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    new Uint8Array(der),
    { name: "Ed25519" },
    true,
    ["sign"],
  );
  const { x } = (await crypto.subtle.exportKey(
    "jwk",
    privateKey,
  )) as JsonWebKey;
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    { x, crv: "Ed25519", kty: "OKP" },
    "Ed25519",
    false,
    ["verify"],
  );
  return { privateKey, publicKey };
}
export async function validation(secret: string, ts: string, token: string) {
  const { privateKey } = await keyPair(secret);
  const signature = await crypto.subtle.sign(
    "Ed25519",
    privateKey,
    new TextEncoder().encode(ts + token),
  );
  return {
    plain_token: token,
    signature: Buffer.from(signature).toString("hex"),
  };
}
export async function verified(
  secret: string,
  raw: Uint8Array,
  ts: string,
  sig: string,
  now = Date.now(),
) {
  if (
    !/^\d{10}$/.test(ts) ||
    Math.abs(Number(ts) * 1000 - now) > 5 * minute ||
    !/^[0-9a-f]{128}$/i.test(sig)
  )
    return false;
  const { publicKey } = await keyPair(secret);
  return crypto.subtle.verify(
    "Ed25519",
    publicKey,
    new Uint8Array(Buffer.from(sig, "hex")),
    new Uint8Array(Buffer.concat([Buffer.from(ts), raw])),
  );
}
function safeUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 8192) return;
  try {
    return mediaUrl(value, "qq");
  } catch {
    return;
  }
}
// QQ can flatten an entire message_type=102 into one string, including
// CDN URLs. Never fetch arbitrary text links or expose CDN query strings.
export function recordImages(text: string, add: (url: string) => void) {
  return text.replace(
    /(?:https?:)?\/\/(?:[\w-]+\.)*(?:qpic\.cn|multimedia\.nt\.qq\.com(?:\.cn)?)(?::443)?\/[^\s<>"'\[\]【】（）()，。；、]+/gi,
    (match, offset: number) => {
      const safe = safeUrl(match.replaceAll("&amp;", "&"));
      if (!safe) return "[媒体地址已隐藏]";
      const u = new URL(safe);
      const context = text.slice(Math.max(0, offset - 140), offset);
      const qpic = u.hostname.endsWith(".qpic.cn");
      const cdn =
        /^(?:[\w-]+\.)?multimedia\.nt\.qq\.com(?:\.cn)?$/.test(u.hostname) &&
        u.pathname === "/download";
      if (
        !(qpic || cdn) ||
        /(?:头像|avatar|语音|视频|voice|video)[^\n]{0,18}$/i.test(context)
      )
        return "[媒体地址已隐藏]";
      if (
        !qpic &&
        !/图片|动图|图像|动画表情|image|photo|picture|\.jpe?g|\.gif|\.png/i.test(
          context,
        ) &&
        !u.searchParams.has("spec")
      )
        return "[媒体地址已隐藏]";
      add(safe);
      return "[图片]";
    },
  );
}
export function normalize(
  d: Obj,
  env: Env,
  images = new Map<string, string>(),
  voices = new Map<string, VoiceRef>(),
  chat: Chat = "direct",
  files = new Map<string, FileRef>(),
): BridgeEvent | undefined {
  if (
    !object(d.author) ||
    d.author.bot === true ||
    !validId(env.QQ_OPENID) ||
    (chat === "direct"
      ? d.author.user_openid !== env.QQ_OPENID
      : !allowedGroup(env, d, chat))
  )
    return;
  if (
    typeof d.id !== "string" ||
    !d.id ||
    d.id.length > 512 ||
    typeof d.timestamp !== "string" ||
    !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(d.timestamp) ||
    !Number.isFinite(Date.parse(d.timestamp))
  )
    return;
  const ext =
    object(d.message_scene) && Array.isArray(d.message_scene.ext)
      ? d.message_scene.ext
      : [];
  const idx = ext
    .find((v: unknown) => typeof v === "string" && v.startsWith("msg_idx="))
    ?.slice(8);
  const seq =
    idx ||
    (typeof d.msg_seq === "number" || typeof d.msg_seq === "string"
      ? String(d.msg_seq)
      : "");
  const group = chat !== "direct";
  const eventId =
    "evt_" +
    (group
      ? keyId(env, "qq-group", groupKey(env), d.id, seq)
      : keyId(env, "qq", env.app_id, env.QQ_OPENID, d.id, seq));
  const data: Message = {
    source: "qq",
    user_id: group
      ? "member_" + keyId(env, groupKey(env), d.author.member_openid)
      : env.QQ_OPENID,
    chat_type: group ? "group" : "direct",
    ...(group
      ? {
          sender_is_owner:
            d.author.member_openid === env.QQ_GROUP_MEMBER_OPENID,
          mentioned: chat === "mention",
          group_id: "grp_" + groupKey(env),
        }
      : {}),
    message_id: d.id,
    message_type: Number.isSafeInteger(d.message_type)
      ? Number(d.message_type)
      : 0,
    text: "",
    parts: [],
    attachments: [],
    truncated: false,
  };
  let budget = 180000,
    nodes = 0;
  function clip(value: unknown, limit = budget) {
    if (typeof value !== "string") return "";
    const bytes = Buffer.byteLength(JSON.stringify(value));
    if (bytes <= Math.min(limit, budget)) {
      budget -= bytes;
      return value;
    }
    data.truncated = true;
    let result = "";
    for (const char of value) {
      const n = Buffer.byteLength(JSON.stringify(char)) - 2;
      if (n > Math.min(limit, budget)) break;
      budget -= n;
      limit -= n;
      result += char;
    }
    return result;
  }
  function push(item: Obj, path: string, preview = false) {
    if (data.attachments.length >= 24) {
      data.truncated = true;
      return;
    }
    const entry: Message["attachments"][number] = {
      name: clip(item.filename, 512),
      type: clip(item.content_type, 128),
      ...(path ? { element: path } : {}),
      ...(Number.isSafeInteger(item.size) && Number(item.size) >= 0
        ? { size: Number(item.size) }
        : {}),
    };
    const index = data.attachments.length;
    const handle = (kind: string) => keyId(env, kind, eventId, index);
    const url = safeUrl(item.url),
      wav = safeUrl(item.voice_wav_url);
    const transcript =
      typeof item.asr_refer_text === "string"
        ? clip(item.asr_refer_text.trim(), 8192)
        : "";
    const filename = typeof item.filename === "string" ? item.filename : "";
    const type = typeof item.content_type === "string" ? item.content_type : "";
    const voice =
      /^(?:voice|audio)(?:$|[/;])/i.test(type) ||
      !!wav ||
      !!transcript ||
      /\.(?:silk|wav|mp3|ogg)$/i.test(filename);
    const image =
      preview ||
      /^(?:image|picture)(?:$|[/;])/i.test(type) ||
      /\.(?:png|jpe?g|webp|gif)$/i.test(filename) ||
      (Number(item.width) > 0 &&
        Number(item.height) > 0 &&
        !/^video/i.test(type)) ||
      (path && !type && url && /\.(?:png|jpe?g|gif|webp)(?:$|\?)/i.test(url));
    if (voice) {
      if (transcript) {
        entry.transcript = transcript;
        entry.transcript_source = "qq";
        const message = clip(
          (path ? "[引用语音转写] " : "[语音转写] ") + transcript,
          8300,
        );
        if (path) data.parts.push(message);
        else if (!data.text.includes(transcript))
          data.text = [data.text.trim(), message].filter(Boolean).join("\n");
      }
      if (wav || url || transcript) {
        entry.audio_id = "aud_" + handle("voice");
        voices.set(entry.audio_id, {
          wav,
          url,
          transcript: transcript || undefined,
        });
      }
      if (!wav && !url)
        entry.availability = transcript ? "transcript_only" : "missing_url";
    } else if (image) {
      if (url) {
        entry.image_id = "img_" + handle("image");
        images.set(entry.image_id, url);
        if (preview) entry.availability = "preview";
      } else entry.availability = item.url ? "unsupported" : "missing_url";
    } else if (
      !/^video/i.test(type) &&
      (filename || /^(?:file|text|application)(?:$|[\/;])/i.test(type))
    ) {
      if (url) {
        entry.file_id = "doc_" + handle("file");
        files.set(entry.file_id, {
          url,
          name: entry.name,
          size: entry.size,
          group,
        });
      } else entry.availability = item.url ? "unsupported" : "missing_url";
    }
    data.attachments.push(entry);
  }
  function walk(node: Obj, path: string, depth: number) {
    nodes++;
    const inline: string[] = [];
    const record =
      node.message_type === 102 ||
      data.message_type === 102 ||
      (depth > 0 &&
        typeof node.content === "string" &&
        /=== 消息|\[消息内容\]/.test(node.content));
    let raw = node.content;
    if (record && typeof raw === "string")
      raw = recordImages(raw, (url) => {
        if (inline.length < 24) inline.push(url);
        else data.truncated = true;
      });
    if (group && typeof raw === "string") {
      const groupSeed = groupKey(env);
      let mentions = 0;
      raw = raw.replace(/<@([a-zA-Z0-9_-]{1,128})>/g, (_, id) => {
        if (id === "all") return "@全体成员";
        if (++mentions > 64) return "@成员";
        return "@成员-" + keyId(env, groupSeed, id).slice(0, 8);
      });
    }
    const content = clip(raw);
    if (!path) data.text = content;
    else if (content) data.parts.push(content);
    const before = data.attachments.length;
    if (Array.isArray(node.attachments)) {
      for (const item of node.attachments) {
        if (data.attachments.length >= 24) {
          data.truncated = true;
          break;
        }
        if (object(item)) push(item, path);
      }
    }
    for (const url of inline) {
      if (data.attachments.length >= 24) {
        data.truncated = true;
        break;
      }
      if (![...images.values()].includes(url))
        push({ content_type: "image", url }, path || "record");
    }
    if (object(node.ark_data)) {
      const fields = object(node.ark_data.fields) ? node.ark_data.fields : {};
      for (const raw of [
        node.ark_data.prompt,
        fields.title,
        fields.desc,
        fields.jump_url,
      ]) {
        const value = clip(raw, 4096);
        if (value) data.parts.push(value);
      }
      if (
        safeUrl(fields.preview) &&
        !data.attachments.slice(before).some((a) => a.image_id)
      ) {
        push(
          { url: fields.preview, content_type: "image", filename: "preview" },
          path || "card",
          true,
        );
      }
    }
    if (Array.isArray(node.msg_elements)) {
      let n = 0;
      for (const child of node.msg_elements) {
        if (nodes >= 150 || depth >= 8) {
          data.truncated = true;
          break;
        }
        n++;
        if (object(child))
          walk(child, path ? path + "." + n : String(n), depth + 1);
      }
    }
    if (
      data.attachments.length === before &&
      data.attachments.length < 24 &&
      /\[(?:图片|动画表情|动图|image)\]/i.test(content)
    ) {
      data.attachments.push({
        name: "",
        type: "image",
        availability: "placeholder",
        ...(path ? { element: path } : {}),
      });
    }
  }
  walk(d, "", 0);
  if (!data.text && !data.parts.length && !data.attachments.length)
    data.truncated = true;
  return {
    eventId,
    name: EVENT,
    timestamp: new Date(d.timestamp).toISOString(),
    data,
    cursor: null,
  };
}

export async function qq(
  req: Request,
  env: Env,
  dispatch: (d: Obj, chat: Chat) => Promise<Response>,
  mark: (key: string) => void = () => {},
  relation?: (kind: string, d: Obj) => Promise<Response>,
) {
  if (!env.app_id || !env.app_secret)
    return response({ error: "unconfigured" }, 503);
  const app = req.headers.get("X-Bot-Appid");
  if (app !== null && app !== env.app_id) {
    mark("wrong_app_id");
    return response({ error: "appid" }, 401);
  }
  const raw = await readBody(req, 512 * 1024);
  let p: unknown;
  try {
    p = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return response({ error: "json" }, 400);
  }
  if (!object(p)) return response({ error: "payload" }, 400);
  if (p.op === 13) {
    // The unsigned challenge must never sign an arbitrary JSON dispatch.
    if (!object(p.d)) return response({ error: "challenge" }, 400);
    const { plain_token: t, event_ts: ts } = p.d;
    if (
      typeof t !== "string" ||
      !/^[a-zA-Z0-9_+.=/-]{1,256}$/.test(t) ||
      !["number", "string"].includes(typeof ts) ||
      !/^\d{10}(?:\d{3})?$/.test(String(ts))
    ) {
      mark("invalid_challenge");
      return response({ error: "challenge" }, 400);
    }
    const result = await validation(env.app_secret, String(ts), t);
    mark(app ? "challenge_signed" : "challenge_no_app_header");
    return response(result);
  }
  if (
    !(await verified(
      env.app_secret,
      raw,
      req.headers.get("X-Signature-Timestamp") ?? "",
      req.headers.get("X-Signature-Ed25519") ?? "",
    ))
  ) {
    mark("invalid_signature");
    return response({ error: "signature" }, 401);
  }
  if (p.op !== 0 || !object(p.d)) return ack();
  if (
    relation &&
    typeof p.t === "string" &&
    ["GROUP_ADD_ROBOT", "GROUP_DEL_ROBOT", "FRIEND_ADD", "FRIEND_DEL"].includes(
      p.t,
    )
  )
    return relation(p.t, p.d);
  const chat = chatKind(p.t, p.d);
  if (!chat) return ack();
  mark(chat === "direct" ? "signed_c2c" : "signed_group");
  return dispatch(p.d, chat);
}
