import {
  keyId,
  day,
  hasSpeech,
  minute,
  principal,
  random,
  hash,
  same,
  seal,
  unseal,
  validId,
  response,
  configured,
  type Env,
  type BridgeEvent,
  type Obj,
  object,
} from "./common";
import { historySchema, keepGroup, purgeHistory } from "./history";
import type { FileRef } from "./files";
import type { VoiceRef } from "./voice";
import { preserveGifs, retainImage } from "./media";
import {
  type Chat,
  canReplyGroup,
  platformAccess,
  groupReplyKey,
  groupMediaKey,
  matchesFilter,
  groupEnabled,
  groupCandidate,
  captureGroup,
  startGroup,
} from "./group";
import { ack, normalize } from "./qq";
import { official } from "./official";
import { peerMedia, rememberRoute } from "./channels";
export class Storage {
  constructor(
    public state: DurableObjectState,
    public env: Env,
  ) {
    this
      .exec(`CREATE TABLE IF NOT EXISTS ephemeral(k TEXT PRIMARY KEY,v TEXT NOT NULL,until_ms INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS subs(id TEXT PRIMARY KEY,owner TEXT NOT NULL,config TEXT NOT NULL,expiry INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,body TEXT,received INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS deliveries(event TEXT NOT NULL,sub TEXT NOT NULL,status TEXT NOT NULL,tries INTEGER DEFAULT 0,due INTEGER NOT NULL,code INTEGER,PRIMARY KEY(event,sub));
 CREATE INDEX IF NOT EXISTS retry ON deliveries(status,due);
 CREATE INDEX IF NOT EXISTS age ON messages(received);
 CREATE INDEX IF NOT EXISTS ttl ON ephemeral(until_ms);
 CREATE TABLE IF NOT EXISTS presence(seq INTEGER PRIMARY KEY AUTOINCREMENT,owner TEXT NOT NULL,state TEXT NOT NULL,note TEXT NOT NULL,changed INTEGER NOT NULL,updated INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS presence_owner ON presence(owner,seq);
 CREATE TABLE IF NOT EXISTS metrics(k TEXT PRIMARY KEY,n INTEGER NOT NULL,latest INTEGER NOT NULL);`);
    this.exec(historySchema);
    if (
      !this.exec("PRAGMA table_info(subs)")
        .toArray()
        .some((c) => c.name === "grant_id")
    )
      this.exec(
        "ALTER TABLE subs ADD COLUMN grant_id TEXT NOT NULL DEFAULT ''",
      );
  }
  exec<
    T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>,
  >(stmt: string, ...args: SqlStorageValue[]) {
    return this.state.storage.sql.exec<T>(stmt, ...args);
  }
  txn<T>(fn: () => T) {
    return this.state.storage.transactionSync(fn);
  }
  count(k: string) {
    this.exec(
      "INSERT INTO metrics VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET n=n+1,latest=excluded.latest",
      k,
      Date.now(),
    );
  }
  put(k: string, v: string, ttl: number) {
    this.exec(
      "INSERT OR REPLACE INTO ephemeral VALUES(?,?,?)",
      k,
      v,
      Date.now() + ttl,
    );
  }
  get(k: string) {
    return this.exec<{ v: string }>(
      "SELECT v FROM ephemeral WHERE k=? AND until_ms>?",
      k,
      Date.now(),
    ).toArray()[0]?.v;
  }
  del(k: string) {
    this.exec("DELETE FROM ephemeral WHERE k=?", k);
  }
  async wake(at: number) {
    const old = await this.state.storage.getAlarm();
    if (old === null || old > at) await this.state.storage.setAlarm(at);
  }
  async schedule() {
    const row = this.exec<{ at: number | null }>(
      `SELECT MIN(at) at FROM (
  SELECT MIN(due) at FROM deliveries WHERE status='pending'
  UNION ALL SELECT MIN(expiry) FROM subs
  UNION ALL SELECT MIN(until_ms) FROM ephemeral
  UNION ALL SELECT MIN(received)+? FROM messages
  UNION ALL SELECT MIN(received)+? FROM messages WHERE body IS NOT NULL)`,
      7 * day,
      day,
    ).one();
    // Workerd limits a compound SELECT to five terms.
    const firstFailure = this.exec<{ at: number | null }>(
      "SELECT MIN(at) at FROM delivery_failures",
    ).one().at;
    const next = Math.min(
      row.at ?? Infinity,
      firstFailure === null ? Infinity : firstFailure + 7 * day,
    );
    if (Number.isFinite(next))
      await this.wake(Math.max(Date.now() + 100, next));
  }
  purge() {
    const now = Date.now();
    this.txn(() => {
      purgeHistory(this, now);
      this.exec("DELETE FROM ephemeral WHERE until_ms<=?", now);
      this.exec(
        "DELETE FROM subs WHERE expiry<=? OR owner<>? OR NOT EXISTS (SELECT 1 FROM ephemeral WHERE k='grant:'||grant_id AND until_ms>?)",
        now,
        principal(this.env),
        now,
      );
      this.exec(
        "UPDATE deliveries SET status='expired' WHERE status='pending' AND (sub NOT IN (SELECT id FROM subs) OR event IN (SELECT id FROM messages WHERE received<=?))",
        now - day,
      );
      this.exec(
        "DELETE FROM deliveries WHERE event IN (SELECT id FROM messages WHERE received<=?)",
        now - 7 * day,
      );
      this.exec("DELETE FROM messages WHERE received<=?", now - 7 * day);
      this.clearBodies();
    });
  }
  clearBodies(event?: string) {
    this.exec(
      "UPDATE messages SET body=NULL WHERE " +
        (event ? "id=? AND " : "") +
        "body IS NOT NULL AND NOT EXISTS (SELECT 1 FROM group_history h WHERE h.event=messages.id) AND NOT EXISTS (SELECT 1 FROM deliveries WHERE deliveries.event=messages.id AND status='pending')",
      ...(event ? [event] : []),
    );
  }
  activeSubscriptions() {
    const env = this.env;
    return this.exec<{ id: string; config: string; grant_id: string }>(
      "SELECT id,config,grant_id FROM subs WHERE expiry>? AND owner=? AND EXISTS (SELECT 1 FROM ephemeral WHERE k='grant:'||grant_id AND until_ms>?)",
      Date.now(),
      principal(env),
      Date.now(),
    )
      .toArray()
      .map((row) => {
        const { args } = unseal<{
          args: { source?: string; user_id?: string; chat_type?: string };
        }>(env, row.id, row.config);
        return { id: row.id, args, grant: row.grant_id };
      });
  }
  status() {
    const env = this.env;
    const subscriptions = this.activeSubscriptions();
    return {
      paired: !!env.QQ_OPENID,
      group_paired: groupEnabled(env),
      group_mode: groupEnabled(env)
        ? (env.QQ_GROUP_MODE ?? "owner_mentions")
        : "off",
      speech_synthesis: hasSpeech(env),
      group_replies: canReplyGroup(env),
      policy: {
        official: platformAccess(env) ? "platform" : "paired",
        onebot: "receive_only",
        status: "worker_only",
      },
      ready: configured(env),
      subscriptions: subscriptions.length,
      group_subscriptions:
        platformAccess(env) || groupEnabled(env)
          ? subscriptions.filter(({ args }) => args.chat_type !== "direct")
              .length
          : 0,
      all_members_subscriptions:
        platformAccess(env) ||
        (groupEnabled(env) && env.QQ_GROUP_MODE === "all")
          ? subscriptions.filter(
              ({ args }) => args.chat_type !== "direct" && !args.user_id,
            ).length
          : 0,
      deliveries: this.exec(
        "SELECT status,code,count(*) n FROM deliveries GROUP BY status,code",
      ).toArray(),
      metrics: this.exec("SELECT k,n,latest FROM metrics").toArray(),
    };
  }
  async setup(req: Request) {
    if (
      !this.env.SETUP_KEY ||
      this.env.SETUP_KEY.length < 32 ||
      !same(
        req.headers.get("Authorization") ?? "",
        "Bearer " + this.env.SETUP_KEY,
      )
    )
      return response({}, 404);
    if (new URL(req.url).searchParams.get("pair") === "group") {
      if (req.method === "GET")
        return response({ candidate: groupCandidate(this) });
      if (req.method !== "POST") return response({}, 405);
      const result = startGroup(this);
      await this.schedule();
      return result;
    }
    if (req.method === "GET")
      return response({
        ...this.status(),
        ...(!this.env.QQ_OPENID && this.get("paired")
          ? { openid: unseal<string>(this.env, "paired", this.get("paired")!) }
          : {}),
      });
    if (req.method !== "POST" || this.env.QQ_OPENID) return response({}, 409);
    const token = "bind-" + random().slice(0, 24);
    this.del("paired");
    this.put("pair", hash(token), 15 * minute);
    await this.wake(Date.now() + 15 * minute);
    return response({ token });
  }
  async ingest(d: Obj, chat: Chat = "direct") {
    const env = this.env;
    if (chat !== "direct") {
      if (captureGroup(this, d, chat)) {
        await this.schedule();
        return ack();
      }
      this.del("group:match");
    }
    if (!env.QQ_OPENID) {
      const code = this.get("pair");
      if (
        code &&
        typeof d.content === "string" &&
        same(hash(d.content.trim()), code) &&
        typeof d.author === "object" &&
        d.author &&
        "user_openid" in d.author &&
        validId(d.author.user_openid)
      ) {
        const id = d.author.user_openid;
        this.txn(() => {
          this.del("pair");
          this.put("paired", seal(env, "paired", id), 15 * minute);
          this.count("paired");
        });
        await this.wake(Date.now() + 15 * minute);
      }
      return ack();
    }
    this.del("pair");
    this.del("paired");
    if (
      typeof d.content === "string" &&
      /^(?:bind|join)-[\w-]{24}$/.test(d.content.trim())
    )
      return ack();
    if (await official(this, d, chat)) return ack();
    const images = new Map<string, string>();
    const gifs: string[] = [];
    const voices = new Map<string, VoiceRef>();
    const files = new Map<string, FileRef>();
    const evt = normalize(d, env, images, voices, chat, files);
    if (!evt || /^(?:ob_|of_)/.test(evt.data.message_id)) return ack();
    await this.enqueue(evt, d, chat, images, voices, files, gifs);
    return ack();
  }
  async enqueue(
    evt: BridgeEvent,
    d: Obj = {},
    chat: Chat = "direct",
    images = new Map<string, string>(),
    voices = new Map<string, VoiceRef>(),
    files = new Map<string, FileRef>(),
    gifs: string[] = [],
  ) {
    const env = this.env;
    const now = Date.now();
    const accepted = this.txn(() => {
      if (
        this.exec("SELECT 1 FROM messages WHERE id=?", evt.eventId).toArray()
          .length
      ) {
        this.count("duplicates");
        return false;
      }
      const matches = configured(env)
        ? this.activeSubscriptions().filter(({ args }) =>
            matchesFilter(evt.data, args, env),
          )
        : [];
      this.exec(
        "INSERT INTO messages VALUES(?,?,?)",
        evt.eventId,
        matches.length ? seal(env, evt.eventId, evt) : null,
        now,
      );
      this.count(matches.length ? "accepted" : "no_subscription");
      if (matches.length) {
        keepGroup(
          this,
          evt,
          matches.map((m) => m.grant),
          now,
        );
        inspectMedia(this, d);
        if (chat !== "direct")
          this.count(chat === "mention" ? "group_mention" : "group_message");
        if (
          evt.data.message_type === 102 &&
          evt.data.attachments.some((a) => a.image_id)
        )
          this.count("record_with_image");
        if (evt.data.attachments.some((a) => a.element && a.image_id))
          this.count("nested_image");
        if (evt.data.attachments.some((a) => a.availability === "placeholder"))
          this.count("image_placeholder");
        if (evt.data.attachments.some((a) => a.availability === "missing_url"))
          this.count("missing_url");

        const owner = principal(env);
        const group = chat !== "direct",
          window = (group ? 5 : 60) * minute;
        const ttl = Math.min(window, Date.parse(evt.timestamp) + window - now);
        const route =
          evt.data.channel === "official" && object(d.author)
            ? {
                target: (group
                  ? d.group_openid
                  : d.author.user_openid) as string,
                original: d.id as string,
                group,
              }
            : undefined;
        if (evt.data.channel === "onebot") {
          this.count("onebot_received");
        } else if (ttl > 0) {
          if (route) {
            rememberRoute(this, evt.data.message_id, route, ttl);
            this.count(
              group ? "official_group_received" : "official_guest_received",
            );
          }
          const replyKey = group
            ? groupReplyKey(env, evt.data.message_id)
            : "reply:" + keyId(env, owner, evt.data.message_id);
          if (!this.get(replyKey)) this.put(replyKey, "0", ttl);
        }
        for (const a of evt.data.attachments) {
          if (evt.data.channel === "onebot") {
            if (a.image_id) retainImage(this, a.image_id, now + 60 * minute);
            else if (a.type === "image") this.count("onebot_image_missing");
            continue;
          }
          const ref = a.image_id ?? a.audio_id ?? a.file_id;
          if (ref) {
            if (route) this.put(peerMedia(env, route, ref), "1", 60 * minute);
            else if (group) this.put(groupMediaKey(env, ref), "1", 60 * minute);
          }
          if (
            gifs.length < 4 &&
            a.image_id &&
            (/^image\/gif(?:\s*;|$)/i.test(a.type) || /\.gif$/i.test(a.name))
          )
            gifs.push(a.image_id);
        }
        for (const [id, ref] of files) {
          const k = "file:" + owner + ":" + id;
          this.put(k, seal(env, k, ref), 60 * minute);
          this.count("file_received");
        }
        for (const [id, ref] of voices) {
          const k = "voice:" + owner + ":" + id;
          this.put(k, seal(env, k, ref), 60 * minute);
          this.count("voice_received");
        }
        for (const [id, url] of images) {
          const k = "image:" + owner + ":" + id;
          this.put(k, seal(env, k, url), 60 * minute);
          this.count("image_received");
        }
      }
      for (const sub of matches)
        this.exec(
          "INSERT INTO deliveries(event,sub,status,due) VALUES(?,?,'pending',?)",
          evt.eventId,
          sub.id,
          now,
        );
      return matches.length > 0;
    });
    await this.schedule();
    if (gifs.length) this.state.waitUntil(preserveGifs(this, gifs));
    return accepted;
  }
}

// Aggregate diagnostics only. No message samples or download URLs.
function inspectMedia(db: Storage, d: Obj) {
  if (d.message_type === 102) {
    db.count("forward_record");
    if (!d.msg_elements && !d.attachments) db.count("plain_envelope");
  }
  if (Array.isArray(d.msg_elements)) db.count("nested");
  if (Array.isArray(d.attachments)) {
    if (d.attachments.some((a) => object(a) && a.voice_wav_url))
      db.count("voice_wav");
    if (d.attachments.some((a) => object(a) && a.asr_refer_text))
      db.count("voice_asr");
  }
}
