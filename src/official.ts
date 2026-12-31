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
import { allowedGroup, type Chat } from "./group";
import {
  baseAllowed,
  basePeer,
  channel,
  decide,
  listChannels,
  peerId,
} from "./channels";
import { beijing, statusText } from "./presence";
import { normalize } from "./qq";
import { passiveText } from "./send";
import type { Storage } from "./storage";
import type { VoiceRef } from "./voice";
import type { FileRef } from "./files";

function ownerCommand(db: Storage, text: string): string | undefined {
  if (text === "状态历史") return statusText(db, true);
  if (/^\/status$/i.test(text)) return statusText(db);
  const query = /^(待审批|订阅列表|已拒绝)(?:\s+([1-9]\d{0,4}))?$/.exec(text);
  if (query) {
    const page = Number(query[2] ?? 1),
      title = query[1];
    const state =
      title === "待审批"
        ? "pending"
        : title === "订阅列表"
          ? "approved"
          : "denied";
    const rows = listChannels(db, state, page);
    if (!rows.length) return "官方机器人暂无" + title + "记录。";
    const help =
      state === "pending"
        ? "同意 编号 或 拒绝 编号"
        : state === "approved"
          ? "关闭订阅 编号"
          : "重新审批 编号";
    return [
      "官方机器人 · " + title + "（北京时间）",
      ...rows
        .slice(0, 10)
        .map((r) =>
          [
            r.kind === "primary"
              ? "原绑定群"
              : r.kind === "group"
                ? "群"
                : "好友",
            r.ref,
            r.changed ? beijing(r.changed) : "",
          ]
            .join(" ")
            .trim(),
        ),
      help,
      rows.length > 10 ? "下一页 " + title + " " + (page + 1) : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  const change = /^(同意|拒绝|关闭订阅|重新审批)\s+([0-9a-f]{10})$/i.exec(text);
  if (change) return decide(db, change[1], change[2].toUpperCase());
  if (/^(?:同意|拒绝|关闭订阅|重新审批)(?:\s+[a-z0-9_-]{1,64})$/i.test(text))
    return "请核对编号，发送待审批、订阅列表或已拒绝查询。";
}
function command(
  db: Storage,
  target: string,
  id: string,
  group: boolean,
  text: string,
  allowed: () => boolean,
) {
  const key =
    "official:cmd:" + keyId(db.env, principal(db.env), group, target, id);
  const reply = db.txn(() => {
    if (db.get(key)) return null;
    const rate =
      "official:rate:" + keyId(db.env, target, Math.floor(Date.now() / minute));
    const count = Number(db.get(rate) ?? 0);
    if (count >= 20) {
      db.count("official_limited");
      return null;
    }
    const content = group ? statusText(db) : ownerCommand(db, text);
    if (content === undefined) return;
    db.put(key, "1", day);
    db.put(rate, String(count + 1), 2 * minute);
    return content;
  });
  if (reply)
    db.state.waitUntil(passiveText(db, group, target, id, reply, allowed));
  return reply !== undefined;
}

// Return false only for the existing paired owner or preconfigured group.
// A chat message never creates an application, even if its sender mentions the bot.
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
  const time = Date.parse(d.timestamp),
    now = Date.now();
  const text = typeof d.content === "string" ? d.content.trim() : "";
  const plain =
    (!d.message_type || d.message_type === 1) &&
    !(Array.isArray(d.msg_elements) && d.msg_elements.length) &&
    !(Array.isArray(d.attachments) && d.attachments.length) &&
    !d.ark_data;
  const fresh = Math.abs(now - time) < 5 * minute;
  if (!group && target === env.QQ_OPENID) {
    if (
      !plain ||
      !text ||
      text.length > 128 ||
      !/^(?:待审批|订阅列表|已拒绝|状态历史|\/status|同意|拒绝|关闭订阅|重新审批)(?:\s|$)/i.test(
        text,
      )
    )
      return false;
    if (!fresh) return true;
    const handled = command(
      db,
      target,
      d.id,
      false,
      text,
      () => target === db.env.QQ_OPENID,
    );
    if (handled) await db.schedule();
    return handled;
  }
  const peer = peerId(db, group, target);
  const primary = group && peer === basePeer(db);
  const row = channel(db, peer);
  const allowed = () => {
    if (primary) return baseAllowed(db, now) && allowedGroup(env, d, chat);
    const active = channel(db, peer);
    return (
      active?.kind === (group ? "group" : "friend") &&
      active.state === "approved" &&
      active.changed <= now
    );
  };
  if (!allowed() || (row && time < row.changed)) return true;
  // QQ can issue both the general and the mention event for a single message.
  if (group && plain && /^(?:<@!?[\w-]+>\s*|@龙龙\s*)?\/status$/i.test(text)) {
    if (chat === "mention" && fresh && env.QQ_GROUP_REPLIES === "true") {
      command(db, target, d.id, true, text, allowed);
      await db.schedule();
    }
    return true;
  }
  if (primary) return false;
  if (!row) return true;
  // Reuse the parser without extending the fixed owner's identity or reply scope.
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
