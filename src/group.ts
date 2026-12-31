import {
  configured,
  hash,
  keyId,
  minute,
  object,
  principal,
  random,
  response,
  same,
  seal,
  unseal,
  validId,
  type Env,
  type Message,
  type Obj,
} from "./common";
import type { Storage } from "./storage";

export type Chat = "direct" | "mention" | "group";
export const groupEnabled = (env: Env) =>
  configured(env) &&
  validId(env.QQ_GROUP_OPENID) &&
  validId(env.QQ_GROUP_MEMBER_OPENID);
export const groupKey = (env: Env) =>
  keyId(
    env,
    "group",
    principal(env),
    env.QQ_GROUP_OPENID,
    env.QQ_GROUP_MEMBER_OPENID,
  );

export function chatKind(t: unknown, d: Obj): Chat | undefined {
  if (!object(d.author) || d.author.bot === true) return;
  if (t === "C2C_MESSAGE_CREATE")
    return validId(d.author.user_openid) ? "direct" : undefined;
  if (!validId(d.group_openid) || !validId(d.author.member_openid)) return;
  if (t === "GROUP_AT_MESSAGE_CREATE") return "mention";
  if (t === "GROUP_MESSAGE_CREATE")
    return Array.isArray(d.mentions) &&
      d.mentions.some((m) => object(m) && m.is_you === true)
      ? "mention"
      : "group";
}
export function allowedGroup(env: Env, d: Obj, chat: Chat) {
  return (
    groupEnabled(env) &&
    d.group_openid === env.QQ_GROUP_OPENID &&
    object(d.author) &&
    d.author.bot !== true &&
    validId(d.author.member_openid) &&
    chat !== "direct" &&
    (platformAccess(env) ||
      env.QQ_GROUP_MODE === "all" ||
      (chat === "mention" &&
        (env.QQ_GROUP_MODE === "mentions" ||
          d.author.member_openid === env.QQ_GROUP_MEMBER_OPENID)))
  );
}

// Called only by the authenticated setup endpoint. The displayed group
// number cannot be used for routing. Learn both scoped IDs from one signed
// group event and leave the group disabled until the operator installs them.
export function startGroup(db: Storage) {
  if (!configured(db.env) || groupEnabled(db.env)) return response({}, 409);
  const token = "join-" + random().slice(0, 24);
  db.del("group:match");
  db.put("group:pending", hash(token), 15 * minute);
  return response({ token });
}
export function groupCandidate(db: Storage) {
  const data = db.get("group:match");
  return data
    ? unseal<Record<string, string>>(db.env, "group:match", data)
    : undefined;
}
export function captureGroup(db: Storage, d: Obj, chat: Chat) {
  if (typeof d.content !== "string") return false;
  const content = d.content.trim().replace(/^<@!?[\w-]+>\s*/, "");
  if (!/^join-[\w-]{24}$/.test(content)) return false;
  if (
    !db.env.SETUP_KEY ||
    chat === "direct" ||
    groupEnabled(db.env) ||
    !object(d.author) ||
    !validId(d.author.member_openid) ||
    !validId(d.group_openid)
  )
    return true;
  const pending = db.get("group:pending");
  if (pending && same(hash(content), pending)) {
    db.del("group:pending");
    db.put(
      "group:match",
      seal(db.env, "group:match", {
        QQ_GROUP_OPENID: d.group_openid,
        QQ_GROUP_MEMBER_OPENID: d.author.member_openid,
      }),
      15 * minute,
    );
    db.count("group_matched");
  }
  return true;
}

export const platformAccess = (env: Env) =>
  configured(env) && env.QQ_ACCESS_MODE === "platform";
export const canReplyGroup = (env: Env) =>
  (platformAccess(env) || groupEnabled(env)) && env.QQ_GROUP_REPLIES === "true";
export function groupMediaKey(env: Env, id: string) {
  return "group-media:" + keyId(env, groupKey(env), env.QQ_GROUP_MODE, id);
}
export function groupReplyKey(env: Env, id: unknown) {
  return "group-reply:" + keyId(env, groupKey(env), env.QQ_GROUP_MODE, id);
}
export function eligible(env: Env, msg: Message) {
  if (msg.channel === "onebot")
    return (
      !!env.ONEBOT_INGRESS &&
      msg.message_id.startsWith("ob_") &&
      (msg.sender_is_owner === true
        ? msg.chat_type === "direct" && msg.user_id === env.QQ_OPENID
        : msg.sender_is_owner === false && msg.user_id.startsWith("ob_member_"))
    );
  if (msg.channel === "official")
    return (
      platformAccess(env) &&
      msg.sender_is_owner === false &&
      msg.message_id.startsWith("of_") &&
      (msg.chat_type === "group"
        ? !!msg.group_id?.startsWith("ofg_")
        : msg.user_id.startsWith("ofu_"))
    );
  if (msg.chat_type !== "group") return msg.user_id === env.QQ_OPENID;
  return (
    groupEnabled(env) &&
    msg.group_id === "grp_" + groupKey(env) &&
    (platformAccess(env) ||
      env.QQ_GROUP_MODE === "all" ||
      (msg.mentioned === true &&
        (env.QQ_GROUP_MODE === "mentions" || msg.sender_is_owner === true)))
  );
}
export function matchesFilter(
  msg: Message,
  args: { source?: string; user_id?: string; chat_type?: string },
  env: Env,
) {
  if (
    (args.source && args.source !== msg.source) ||
    (args.chat_type && args.chat_type !== (msg.chat_type ?? "direct"))
  )
    return false;
  if (!args.user_id) return true;
  if (msg.channel && msg.sender_is_owner !== true) return false;
  return (
    args.user_id === env.QQ_OPENID &&
    (msg.chat_type === "group"
      ? msg.sender_is_owner === true
      : msg.user_id === args.user_id)
  );
}
