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
export function normalize(
  d: Obj,
  env: Env,
  images = new Map<string, string>(),
): BridgeEvent | undefined {
  if (
    !object(d.author) ||
    d.author.bot === true ||
    !validId(d.author.user_openid) ||
    d.author.user_openid !== env.QQ_OPENID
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
  const data: Message = {
    source: "qq",
    user_id: d.author.user_openid,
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
  function walk(node: Obj, depth: number) {
    nodes++;
    const content = clip(node.content);
    if (!depth) data.text = content;
    else if (content) data.parts.push(content);
    if (object(node.ark_data)) {
      const fields = object(node.ark_data.fields) ? node.ark_data.fields : {};
      for (const s of [
        node.ark_data.prompt,
        fields.title,
        fields.desc,
        fields.jump_url,
      ]) {
        const value = clip(s, 4096);
        if (value) data.parts.push(value);
      }
    }
    if (Array.isArray(node.attachments))
      for (const item of node.attachments) {
        if (data.attachments.length >= 24) {
          data.truncated = true;
          break;
        }
        if (object(item)) {
          let image_id: string | undefined;
          if (
            typeof item.url === "string" &&
            item.url.length <= 8192 &&
            ((typeof item.content_type === "string" &&
              /^image\//i.test(item.content_type)) ||
              (typeof item.filename === "string" &&
                /\.gif$/i.test(item.filename)))
          ) {
            image_id =
              "img_" +
              keyId(
                env,
                "image",
                env.app_id,
                data.user_id,
                d.id,
                seq,
                data.attachments.length,
              );
            images.set(image_id, item.url);
          }
          data.attachments.push({
            ...(image_id ? { image_id } : {}),
            name: clip(item.filename, 512),
            type: clip(item.content_type, 128),
            ...(typeof item.size === "number" &&
            Number.isSafeInteger(item.size) &&
            item.size >= 0
              ? { size: item.size }
              : {}),
            ...(typeof item.asr_refer_text === "string"
              ? { transcript: clip(item.asr_refer_text, 8192) }
              : {}),
          });
        }
      }
    if (Array.isArray(node.msg_elements))
      for (const child of node.msg_elements) {
        if (nodes >= 150 || depth >= 8 || !budget) {
          data.truncated = true;
          break;
        }
        if (object(child)) walk(child, depth + 1);
      }
  }
  walk(d, 0);
  if (!data.text && !data.parts.length && !data.attachments.length)
    data.truncated = true;
  return {
    eventId: "evt_" + keyId(env, "qq", env.app_id, data.user_id, d.id, seq),
    name: EVENT,
    timestamp: new Date(d.timestamp).toISOString(),
    data,
    cursor: null,
  };
}

export async function qq(
  req: Request,
  env: Env,
  dispatch: (d: Obj) => Promise<Response>,
  mark: (key: string) => void = () => {},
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
  if (p.op !== 0 || p.t !== "C2C_MESSAGE_CREATE") {
    mark("non_c2c");
    return ack();
  }
  if (
    !object(p.d) ||
    !object(p.d.author) ||
    !validId(p.d.author.user_openid) ||
    p.d.author.bot === true
  ) {
    mark("no_user");
    return ack();
  }
  mark("signed_c2c");
  return dispatch(p.d);
}
