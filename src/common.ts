import { Buffer } from "node:buffer";
import {
  createHmac,
  createHash,
  randomBytes,
  timingSafeEqual,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
export interface Env {
  BRIDGE: DurableObjectNamespace;
  ONEBOT_INGRESS?: string;
  QQ_ACCESS_MODE?: string;
  app_id: string;
  app_secret: string;
  BRIDGE_KEY: string;
  AZURE_SPEECH_KEY?: string;
  AZURE_SPEECH_REGION?: string;
  OWNER_PASSWORD?: string;
  QQ_OPENID?: string;
  QQ_GROUP_MODE?: string;
  QQ_GROUP_REPLIES?: string;
  QQ_GROUP_OPENID?: string;
  QQ_GROUP_MEMBER_OPENID?: string;
  PUBLIC_ORIGIN: string;
  SETUP_KEY?: string;
}
export const hasSpeech = (env: Env) =>
  !!env.AZURE_SPEECH_KEY &&
  /^[a-z][a-z0-9]{1,31}$/.test(env.AZURE_SPEECH_REGION ?? "");
export const EVENT = "message.received";
export const minute = 60_000,
  day = 1440 * minute;
export type Obj = Record<string, unknown>;
export const object = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const random = () => randomBytes(32).toString("base64url");
export const hash = (s: string) =>
  createHash("sha256").update(s).digest("base64url");
export function same(a: string, b: string) {
  return timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
}
export const keyId = (env: Env, ...parts: unknown[]) =>
  createHmac("sha256", Buffer.from(env.BRIDGE_KEY, "hex"))
    .update(JSON.stringify(parts))
    .digest("base64url");
export const configured = (env: Env) =>
  !!(
    env.OWNER_PASSWORD &&
    env.OWNER_PASSWORD.length >= 20 &&
    env.QQ_OPENID &&
    validId(env.QQ_OPENID)
  );
export const validId = (s: unknown): s is string =>
  typeof s === "string" && /^[a-zA-Z0-9_-]{4,128}$/.test(s);
export const principal = (env: Env) =>
  keyId(
    env,
    "owner",
    env.app_id,
    env.QQ_OPENID,
    env.OWNER_PASSWORD,
    env.PUBLIC_ORIGIN,
  );
export const response = (
  obj: unknown,
  status = 200,
  headers: Record<string, string> = {},
) =>
  Response.json(obj, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
export function seal(env: Env, label: string, value: unknown) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    Buffer.from(env.BRIDGE_KEY, "hex"),
    iv,
  );
  cipher.setAAD(Buffer.from(label));
  return Buffer.concat([
    iv,
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
}
export function unseal<T>(env: Env, label: string, data: string): T {
  const raw = Buffer.from(data, "base64");
  const c = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(env.BRIDGE_KEY, "hex"),
    raw.subarray(0, 12),
  );
  c.setAAD(Buffer.from(label));
  c.setAuthTag(raw.subarray(-16));
  return JSON.parse(
    Buffer.concat([c.update(raw.subarray(12, -16)), c.final()]).toString(
      "utf8",
    ),
  );
}
export class TooLarge extends Error {}
export async function readBody(req: Request | Response, limit: number) {
  if (Number(req.headers.get("content-length")) > limit) throw new TooLarge();
  const reader = req.body?.getReader();
  const chunks: Buffer[] = [];
  if (reader) {
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new TooLarge();
      }
      chunks.push(Buffer.from(value));
    }
  }
  return Buffer.concat(chunks);
}
// Display only. Never use user-controlled labels as routing or authorization keys.
export function senderName(...values: unknown[]) {
  for (const v of values) {
    if (typeof v !== "string") continue;
    const label = v.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ").trim();
    if (label) return { sender_name: Array.from(label).slice(0, 64).join("") };
  }
  return {};
}
export type Message = {
  source: "qq";
  channel?: "onebot" | "official";
  user_id: string;
  sender_name?: string;
  message_id: string;
  message_type: number;
  chat_type?: "direct" | "group";
  mentioned?: boolean;
  sender_is_owner?: boolean;
  group_id?: string;
  text: string;
  parts: string[];
  attachments: {
    name: string;
    type: string;
    size?: number;
    transcript?: string;
    image_id?: string;
    file_id?: string;
    audio_id?: string;
    element?: string;
    availability?:
      | "placeholder"
      | "missing_url"
      | "preview"
      | "transcript_only"
      | "unsupported";
    transcript_source?: "qq";
  }[];
  truncated: boolean;
};
export type BridgeEvent = {
  eventId: string;
  name: typeof EVENT;
  timestamp: string;
  data: Message;
  cursor: null;
};
