import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import ingress from "../ingress/onebot";
import { imageHook, maxImageBytes } from "../src/onebot";
import { Storage } from "../src/storage";
import { stageImage, readImage, retainImage } from "../src/media";
import {
  day,
  minute,
  seal,
  EVENT,
  type BridgeEvent,
  type Env,
} from "../src/common";
import { keepGroup, readHistory, recordFailure } from "../src/history";

test("ingress requires the relay secret and caps bytes even without Content-Length", async (t) => {
  const env = {
    ONEBOT_INGRESS: "a".repeat(48),
    BRIDGE_ORIGIN: "https://bridge.example.workers.dev",
  };
  const bytes = new Uint8Array([1, 2, 3]);
  const headers = {
    "Content-Type": "application/octet-stream",
    "X-Dot2QQ-Channel": "napcat-onebot-experimental",
    "X-Dot2QQ-Message": "a".repeat(64),
    "X-Dot2QQ-Slot": "2",
    Authorization: "Bearer " + env.ONEBOT_INGRESS,
  };
  const request = (body: Uint8Array, extra = {}) =>
    ingress.fetch(
      new Request("https://relay.test" + imageHook, {
        method: "POST",
        body: new Uint8Array(body),
        headers: { ...headers, ...extra },
      }),
      env,
    );
  const proxy = t.mock.method(
    globalThis,
    "fetch",
    async (url: string, init: RequestInit) => {
      assert.equal(url, env.BRIDGE_ORIGIN + imageHook);
      assert.equal(init.redirect, "manual");
      assert.equal(
        new Headers(init.headers).get("X-Dot2QQ-Message"),
        headers["X-Dot2QQ-Message"],
      );
      assert.equal(new Headers(init.headers).get("X-Dot2QQ-Slot"), "2");
      assert.equal(new Headers(init.headers).get("cookie"), null);
      assert.deepEqual(Array.from(init.body as Uint8Array), Array.from(bytes));
      return Response.json({ stored: true });
    },
  );
  assert.equal((await request(bytes, { Authorization: "" })).status, 403);
  assert.equal(
    (await request(bytes, { "Content-Type": "application/json" })).status,
    403,
  );
  assert.equal(
    (await request(bytes, { "Content-Length": String(maxImageBytes + 1) }))
      .status,
    413,
  );
  assert.equal((await request(new Uint8Array(maxImageBytes + 1))).status, 413);
  assert.equal((await request(bytes, { cookie: "test" })).status, 200);
  assert.equal(proxy.mock.callCount(), 1);
});

test("ephemeral images, group bodies and attempt logs expire independently", async (t) => {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const state = {
    storage: {
      transactionSync: (fn: () => unknown) => fn(),
      sql: {
        exec: (sql: string, ...values: (string | number | null)[]) => {
          if (!values.length && sql.startsWith("CREATE ")) {
            sqlite.exec(sql);
            return;
          }
          const q = sqlite.prepare(sql);
          if (!q.columns().length) {
            const { changes } = q.run(...values);
            return { rowsWritten: changes };
          }
          return {
            one: () => q.get(...values),
            toArray: () => q.all(...values),
          };
        },
      },
    },
  } as unknown as DurableObjectState;
  const env = {
    BRIDGE_KEY: "0f".repeat(32),
    app_id: "example",
    QQ_OPENID: "owner-id",
    OWNER_PASSWORD: "x".repeat(32),
    ONEBOT_INGRESS: "a".repeat(48),
  } as Env;
  const db = new Storage(state, env);
  const start = Date.now();
  const clock = t.mock.method(Date, "now", () => start);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const id = "img_" + "a".repeat(43),
    orphan = "img_" + "b".repeat(43);
  stageImage(db, id, png);
  stageImage(db, orphan, png);
  retainImage(db, id, start + 60 * minute);
  const room = "ob_group_" + "h".repeat(43);
  const evt: BridgeEvent = {
    name: EVENT,
    cursor: null,
    eventId: "evt_" + "c".repeat(43),
    timestamp: new Date(start).toISOString(),
    data: {
      source: "qq",
      channel: "onebot",
      chat_type: "group",
      group_id: room,
      message_id: "ob_msg",
      user_id: "ob_member_test",
      sender_is_owner: false,
      text: "hello",
      message_type: 0,
      attachments: [],
      parts: [],
      truncated: false,
    },
  };
  db.exec(
    "INSERT INTO messages VALUES(?,?,?)",
    evt.eventId,
    seal(env, evt.eventId, evt),
    start,
  );
  keepGroup(db, evt, ["a"], start);
  recordFailure(
    db,
    { event: evt.eventId, grant_id: "a", sub: "test" },
    1,
    503,
    "http",
    start + 5000,
  );
  const history = () =>
    JSON.parse(
      readHistory(db, "a", "qq_group_history", { group_id: room }).content[0]
        .text,
    ).messages;
  const failures = () =>
    JSON.parse(readHistory(db, "a", "qq_delivery_failures", {}).content[0].text)
      .failures;
  const advance = (ms: number) => {
    clock.mock.mockImplementation(() => start + ms);
    db.purge();
  };
  advance(4 * minute);
  assert.equal(
    db.exec("SELECT count(*) n FROM ephemeral WHERE k GLOB 'obsize:*'").one().n,
    1,
  );
  assert.equal((await readImage(db, id)).data, png.toString("base64"));
  assert.equal(history().length, 1);
  advance(60 * minute + 1);
  await assert.rejects(readImage(db, id), /expired/);
  assert.equal(history().length, 1);
  advance(day + 1);
  assert.equal(history().length, 0);
  assert.equal(db.exec("SELECT body FROM messages").one().body, null);
  assert.equal(failures().length, 1);
  advance(7 * day + 1);
  assert.equal(failures().length, 0);
  assert.equal(db.exec("SELECT count(*) n FROM delivery_failures").one().n, 0);
});
