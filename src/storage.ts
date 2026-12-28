import {
  keyId,
  day,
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
  type Obj,
} from "./common";
import { preserveGifs } from "./media";
import { ack, normalize } from "./qq";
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
 CREATE TABLE IF NOT EXISTS metrics(k TEXT PRIMARY KEY,n INTEGER NOT NULL,latest INTEGER NOT NULL);`);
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
    if (row.at !== null) await this.wake(Math.max(Date.now() + 100, row.at));
  }
  purge() {
    const now = Date.now();
    this.txn(() => {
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
  clearBodies() {
    this.exec(
      "UPDATE messages SET body=NULL WHERE body IS NOT NULL AND NOT EXISTS (SELECT 1 FROM deliveries WHERE deliveries.event=messages.id AND status='pending')",
    );
  }
  status() {
    const env = this.env;
    return {
      paired: !!env.QQ_OPENID,
      ready: configured(env),
      subscriptions: this.exec(
        "SELECT count(*) n FROM subs WHERE expiry>? AND owner=?",
        Date.now(),
        principal(env),
      ).one().n,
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
  async ingest(d: Obj) {
    const env = this.env;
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
      /^bind-[\w-]{24}$/.test(d.content.trim())
    )
      return ack();
    const images = new Map<string, string>();
    const gifs: string[] = [];
    const evt = normalize(d, env, images);
    if (!evt) return ack();
    const now = Date.now();
    this.txn(() => {
      if (
        this.exec("SELECT 1 FROM messages WHERE id=?", evt.eventId).toArray()
          .length
      ) {
        this.count("duplicates");
        return;
      }
      const matches = configured(env)
        ? this.exec<{ id: string; config: string }>(
            "SELECT id,config FROM subs WHERE expiry>? AND owner=? AND EXISTS (SELECT 1 FROM ephemeral WHERE k='grant:'||grant_id AND until_ms>?)",
            now,
            principal(env),
            now,
          )
            .toArray()
            .filter((row) => {
              const { args } = unseal<{
                args: { source?: string; user_id?: string };
              }>(env, row.id, row.config);
              return (
                (!args.source || args.source === evt.data.source) &&
                (!args.user_id || args.user_id === evt.data.user_id)
              );
            })
        : [];
      this.exec(
        "INSERT INTO messages VALUES(?,?,?)",
        evt.eventId,
        matches.length ? seal(env, evt.eventId, evt) : null,
        now,
      );
      this.count(matches.length ? "accepted" : "no_subscription");
      if (matches.length) {
        const owner = principal(env);
        const ttl = Math.min(
          60 * minute,
          Date.parse(evt.timestamp) + 60 * minute - now,
        );
        if (ttl > 0) {
          const replyKey = "reply:" + keyId(env, owner, evt.data.message_id);
          if (!this.get(replyKey)) this.put(replyKey, "0", ttl);
        }
        for (const a of evt.data.attachments) {
          if (
            gifs.length < 4 &&
            a.image_id &&
            (/^image\/gif(?:\s*;|$)/i.test(a.type) || /\.gif$/i.test(a.name))
          )
            gifs.push(a.image_id);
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
    });
    await this.schedule();
    if (gifs.length) this.state.waitUntil(preserveGifs(this, gifs));
    return ack();
  }
}
