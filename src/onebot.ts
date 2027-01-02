import {
  configured,
  EVENT,
  keyId,
  object,
  principal,
  readBody,
  TooLarge,
  response,
  same,
  senderName,
  type Env,
  type Obj,
  type BridgeEvent,
} from "./common";
import { statusRequest, statusEcho } from "./commands";
import { stageImage, stagedImage, MediaError } from "./media";
import type { Storage } from "./storage";

const hook = "/hooks/napcat";
export const imageHook = hook + "/image";
export const maxImageBytes = 5 * 1024 * 1024;
export const relayPaths = new Set([hook, imageHook]);
const imageLimit = 24;
const imageId = (env: Env, id: string, slot: number) =>
  "img_" + keyId(env, "onebot-image", principal(env), id, slot);
export function relayAuth(
  env: Pick<Env, "ONEBOT_INGRESS">,
  req: Request,
  path: string,
) {
  const { ONEBOT_INGRESS: a } = env;
  return (
    !!a &&
    a.length >= 32 &&
    relayPaths.has(path) &&
    req.method === "POST" &&
    !new URL(req.url).search &&
    req.headers.get("X-Dot2QQ-Channel") === "napcat-onebot-experimental" &&
    req.headers.get("Content-Type")?.split(";")[0] ===
      (path === imageHook ? "application/octet-stream" : "application/json") &&
    same(req.headers.get("Authorization") ?? "", "Bearer " + a)
  );
}
const opaque = (v: unknown): v is string =>
  typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
function normalize(env: Env, d: Obj): BridgeEvent | undefined {
  if (
    !configured(env) ||
    !opaque(d.id) ||
    !opaque(d.peer) ||
    !opaque(d.sender) ||
    typeof d.time !== "number" ||
    !Number.isInteger(d.time) ||
    Math.abs(Date.now() - d.time * 1000) > 120000 ||
    typeof d.text !== "string" ||
    !d.text.trim() ||
    d.text.length > 12000 ||
    !(d.kind === "owner" || d.kind === "friend" || d.kind === "group")
  )
    return;
  const group = d.kind === "group",
    owner = d.kind === "owner";
  return {
    eventId: "evt_" + keyId(env, "onebot", principal(env), d.id),
    name: EVENT,
    cursor: null,
    timestamp: new Date(d.time * 1000).toISOString(),
    data: {
      source: "qq",
      channel: "onebot",
      chat_type: group ? "group" : "direct",
      user_id: owner
        ? env.QQ_OPENID!
        : "ob_member_" + keyId(env, d.peer, d.sender),
      sender_is_owner: owner,
      ...(group ? senderName(d.sender_name) : {}),
      ...(group ? { group_id: "ob_group_" + keyId(env, d.peer) } : {}),
      message_id: "ob_" + d.id,
      message_type: 0,
      text: d.text,
      parts: [],
      attachments: [],
      truncated: d.truncated === true,
    },
  };
}

export async function onebot(db: Storage, req: Request, path: string) {
  if (!relayAuth(db.env, req, path)) return response({}, 403);
  if (path === imageHook) {
    const id = req.headers.get("X-Dot2QQ-Message"),
      slot = req.headers.get("X-Dot2QQ-Slot");
    if (
      !configured(db.env) ||
      !opaque(id) ||
      !slot ||
      !/^(?:0|[1-9]\d?)$/.test(slot) ||
      Number(slot) >= imageLimit
    )
      return response({}, 422);
    try {
      const bytes = await readBody(req, maxImageBytes);
      const eventId = "evt_" + keyId(db.env, "onebot", principal(db.env), id);
      if (
        db.exec("SELECT 1 FROM messages WHERE id=?", eventId).toArray().length
      )
        return response({}, 409);
      if (!stageImage(db, imageId(db.env, id, Number(slot)), bytes))
        return response({}, 409);
      await db.schedule();
      return response({ stored: true });
    } catch (e) {
      if (e instanceof TooLarge) return response({}, 413);
      if (e instanceof MediaError) {
        db.count(e.message);
        return response({}, e.message === "onebot_cache_full" ? 507 : 415);
      }
      throw e;
    }
  }
  let body: unknown;
  try {
    body = JSON.parse((await readBody(req, 49152)).toString());
  } catch {
    return response({}, 400);
  }
  if (!object(body)) return response({}, 400);
  const event = normalize(db.env, body);
  if (!event) return response({}, 422);
  if (statusRequest(event.data.text) || statusEcho(event.data.text)) {
    db.count("onebot_status_filtered");
    return response({ accepted: false, filtered: true });
  }
  if (body.images !== undefined) {
    if (!Array.isArray(body.images) || body.images.length > imageLimit)
      return response({}, 422);
    for (const [slot, entry] of body.images.entries()) {
      if (
        !object(entry) ||
        typeof entry.element !== "string" ||
        !/^([1-9]\d{0,3})(\.[1-9]\d{0,3}){0,11}$/.test(entry.element)
      )
        return response({}, 422);
      const id = imageId(db.env, body.id as string, slot);
      const meta = stagedImage(db, id);
      event.data.attachments.push({
        element: entry.element,
        name:
          "image-" + (slot + 1) + (meta ? "." + meta.mimeType.slice(6) : ""),
        type: meta?.mimeType ?? "image",
        ...(meta
          ? { image_id: id, size: meta.size }
          : { availability: "missing_url" as const }),
      });
    }
  }
  const accepted = await db.enqueue(event);
  return response({ accepted });
}
