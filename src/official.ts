import {
  configured,
  day,
  keyId,
  minute,
  object,
  principal,
  validId,
  type Obj,
} from "./common";
import { allowedGroup, groupEnabled, platformAccess, type Chat } from "./group";
import { statusRequest, statusEcho } from "./commands";
import { peerId } from "./channels";
import { statusText } from "./presence";
import { normalize } from "./qq";
import { passiveText } from "./send";
import type { Storage } from "./storage";
import type { VoiceRef } from "./voice";
import type { FileRef } from "./files";

// Only the QQ platform decides who can reach the bot in platform mode.
// Use the signed C2C or group message, never a user-provided target or join event.
export async function official(db: Storage, d: Obj, chat: Chat) {
  const env = db.env,
    group = chat !== "direct";
  if (!configured(env) || !object(d.author) || d.author.bot === true)
    return true;
  const target = group ? d.group_openid : d.author.user_openid;
  if (
    !validId(target) ||
    typeof d.id !== "string" ||
    !d.id ||
    d.id.length > 512 ||
    typeof d.timestamp !== "string" ||
    !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(d.timestamp) ||
    !Number.isFinite(Date.parse(d.timestamp))
  )
    return true;
  const owner = !group && target === env.QQ_OPENID;
  const primary = group && groupEnabled(env) && target === env.QQ_GROUP_OPENID;
  const permitted = () =>
    platformAccess(env) || owner || (primary && allowedGroup(env, d, chat));
  if (!permitted()) return true;
  const text = typeof d.content === "string" ? d.content.trim() : "";
  const history = owner && text === "状态历史";
  if (statusEcho(text)) return true;
  if (statusRequest(text) || history) {
    // Consume the command for both group event types, even if a response is not possible.
    const fresh =
      Math.abs(Date.now() - Date.parse(d.timestamp)) <
      (group ? 5 : 60) * minute;
    if (
      !fresh ||
      (group && env.QQ_GROUP_REPLIES !== "true") ||
      d.message_type === 102 ||
      d.ark_data
    )
      return true;
    const key =
      "official:cmd:" + keyId(env, principal(env), group, target, d.id);
    const reply = db.txn(() => {
      if (db.get(key)) return;
      db.put(key, "1", day);
      const rate =
        "official:rate:" + keyId(env, target, Math.floor(Date.now() / minute));
      const count = Number(db.get(rate) ?? 0);
      if (count >= 20) {
        db.count("official_limited");
        return;
      }
      db.put(rate, String(count + 1), 2 * minute);
      return statusText(db, history);
    });
    if (reply)
      db.state.waitUntil(
        passiveText(db, group, target, d.id, reply, permitted),
      );
    await db.schedule();
    return true;
  }
  if (owner || primary) return false;
  const peer = peerId(env, group, target);
  const scoped = group
    ? {
        ...env,
        QQ_GROUP_OPENID: target,
        QQ_GROUP_MODE: "all",
        QQ_GROUP_MEMBER_OPENID: peer,
      }
    : { ...env, QQ_OPENID: target };
  const images = new Map<string, string>(),
    voices = new Map<string, VoiceRef>(),
    files = new Map<string, FileRef>();
  const evt = normalize(d, scoped, images, voices, chat, files);
  if (!evt) return true;
  evt.data.channel = "official";
  evt.data.sender_is_owner = false;
  if (group) evt.data.group_id = "ofg_" + peer;
  else evt.data.user_id = "ofu_" + peer;
  evt.data.message_id = "of_" + keyId(env, peer, d.id);
  await db.enqueue(evt, d, chat, images, voices, files);
  return true;
}
