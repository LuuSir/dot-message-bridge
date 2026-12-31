import { randomBytes } from "node:crypto";
import {
  configured,
  keyId,
  principal,
  validId,
  type Message,
  type Obj,
} from "./common";
import { eligible, groupEnabled } from "./group";
import type { Storage } from "./storage";

type Kind = "primary" | "group" | "friend";
type Channel = {
  kind: Kind;
  peer: string;
  ref: string;
  stamp: number;
  changed: number;
  state: "pending" | "approved" | "denied" | "removed";
};
export const peerId = (db: Storage, group: boolean, id: string) =>
  keyId(db.env, "official", principal(db.env), group, id);
export function channel(db: Storage, peer: string) {
  return db
    .exec<Channel>(
      "SELECT * FROM official_channels WHERE owner=? AND peer=?",
      principal(db.env),
      peer,
    )
    .toArray()[0];
}
function save(db: Storage, row: Channel) {
  db.exec(
    "INSERT INTO official_channels(owner,peer,kind,ref,state,stamp,changed) VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner,peer) DO UPDATE SET kind=excluded.kind,ref=excluded.ref,state=excluded.state,stamp=excluded.stamp,changed=excluded.changed",
    principal(db.env),
    row.peer,
    row.kind,
    row.ref,
    row.state,
    row.stamp,
    row.changed,
  );
}
export function basePeer(db: Storage) {
  return groupEnabled(db.env)
    ? peerId(db, true, db.env.QQ_GROUP_OPENID!)
    : undefined;
}
export function baseAllowed(db: Storage, received = Date.now()) {
  const peer = basePeer(db);
  if (!peer) return false;
  const entry = channel(db, peer);
  return !entry || (entry.state === "approved" && received >= entry.changed);
}
// Keep original keys for a continuously paired group. After revocation,
// a new approval must not restore access to pre-revocation reply/media keys.
export function baseKey(db: Storage, key: string) {
  const peer = basePeer(db),
    row = peer ? channel(db, peer) : undefined;
  return row?.changed ? key + ":" + row.ref : key;
}
// A channel is identified by a keyed pseudonym. No friend, inviter or group OpenID in this table.
function recordRelation(
  db: Storage,
  group: boolean,
  id: string,
  stamp = 0,
  removed = false,
) {
  const peer = peerId(db, group, id);
  const old = channel(db, peer);
  const primary = group && peer === basePeer(db);
  if (old) {
    if (!stamp || stamp < old.stamp || (stamp === old.stamp && !removed))
      return old;
    // Duplicate add notifications never unlock a closed channel.
    if (
      (!removed && old.state !== "removed") ||
      (removed && old.state === "removed")
    ) {
      save(db, { ...old, stamp });
      return old;
    }
  }
  const state = removed ? "removed" : primary && !old ? "approved" : "pending";
  const entry: Channel = {
    kind: primary ? "primary" : group ? "group" : "friend",
    peer,
    ref: randomBytes(5).toString("hex").toUpperCase(),
    state,
    stamp,
    changed: state === "approved" ? 0 : stamp,
  };
  save(db, entry);
  db.count("official_" + state);
  return entry;
}
export function relation(db: Storage, type: string, d: Obj) {
  if (!configured(db.env)) return;
  const group = type.startsWith("GROUP_"),
    id = group ? d.group_openid : d.openid;
  if (!validId(id) || (!group && id === db.env.QQ_OPENID)) return;
  const raw = String(d.timestamp);
  if (!/^\d{10}(?:\d{3})?$/.test(raw)) return;
  const stamp = Number(raw) * (raw.length === 10 ? 1000 : 1);
  if (stamp > Date.now() + 300000) return;
  db.txn(() => {
    recordRelation(db, group, id, stamp, type.includes("_DEL"));
    db.count("official_" + type.toLowerCase());
  });
}
export function stillAuthorized(db: Storage, msg: Message, received: number) {
  if (msg.channel !== "official") {
    return (
      eligible(db.env, msg) &&
      (msg.channel === "onebot" ||
        msg.chat_type !== "group" ||
        baseAllowed(db, received))
    );
  }
  const group = msg.chat_type === "group";
  const target = group ? msg.group_id : msg.user_id;
  if (
    !target?.startsWith(group ? "ofg_" : "ofu_") ||
    msg.sender_is_owner !== false
  )
    return false;
  const row = channel(db, target.slice(4));
  return (
    row?.kind === (group ? "group" : "friend") &&
    row.state === "approved" &&
    row.changed <= received &&
    row.peer !== basePeer(db)
  );
}
export function decide(db: Storage, action: string, ref: string) {
  const owner = principal(db.env);
  const row = db
    .exec<Channel>(
      "SELECT * FROM official_channels WHERE owner=? AND ref=?",
      owner,
      ref,
    )
    .toArray()[0];
  const from =
    action === "关闭订阅"
      ? "approved"
      : action === "重新审批"
        ? "denied"
        : "pending";
  if (
    !row ||
    row.state !== from ||
    (row.kind === "primary" && row.peer !== basePeer(db))
  )
    return "编号无效或审批状态已改变。请重新查询。";
  const state =
    action === "同意"
      ? "approved"
      : action === "重新审批"
        ? "pending"
        : "denied";
  const code =
    state === "pending" ? randomBytes(5).toString("hex").toUpperCase() : ref;
  save(db, { ...row, ref: code, state, changed: Date.now() });
  db.count("official_decision_" + state);
  return (
    (state === "approved"
      ? "已开启转发 "
      : state === "pending"
        ? "已转为待审批 "
        : "已关闭转发 ") + code
  );
}
export function listChannels(db: Storage, state: string, page: number) {
  if (state === "approved" && basePeer(db))
    recordRelation(db, true, db.env.QQ_GROUP_OPENID!);
  return db
    .exec<Channel>(
      "SELECT * FROM official_channels WHERE owner=? AND state=? AND (kind<>'primary' OR peer=?) ORDER BY changed DESC, rowid DESC LIMIT 11 OFFSET ?",
      principal(db.env),
      state,
      basePeer(db) ?? "",
      10 * (page - 1),
    )
    .toArray();
}
