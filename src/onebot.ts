import { Buffer } from "node:buffer";
import {
  configured,
  day,
  EVENT,
  keyId,
  minute,
  object,
  principal,
  readBody,
  response,
  same,
  seal,
  unseal,
  type Env,
  type Obj,
  type BridgeEvent,
} from "./common";
import { maySend } from "./oauth";
import type { Storage } from "./storage";

const hook = "/hooks/napcat";
export const relayPaths = new Set([hook, "/onebot/poll", "/onebot/ack"]);
export function relayAuth(
  env: Pick<Env, "ONEBOT_INGRESS" | "ONEBOT_POLL">,
  req: Request,
  path: string,
) {
  const { ONEBOT_INGRESS: a, ONEBOT_POLL: b } = env;
  return (
    !!a &&
    !!b &&
    a.length >= 32 &&
    b.length >= 32 &&
    a !== b &&
    relayPaths.has(path) &&
    req.method === "POST" &&
    !new URL(req.url).search &&
    req.headers.get("X-Dot2QQ-Channel") === "napcat-onebot-experimental" &&
    req.headers.get("Content-Type")?.split(";")[0] === "application/json" &&
    same(
      req.headers.get("Authorization") ?? "",
      "Bearer " + (path === hook ? a : b),
    )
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

type Job = {
  id: string;
  route: string;
  grant: string;
  key: string;
  text: string;
  expires: number;
};
function update(db: Storage, k: string, status: string) {
  const saved = db.get(k);
  if (!saved) return;
  const record = JSON.parse(saved);
  record.info.status = status;
  db.put(k, JSON.stringify(record), 7 * day);
  db.count("onebot_" + status);
}
function take(db: Storage) {
  const now = Date.now();
  const rows = db
    .exec<{ k: string; v: string }>(
      "SELECT k,v FROM ephemeral WHERE k GLOB 'ob:queue:*' AND until_ms>? ORDER BY rowid LIMIT 12",
      now,
    )
    .toArray();
  for (const { k, v } of rows) {
    const job = unseal<Job>(db.env, k, v);
    db.del(k);
    if (
      !maySend(db, job.grant) ||
      job.expires <= now ||
      !db.get(job.key) ||
      !db.get("ob:reply:" + keyId(db.env, principal(db.env), "ob_" + job.route))
    ) {
      update(db, job.key, "cancelled");
      continue;
    }
    // At most one dispatch. A lost acknowledgement never triggers another send.
    update(db, job.key, "unknown");
    db.put("ob:ack:" + job.id, job.key, 3 * minute);
    return {
      id: job.id,
      route: job.route,
      text: job.text,
      expires: job.expires,
    };
  }
  return null;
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
  if (path === hook) {
    const event = normalize(db.env, body);
    if (!event) return response({}, 422);
    const accepted = await db.enqueue(event);
    return response({ accepted });
  }
  if (path === "/onebot/poll") {
    const job = db.txn(() => take(db));
    if (job) await db.schedule();
    return response({ job });
  }
  const { id, status } = body;
  if (
    typeof id !== "string" ||
    !/^[\w-]{43}$/.test(id) ||
    !(status === "sent" || status === "failed" || status === "unknown")
  )
    return response({}, 400);
  const ack = "ob:ack:" + id;
  const key = db.get(ack);
  if (!key) return response({}, 409);
  db.txn(() => {
    db.del(ack);
    update(db, key, status);
  });
  await db.schedule();
  return response({ ok: true });
}

export function queueReply(
  db: Storage,
  grant: string,
  route: string,
  text: string,
  key: string,
  fingerprint: string,
) {
  const env = db.env,
    now = Date.now();
  const reply = "ob:reply:" + keyId(env, principal(env), "ob_" + route);
  if (
    !env.ONEBOT_POLL ||
    !env.ONEBOT_INGRESS ||
    !opaque(route) ||
    !maySend(db, grant) ||
    Buffer.byteLength(text) > 4000 ||
    db.get(reply) !== "0"
  )
    return;
  const rate = "ob:rate:" + Math.floor(now / minute);
  if (Number(db.get(rate) ?? 0) >= 8) return;
  const id = keyId(env, "ob:job", key),
    k = "ob:queue:" + id;
  const info = {
    status: "queued",
    channel: "onebot",
    mode: "reply",
    expires: now + 2 * minute,
  };
  db.txn(() => {
    db.put(rate, String(Number(db.get(rate) ?? 0) + 1), 2 * minute);
    db.exec("UPDATE ephemeral SET v='1' WHERE k=?", reply);
    db.put(key, JSON.stringify({ fingerprint, info }), 7 * day);
    db.put(
      k,
      seal(env, k, { id, route, text, key, grant, expires: info.expires }),
      2 * minute,
    );
    db.count("onebot_queued");
  });
  return info;
}
