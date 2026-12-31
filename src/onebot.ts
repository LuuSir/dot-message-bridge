import {
  configured,
  EVENT,
  keyId,
  object,
  principal,
  readBody,
  response,
  same,
  type Env,
  type Obj,
  type BridgeEvent,
} from "./common";
import { statusRequest, statusEcho } from "./commands";
import type { Storage } from "./storage";

const hook = "/hooks/napcat";
export const relayPaths = new Set([hook]);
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
    req.headers.get("Content-Type")?.split(";")[0] === "application/json" &&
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
      ...(group ? { group_id: "ob_group_" + keyId(env, d.peer) } : {}),
      message_id: "ob_" + d.id,
      message_type: 0,
      text: d.text,
      parts: [],
      attachments: [],
      truncated: false,
    },
  };
}

export async function onebot(db: Storage, req: Request, path: string) {
  if (!relayAuth(db.env, req, path)) return response({}, 403);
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
  const accepted = await db.enqueue(event);
  return response({ accepted });
}
