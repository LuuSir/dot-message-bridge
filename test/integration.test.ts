import { decode, encode } from "silk-wasm";
import { readdirSync } from "node:fs";
import { sampleZip, makePDF } from "./doc-fixture";
import { animation } from "./gif-fixture";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { randomBytes, createPrivateKey, sign, createHmac } from "node:crypto";
import { hash, random, keyId, principal, type Env } from "../src/common";
import { setTimeout as wait } from "node:timers/promises";
const origin = "https://bridge.test",
  owner = "example_openid",
  pass = random(),
  secret = "whsec_" + randomBytes(32).toString("base64");
const redirect = "https://chatgpt.com/connector_platform_oauth_redirect",
  clientId = "https://chatgpt.com/oauth/client.json";
const signingKey = createPrivateKey({
  key: Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    Buffer.from("abcdefghijklmnop".repeat(2)),
  ]),
  format: "der",
  type: "pkcs8",
});
const events: { body: string; headers: Headers }[] = [];
const uploads: any[] = [];
const guestOutbox: Record<string, any>[] = [];
const groupOutbox: Record<string, any>[] = [];
const outbox: Record<string, any>[] = [];
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const cdn = "https://test.qpic.cn/example?opaque=private";
const gifCdn = "https://test.qpic.cn/animated?opaque=private";
let gifFetches = 0;
// Include enough trailing bytes to exercise an encrypted multi-row round trip.
const original = Buffer.concat([animation, Buffer.alloc(420000, 0)]);
let verifies = 0,
  deliveryCode = 204;
const config = () =>
  convertV4MiniflareOptions({
    workers: [
      {
        name: "bridge",
        modules: [
          { type: "ESModule", path: "dist/index.js" },
          ...readdirSync("dist")
            .filter((x) => x.endsWith(".wasm"))
            .map((x) => ({ type: "CompiledWasm" as const, path: "dist/" + x })),
        ],
        compatibilityDate: "2026-12-17",
        compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
        durableObjects: {
          BRIDGE: { className: "MessageBridge", useSQLite: true },
        },
        bindings: {
          app_id: "11111111",
          app_secret: "abcdefghijklmnop",
          BRIDGE_KEY: "f0".repeat(32),
          PUBLIC_ORIGIN: origin,
          QQ_OPENID: owner,
          QQ_GROUP_OPENID: "only-test-group",
          QQ_GROUP_MEMBER_OPENID: "owner-member",
          QQ_GROUP_MODE: "all",
          QQ_GROUP_REPLIES: "true",
          OWNER_PASSWORD: pass,
          ONEBOT_INGRESS: "a".repeat(48),
          QQ_ACCESS_MODE: "platform",
        },
        outboundService: async (req) => {
          if (req.url === "https://audio.qq.com/only.silk") {
            const { data } = await encode(new Uint8Array(6400), 16000);
            return new Response(data as any) as never;
          }
          if (req.url === "https://files.qq.com/test.zip?token=opaque")
            return new Response(sampleZip) as never;
          if (req.url === "https://files.qq.com/test.pdf")
            return new Response(makePDF()) as never;
          if (
            req.url === "https://audio.qq.com/test.wav" ||
            req.url === "https://files.oaiusercontent.com/test.wav"
          ) {
            const buffer = Buffer.alloc(6444);
            buffer.write("RIFF");
            buffer.writeUInt32LE(6436, 4);
            buffer.write("WAVEfmt ", 8);
            buffer.writeUInt32LE(16, 16);
            buffer.writeUInt16LE(1, 20);
            buffer.writeUInt16LE(1, 22);
            buffer.writeUInt32LE(16000, 24);
            buffer.writeUInt32LE(32000, 28);
            buffer.writeUInt16LE(2, 32);
            buffer.writeUInt16LE(16, 34);
            buffer.write("data", 36);
            buffer.writeUInt32LE(6400, 40);
            for (let j = 0; j < 3200; j++)
              buffer.writeInt16LE(
                Math.round(9000 * Math.sin((j * 2 * Math.PI * 440) / 16000)),
                44 + 2 * j,
              );
            return new Response(buffer) as never;
          }
          if (
            req.url ===
              "https://api.bot.qq.com/v2/groups/only-test-group/messages" ||
            req.url ===
              "https://api.bot.qq.com/v2/groups/new-test-group/messages"
          ) {
            if (req.headers.get("Authorization") !== "QQBot qq-test-token")
              return new Response(null, { status: 403 }) as never;
            if (req.url.includes("/new-test-group/")) {
              guestOutbox.push({
                ...((await req.json()) as any),
                to: "new-test-group",
              });
            } else groupOutbox.push((await req.json()) as any);
            return Response.json({ id: "group-result" }) as never;
          }
          if (
            req.url ===
              "https://api.bot.qq.com/v2/groups/only-test-group/files" ||
            req.url === "https://api.bot.qq.com/v2/users/" + owner + "/files"
          ) {
            if (req.headers.get("Authorization") !== "QQBot qq-test-token")
              return new Response(null, { status: 403 }) as never;
            const data = (await req.json()) as any;
            uploads.push({ url: req.url, ...data });
            return Response.json(
              data.srv_send_msg === false &&
                (data.file_type === 1
                  ? data.file_data === png
                  : data.file_type === 3 &&
                    Buffer.from(data.file_data, "base64")
                      .subarray(0, 10)
                      .equals(Buffer.from("\x02#!SILK_V3")))
                ? { file_info: "test-file" }
                : { code: 1 },
            ) as never;
          }
          if (req.url === gifCdn) {
            gifFetches++;
            return new Response(original, {
              status: gifFetches === 1 ? 200 : 410,
            }) as never;
          }
          if (
            req.url === cdn ||
            req.url === "https://files.oaiusercontent.com/test"
          )
            return new Response(Buffer.from(png, "base64"), {
              headers: { "Content-Type": "image/png" },
            }) as never;
          if (req.url === "https://api.bot.qq.com/app/getAppAccessToken")
            return Response.json({
              access_token: "qq-test-token",
              expires_in: "7200",
            }) as never;
          if (req.url.startsWith("https://api.bot.qq.com/v2/users/")) {
            if (req.headers.get("Authorization") !== "QQBot qq-test-token")
              return new Response(null, { status: 403 }) as never;
            const data = (await req.json()) as any;
            if (
              req.url.endsWith("/new-test-friend/messages") ||
              req.url.endsWith("/other-test-friend/messages")
            ) {
              guestOutbox.push({ ...data, to: req.url.split("/").at(-2) });
              return Response.json({ id: "guest-ok" }) as never;
            }
            if (!req.url.endsWith("/" + owner + "/messages"))
              return Response.json({ code: 2 }) as never;
            outbox.push(data);
            if (data.content === "timeout")
              return new Response(null, { status: 504 }) as never;
            return Response.json({ id: "ok" }) as never;
          }
          if (req.url === clientId)
            return Response.json({
              client_id: clientId,
              redirect_uris: [redirect],
              token_endpoint_auth_methods_supported: ["none"],
            }) as never;
          const raw = await req.text(),
            body = JSON.parse(raw),
            headers = new Headers(Object.fromEntries(req.headers));
          const id = headers.get("webhook-id")!,
            ts = headers.get("webhook-timestamp")!;
          const expected =
            "v1," +
            createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
              .update(id + "." + ts + "." + raw)
              .digest("base64");
          if (
            headers.get("webhook-signature") !== expected ||
            !headers.get("X-MCP-Subscription-Id")?.startsWith("sub_")
          )
            return new Response(null, { status: 401 }) as never;
          if (body.type === "verification") {
            verifies++;
            return Response.json({
              challenge: req.url.endsWith("/bad") ? "wrong" : body.challenge,
            }) as never;
          }
          events.push({ body: raw, headers });
          return new Response(null, { status: deliveryCode }) as never;
        },
      },
    ],
  });
test("workerd + SQLite Durable Object + OAuth + signed subscription and webhook", async (t) => {
  const mf = new Miniflare(config());
  const req = (
    path: string,
    body?: string,
    headers: Record<string, string> = {},
  ) =>
    mf.dispatchFetch(origin + path, {
      method: body !== undefined ? "POST" : "GET",
      redirect: "manual",
      headers,
      body,
    });
  const form = (path: string, p: Record<string, string>) =>
    req(path, new URLSearchParams(p).toString(), {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: origin,
    });
  let access = "",
    refresh = "";
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const r = await req(
      "/mcp",
      JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      { "Content-Type": "application/json", Authorization: "Bearer " + access },
    );
    assert.equal(r.status, 200);
    return (await r.json()) as any;
  };
  const qq = async (
    id: string,
    user = owner,
    kind = "C2C_MESSAGE_CREATE",
    extra: Record<string, unknown> = {},
  ) => {
    const body = JSON.stringify({
      op: 0,
      t: kind,
      d: {
        id,
        author: { user_openid: user },
        message_type: 102,
        content: "问",
        msg_elements: [{ content: "笔记" }],
        attachments: [
          { url: cdn, content_type: "image/png", filename: "test.png" },
          ...(id === "msg1"
            ? [
                {
                  url: gifCdn,
                  content_type: "application/octet-stream",
                  filename: "test.GIF",
                },
                {
                  filename: "test.zip",
                  content_type: "file",
                  url: "https://files.qq.com/test.zip?token=opaque",
                },
                {
                  filename: "test.pdf",
                  content_type: "application/pdf",
                  url: "https://files.qq.com/test.pdf",
                },
                {
                  filename: "test.wav",
                  content_type: "voice",
                  url: "https://audio.qq.com/test.wav",
                },
              ]
            : []),
        ],
        timestamp: new Date().toISOString(),
        ...extra,
      },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = sign(null, Buffer.from(ts + body), signingKey).toString("hex");
    const r = await req("/qq/webhook", body, {
      "X-Signature-Ed25519": sig,
      "X-Signature-Timestamp": ts,
      "X-Bot-Appid": "11111111",
    });
    assert.deepEqual(await r.json(), { op: 12, d: 0 });
  };
  const sub = {
    name: "message.received",
    arguments: { user_id: owner, source: "qq" },
    delivery: { url: "https://chatgpt.com/receiver", secret, mode: "webhook" },
    cursor: null,
  };
  try {
    await t.test(
      "reject unauthorized, invalid origin, oversized body and missing QQ signature",
      async () => {
        assert.equal((await req("/mcp", "{}")).status, 401);
        assert.equal(
          (await req("/mcp", "{}", { Origin: "https://evil.test" })).status,
          403,
        );
        assert.equal(
          (await req("/qq/webhook", "x".repeat(530000))).status,
          413,
        );
        assert.equal((await req("/qq/webhook", '{"op":0}')).status, 401);
        assert.equal((await req("/_ingest", "{}")).status, 404);
        assert.equal((await req("/_status")).status, 404);
      },
    );
    await t.test(
      "authorization code bound to issuer, resource and S256 verifier",
      async () => {
        assert.equal(
          (
            await req(
              "/oauth/register",
              JSON.stringify({ redirect_uris: ["https://example.org/oauth"] }),
            )
          ).status,
          400,
        );
        const pkce = random();
        const args = {
          response_type: "code",
          client_id: clientId,
          redirect_uri: redirect,
          state: random(),
          resource: origin + "/mcp",
          code_challenge_method: "S256",
          code_challenge: hash(pkce),
          scope: "messages:read",
        };
        const path = "/oauth/authorize?" + new URLSearchParams(args);
        const html = await (await req(path)).text();
        const nonce = html.match(/name="nonce" value="([^"]+)"/)?.[1];
        assert.ok(nonce, html.slice(0, 100));
        assert.equal(
          (await form(path, { nonce, password: "incorrect" })).status,
          403,
        );
        const r = await form(path, { nonce, password: pass });
        assert.equal(r.status, 303);
        const dest = new URL(r.headers.get("location")!);
        assert.equal(dest.searchParams.get("iss"), origin);
        assert.equal(dest.searchParams.get("state"), args.state);
        const data = {
          grant_type: "authorization_code",
          resource: args.resource,
          code: dest.searchParams.get("code")!,
          code_verifier: pkce,
          client_id: clientId,
          redirect_uri: redirect,
        };
        assert.equal(
          (await form("/oauth/token", { ...data, code_verifier: random() }))
            .status,
          400,
        );
        assert.equal(
          (
            await form("/oauth/token", {
              ...data,
              resource: "https://evil.test/mcp",
            })
          ).status,
          400,
        );
        const token = (await (await form("/oauth/token", data)).json()) as any;
        access = token.access_token;
        refresh = token.refresh_token;
        assert.ok(access && refresh);
        const deny = await rpc("tools/call", {
          name: "qq_send_text",
          arguments: { mode: "proactive", text: "no", request_id: "deny-test" },
        });
        assert.equal(deny.result.isError, true);
        assert.equal(outbox.length, 0);
        assert.equal((await form("/oauth/token", data)).status, 400);
      },
    );
    if (!access) return;
    await t.test(
      "MCP discovery, tools, filter rejection, failed verification",
      async () => {
        assert.deepEqual(
          (await rpc("initialize", { protocolVersion: "2025-03-26" })).result
            .capabilities.events,
          {},
        );
        assert.equal(
          (await rpc("server/discover")).result.resultType,
          "complete",
        );
        assert.equal(
          (await rpc("events/list")).result.events[0].name,
          sub.name,
        );
        assert.equal(
          (await rpc("tools/list")).result.tools[0].name,
          "bridge_status",
        );
        for (const args of [
          { source: "ilink" },
          { user_id: "somebody" },
          { unknown: "bad" },
        ])
          assert.equal(
            (await rpc("events/subscribe", { ...sub, arguments: args })).error
              .code,
            -32602,
          );
        assert.equal(
          (
            await rpc("events/subscribe", {
              ...sub,
              delivery: { ...sub.delivery, secret: "whsec_YWJj" },
            })
          ).error.code,
          -32602,
        );
        const invalid = await rpc("events/subscribe", {
          ...sub,
          delivery: { ...sub.delivery, url: "https://chatgpt.com/bad" },
        });
        assert.equal(invalid.error.code, -32015);
        assert.equal(invalid.error.data.reason, "challenge_failed");
      },
    );
    await t.test(
      "subscription renews with canonical identity and bounded verification cache",
      async () => {
        const a = await rpc("events/subscribe", sub),
          b = await rpc("events/subscribe", {
            ...sub,
            arguments: { source: "qq", user_id: owner },
            ttlMs: 900000,
          });
        assert.ok(a.result, a.error?.message);
        assert.equal(a.result.id, b.result.id);
        assert.equal(b.result.cursor, null);
        assert.equal(verifies, 2);
        assert.ok(Date.parse(b.result.refreshBefore) <= Date.now() + 900000);
      },
    );
    await t.test(
      "QQ C2C filtering, dedup and actual alarm delivery",
      async () => {
        await qq("foreign", "other");
        await qq("group", owner, "GROUP_AT_MESSAGE_CREATE");
        await qq("msg1");
        await qq("msg1");
        for (let i = 0; i < 30 && !events.length; i++) await wait(100);
        assert.equal(events.length, 1);
        const evt = JSON.parse(events[0].body);
        assert.equal(evt.eventId, events[0].headers.get("webhook-id"));
        assert.equal(evt.name, "message.received");
        assert.deepEqual(evt.data.parts, ["笔记"]);
        const result = JSON.parse(
          (await rpc("tools/call", { name: "bridge_status" })).result.content[0]
            .text,
        );
        assert.equal(result.deliveries[0].n, 1);
        assert.equal(
          result.metrics.find((x: any) => x.k === "duplicates").n,
          1,
        );
      },
    );
    await t.test(
      "read actual QQ image via opaque handle, without leaking CDN URLs",
      async () => {
        const image_id = JSON.parse(events[0].body).data.attachments[0]
          .image_id;
        assert.ok(image_id && !events[0].body.includes("private"));
        const result = (
          await rpc("tools/call", {
            name: "qq_read_image",
            arguments: { image_id },
          })
        ).result;
        assert.deepEqual(result.content, [
          { type: "image", mimeType: "image/png", data: png },
        ]);
        assert.equal(
          (
            await rpc("tools/call", {
              name: "qq_read_image",
              arguments: { image_id: "img_" + random() },
            })
          ).result.isError,
          true,
        );
      },
    );
    await t.test(
      "GIF prefetch, original, timeline, pagination and input validation via read-only MCP",
      async () => {
        const image_id = JSON.parse(events[0].body).data.attachments[1]
          .image_id;
        assert.ok(image_id);
        const read = async (p: Record<string, unknown> = {}) =>
          (
            await rpc("tools/call", {
              name: "qq_read_image",
              arguments: { image_id, ...p },
            })
          ).result;
        for (let i = 0; i < 30 && !gifFetches; i++) await wait(50);
        assert.equal(gifFetches, 1);
        const first = await read();
        assert.equal(
          first.content[0].mimeType,
          "image/png",
          JSON.stringify(first.content[0]).slice(0, 100),
        );
        const meta = JSON.parse(first.content[1].text);
        assert.equal(meta.original_cached, true);
        assert.equal(meta.frame_count, 3);
        assert.equal(meta.duration_ms, 190);
        assert.equal(meta.original_bytes, original.length);
        assert.equal(JSON.stringify(first).includes("private"), false);
        const timeline = (await read({ mode: "timing" })).content;
        assert.equal(timeline.length, 1);
        assert.deepEqual(
          JSON.parse(timeline[0].text).frame_delay_ms,
          [30, 40, 120],
        );
        const part = await read({ start_frame: 2, count: 1 });
        assert.equal(JSON.parse(part.content[1].text).next_frame, 3);
        const copy = await read({ mode: "original" });
        assert.equal(copy.content[0].mimeType, "image/gif");
        assert.ok(Buffer.from(copy.content[0].data, "base64").equals(original));
        for (const bad of [
          { mode: "bad" },
          { mode: "original", count: 2 },
          { start_frame: 4 },
          { start_frame: 0 },
          { count: 10 },
          { count: 1.5 },
          { url: gifCdn },
        ])
          assert.equal((await read(bad)).isError, true);
        assert.equal(gifFetches, 1);
      },
    );
    await t.test(
      "workerd file handles, archive, embedded Office and PDF",
      async () => {
        const tools = (await rpc("tools/list")).result.tools.map(
          (x: any) => x.name,
        );
        for (const name of [
          "qq_reply_group_image",
          "qq_reply_group_voice",
          "qq_send_voice",
          "qq_read_file",
          "longlong_update_status",
          "longlong_status_history",
          "qq_group_history",
          "qq_delivery_failures",
        ])
          assert.ok(tools.includes(name));
        assert.equal(
          (
            await rpc("tools/call", {
              name: "longlong_update_status",
              arguments: { status: "busy", request_id: "readonly-1" },
            })
          ).result.isError,
          true,
        );
        const files = JSON.parse(events[0].body).data.attachments;
        assert.ok(!events[0].body.includes("files.qq.com"));
        async function read(index: number, opts: Record<string, unknown> = {}) {
          const result = (
            await rpc("tools/call", {
              name: "qq_read_file",
              arguments: { file_id: files[index].file_id, ...opts },
            })
          ).result;
          assert.ok(!result.isError, JSON.stringify(result));
          return JSON.parse(result.content[0].text);
        }
        assert.equal((await read(2)).count, 3);
        assert.equal(
          (await read(2, { entry: "笔记/说明.md" })).text,
          "你好，龙龙！",
        );
        assert.equal(
          (await read(2, { entry: "lesson.docx" })).text,
          "点心 & 茶\n第二段",
        );
        assert.equal((await read(3)).text, "Bridge PDF");
      },
    );
    await t.test(
      "write scope requires separate consent, routes replies to owner and deduplicates sends",
      async (subtest) => {
        const pkce = random();
        const path =
          "/oauth/authorize?" +
          new URLSearchParams({
            client_id: clientId,
            redirect_uri: redirect,
            resource: origin + "/mcp",
            state: random(),
            response_type: "code",
            code_challenge_method: "S256",
            code_challenge: hash(pkce),
            scope: "messages:read messages:send",
          });
        const page = await (await req(path)).text();
        const nonce = page.match(/name="nonce" value="([^"]+)"/)![1];
        assert.ok(page.includes("发送权限"));
        const auth = await form(path, { nonce, password: pass });
        const code = new URL(auth.headers.get("location")!).searchParams.get(
          "code",
        )!;
        const token = (await (
          await form("/oauth/token", {
            grant_type: "authorization_code",
            client_id: clientId,
            redirect_uri: redirect,
            code,
            code_verifier: pkce,
          })
        ).json()) as any;
        const original = access;
        access = token.access_token;
        const send = async (name: string, args: Record<string, unknown>) =>
          JSON.parse(
            (await rpc("tools/call", { name, arguments: args })).result
              .content[0].text,
          );
        const args = {
          mode: "reply",
          message_id: "msg1",
          request_id: "reply-test-1",
        };
        const txt = { ...args, text: "你好" };
        assert.equal(
          (await send("qq_send_text", { ...txt, user_id: "foreign" })).status,
          "error",
        );
        assert.equal(
          (await send("qq_send_text", { ...txt, message_id: "nonexistent" }))
            .status,
          "error",
        );
        assert.equal((await send("qq_send_text", txt)).status, "sent");
        assert.equal((await send("qq_send_text", txt)).duplicate, true);
        assert.equal(
          (await send("qq_send_text", { ...txt, text: "different" })).reason,
          "request_id_conflict",
        );
        assert.deepEqual(outbox, [
          { msg_type: 0, content: "你好", msg_id: "msg1", msg_seq: 1 },
        ]);
        const image_id = JSON.parse(events[0].body).data.attachments[0]
          .image_id;
        assert.equal(
          (
            await send("qq_send_image", {
              ...args,
              request_id: "reply-test-2",
              image_id,
            })
          ).status,
          "sent",
        );
        assert.deepEqual(outbox[1], {
          msg_type: 7,
          media: { file_info: "test-file" },
          msg_id: "msg1",
          msg_seq: 2,
        });
        const file = {
          file_id: "test-file",
          download_url: "https://files.oaiusercontent.com/test",
        };
        assert.equal(
          (
            await send("qq_send_image", {
              ...args,
              request_id: "reply-test-3",
              file,
            })
          ).status,
          "sent",
        );
        assert.equal(
          (await send("qq_send_text", { ...txt, request_id: "reply-test-4" }))
            .status,
          "sent",
        );
        assert.equal(
          (await send("qq_send_text", { ...txt, request_id: "reply-test-5" }))
            .status,
          "error",
        );
        const active = {
          mode: "proactive",
          text: "timeout",
          request_id: "outbound-unique",
        };
        assert.equal((await send("qq_send_text", active)).status, "unknown");
        assert.equal((await send("qq_send_text", active)).duplicate, true);
        assert.equal(outbox.length, 5);
        assert.equal(outbox[4].msg_id, undefined);
        await subtest.test(
          "send a WAV as a private SILK voice note",
          async () => {
            const request = {
              mode: "proactive",
              file: {
                file_id: "voice",
                download_url: "https://files.oaiusercontent.com/test.wav",
              },
              request_id: "proactive-voice",
            };
            const result = await send("qq_send_voice", request);
            assert.equal(result.status, "sent", JSON.stringify(result));
            assert.equal(
              (await send("qq_send_voice", request)).duplicate,
              true,
            );
            assert.equal(outbox.length, 6);
            assert.equal(outbox[5].msg_type, 7);
            assert.equal(uploads.at(-1).file_type, 3);
            assert.equal(uploads.at(-1).file_name, "voice.silk");
            const audio = await decode(
              Buffer.from(uploads.at(-1).file_data, "base64"),
              16000,
            );
            // Verify decoded PCM size, the codec duration field can include padding.
            assert.equal(audio.data.byteLength, 6400);
            assert.ok(audio.data.some((x) => x !== 0));
            assert.equal(
              (await send("qq_send_voice", { ...request, text: "extra" }))
                .status,
              "error",
            );
            assert.equal(
              (
                await send("qq_send_voice", {
                  mode: "proactive",
                  text: "hi",
                  request_id: "disabled-tts",
                })
              ).status,
              "error",
            );
          },
        );
        await subtest.test(
          "signed group reply scope and voice read via MCP",
          async () => {
            const groupSub = {
              ...sub,
              arguments: { source: "qq", chat_type: "group" },
            };
            const subscribed = await rpc("events/subscribe", groupSub);
            assert.ok(subscribed.result);
            const scopes = JSON.parse(
              (await rpc("tools/call", { name: "bridge_status" })).result
                .content[0].text,
            );
            assert.equal(scopes.group_subscriptions, 2);
            assert.equal(scopes.all_members_subscriptions, 1);
            const d = {
              author: { member_openid: "member2" },
              group_openid: "only-test-group",
              attachments: [
                {
                  content_type: "voice",
                  asr_refer_text: "说话",
                  voice_wav_url: "https://audio.qq.com/test.wav",
                },
                { url: cdn, content_type: "image/png" },
                {
                  url: "https://audio.qq.com/only.silk",
                  content_type: "voice",
                },
              ],
            };
            const before = events.length;
            await qq("foreign-group", owner, "GROUP_MESSAGE_CREATE", {
              ...d,
              group_openid: "",
            });
            await qq("robot", owner, "GROUP_MESSAGE_CREATE", {
              ...d,
              author: { ...d.author, bot: true },
            });
            await qq("group-1", owner, "GROUP_MESSAGE_CREATE", d);
            await qq("group-1", owner, "GROUP_AT_MESSAGE_CREATE", d);
            for (let n = 0; n < 30 && events.length === before; n++)
              await wait(100);
            assert.equal(events.length, before + 1);
            const data = JSON.parse(events[before].body).data;
            assert.equal(data.chat_type, "group");
            assert.equal(data.mentioned, false);
            assert.equal(data.sender_is_owner, false);
            assert.equal(data.message_id, "group-1");
            assert.ok(data.text.includes("说话"));
            const audio_id = data.attachments[0].audio_id;
            const voice = async (params: Record<string, unknown>) =>
              (
                await rpc("tools/call", {
                  name: "qq_read_voice",
                  arguments: params,
                })
              ).result;
            const decoded = await voice({
              audio_id: data.attachments[2].audio_id,
            });
            assert.equal(
              decoded.content[0].mimeType,
              "audio/wav",
              decoded.content[0].text,
            );
            assert.equal(
              Buffer.from(decoded.content[0].data, "base64").length,
              6444,
            );
            const result = await voice({ audio_id });
            assert.equal(result.content[0].mimeType, "audio/wav");
            assert.equal(result.content[0].type, "audio");
            assert.equal(
              JSON.parse(
                (await voice({ audio_id, mode: "transcript" })).content[0].text,
              ).transcript,
              "说话",
            );
            assert.equal(
              (await voice({ audio_id: "aud_" + random() })).isError,
              true,
            );
            assert.equal((await voice({ audio_id, url: cdn })).isError, true);
            const reply = {
              message_id: "group-1",
              text: "群内答案",
              request_id: "group-reply-1",
            };
            assert.equal(
              (await send("qq_send_text", { ...reply, mode: "reply" })).status,
              "error",
            );
            for (const bad of [
              { message_id: "msg1" },
              { mode: "proactive" },
              { group_id: "other" },
              { text: "<@all>" },
            ])
              assert.equal(
                (await send("qq_reply_group", { ...reply, ...bad })).status,
                "error",
              );
            assert.equal((await send("qq_reply_group", reply)).status, "sent");
            assert.equal((await send("qq_reply_group", reply)).duplicate, true);
            assert.deepEqual(groupOutbox, [
              {
                msg_type: 0,
                content: "群内答案",
                msg_id: "group-1",
                msg_seq: 1,
              },
            ]);
            const media = {
              message_id: reply.message_id,
              request_id: "group-image-1",
            };
            assert.equal(
              (
                await send("qq_reply_group_voice", {
                  ...media,
                  audio_id: JSON.parse(events[0].body).data.attachments[4]
                    .audio_id,
                })
              ).reason,
              "group_media_required",
            );
            assert.equal(
              (await send("qq_reply_group_image", { ...media, image_id }))
                .reason,
              "group_media_required",
            );
            assert.equal(
              (
                await send("qq_reply_group_image", {
                  ...media,
                  image_id: data.attachments[1].image_id,
                })
              ).status,
              "sent",
            );
            assert.equal(uploads.at(-1).file_type, 1);
            assert.match(uploads.at(-1).url, /groups\/only-test-group\/files$/);
            assert.equal(
              (
                await send("qq_reply_group_voice", {
                  ...media,
                  audio_id,
                  request_id: "group-voice-1",
                })
              ).status,
              "sent",
            );
            assert.equal(uploads.at(-1).file_type, 3);
            assert.equal(
              (
                await send("qq_reply_group_image", {
                  ...media,
                  file,
                  request_id: "group-image-2",
                })
              ).status,
              "sent",
            );
            for (let j = 1; j < 4; j++)
              assert.deepEqual(groupOutbox[j], {
                msg_type: 7,
                media: { file_info: "test-file" },
                msg_id: "group-1",
                msg_seq: j + 1,
              });
            for (let i = 5; i <= 6; i++)
              assert.equal(
                (
                  await send("qq_reply_group", {
                    ...reply,
                    request_id: "group-reply-" + i,
                  })
                ).status,
                i < 6 ? "sent" : "error",
              );
            assert.equal(groupOutbox.length, 5);
            await rpc("events/unsubscribe", {
              ...groupSub,
              delivery: { url: sub.delivery.url, mode: "webhook" },
            });
            events.splice(before);
          },
        );
        await subtest.test(
          "OneBot HMAC relay stays separate from official QQ",
          async (onebotTest) => {
            const before = events.length,
              official = outbox.length;
            const hook = "/hooks/napcat",
              poll = "/onebot/poll",
              ack = "/onebot/ack";
            const relay = async (
              path: string,
              body: unknown = {},
              token = path === hook ? "a" : "b",
            ) =>
              req(path, JSON.stringify(body), {
                "Content-Type": "application/json",
                Authorization: "Bearer " + token.repeat(48),
                "X-Dot2QQ-Channel": "napcat-onebot-experimental",
              });
            const msg = {
              kind: "owner",
              peer: "1".repeat(64),
              sender: "2".repeat(64),
              id: "3".repeat(64),
              time: Math.floor(Date.now() / 1000),
              text: "synthetic",
            };
            assert.equal((await relay(hook, msg, "b")).status, 403);
            assert.equal((await relay(poll, {}, "a")).status, 404);
            assert.equal((await relay(poll)).status, 404);
            assert.equal((await relay(ack)).status, 404);
            for (const text of [
              "/status",
              "[at] /status",
              "[reply][at]  /STATUS",
              "龙龙尚未上报状态。",
              "龙龙 · 空闲\n休息中\n状态变更 2026-01-02 08:04:00\n最后更新 2026-01-02 08:06:00（北京时间）",
            ]) {
              assert.deepEqual(
                await (await relay(hook, { ...msg, text })).json(),
                { accepted: false, filtered: true },
              );
            }
            assert.equal((await relay(hook, { ...msg, time: 0 })).status, 422);
            assert.deepEqual(await (await relay(hook, msg)).json(), {
              accepted: true,
            });
            assert.deepEqual(await (await relay(hook, msg)).json(), {
              accepted: false,
            });
            for (let n = 0; n < 35 && events.length === before; n++)
              await wait(100);
            const data = JSON.parse(events[before].body).data;
            assert.equal(data.channel, "onebot");
            assert.equal(data.message_id, "ob_" + msg.id);
            const reply = {
              mode: "reply",
              message_id: data.message_id,
              request_id: "onebot-text-test",
              text: "ok",
            };
            assert.equal(
              (await send("qq_send_text", reply)).reason,
              "onebot_receive_only",
            );
            assert.equal(
              (
                await send("qq_reply_group", {
                  request_id: "no-ob-group",
                  message_id: data.message_id,
                  text: "no",
                })
              ).reason,
              "onebot_receive_only",
            );
            assert.deepEqual(
              await (
                await relay(hook, {
                  ...msg,
                  id: "4".repeat(64),
                  kind: "friend",
                })
              ).json(),
              { accepted: false },
            );
            const all = { ...sub, arguments: { source: "qq" } };
            await rpc("events/subscribe", all);
            for (const kind of ["friend", "group"]) {
              const id = (kind === "group" ? "5" : "6").repeat(64);
              const idx = events.length;
              assert.deepEqual(
                await (await relay(hook, { ...msg, id, kind })).json(),
                { accepted: true },
              );
              for (let n = 0; n < 35 && events.length === idx; n++)
                await wait(100);
              const evt = JSON.parse(events[idx].body).data;
              assert.equal(evt.sender_is_owner, false);
              assert.equal(
                evt.chat_type,
                kind === "group" ? "group" : "direct",
              );
              assert.notEqual(evt.user_id, owner);
              assert.equal(
                (
                  await send("qq_send_text", {
                    ...reply,
                    request_id: "onebot-stop-" + kind,
                    message_id: evt.message_id,
                  })
                ).status,
                "error",
              );
            }
            await onebotTest.test(
              "OneBot group image uploads, nested forwards, exact MCP originals and send isolation",
              async () => {
                const photo = Buffer.from(png, "base64"),
                  animationBytes = Buffer.concat([
                    animation,
                    Buffer.alloc(420000),
                  ]);
                const upload = (
                  id: string,
                  slot: number,
                  bytes: Buffer,
                  token = "a",
                ) =>
                  mf.dispatchFetch(origin + hook + "/image", {
                    method: "POST",
                    body: new Uint8Array(bytes),
                    headers: {
                      "Content-Type": "application/octet-stream",
                      Authorization: "Bearer " + token.repeat(48),
                      "X-Dot2QQ-Channel": "napcat-onebot-experimental",
                      "X-Dot2QQ-Message": id,
                      "X-Dot2QQ-Slot": String(slot),
                    },
                  });
                const read = async (image_id: string, mode = "original") =>
                  (
                    await rpc("tools/call", {
                      name: "qq_read_image",
                      arguments: { image_id, mode },
                    })
                  ).result;
                const id = "7".repeat(64);
                assert.equal((await upload(id, 0, photo, "b")).status, 403);
                assert.equal((await upload(id, 24, photo)).status, 422);
                assert.equal(
                  (await upload(id, 0, Buffer.from("<html>".repeat(12))))
                    .status,
                  415,
                );
                assert.equal((await upload(id, 0, photo)).status, 200);
                assert.equal((await upload(id, 0, photo)).status, 200);
                assert.equal((await upload(id, 0, animationBytes)).status, 409);
                const local = {
                  BRIDGE_KEY: "f0".repeat(32),
                  app_id: "11111111",
                  QQ_OPENID: owner,
                  OWNER_PASSWORD: pass,
                  PUBLIC_ORIGIN: origin,
                } as Env;
                const expected =
                  "img_" +
                  keyId(local, "onebot-image", principal(local), id, 0);
                assert.equal((await read(expected)).isError, true);
                const postImages = async (id: string, paths: string[]) => {
                  const start = events.length;
                  const body = {
                    ...msg,
                    kind: "group",
                    id,
                    text: "[图片1]",
                    sender_name: " 小鹿\n测试 ",
                    images: paths.map((element) => ({
                      element,
                      url: "https://test.invalid/signed",
                      image_id: "not-accepted",
                    })),
                  };
                  assert.deepEqual(await (await relay(hook, body)).json(), {
                    accepted: true,
                  });
                  assert.deepEqual(await (await relay(hook, body)).json(), {
                    accepted: false,
                  });
                  for (let i = 0; i < 40 && events.length === start; i++)
                    await wait(100);
                  assert.equal(events.length, start + 1);
                  const raw = events[start].body;
                  assert.doesNotMatch(
                    raw,
                    /test\.invalid|not-accepted|iVBOR|R0lGOD/,
                  );
                  const { data } = JSON.parse(raw);
                  assert.equal(data.channel, "onebot");
                  assert.equal(data.sender_name, "小鹿 测试");
                  assert.equal(data.chat_type, "group");
                  assert.deepEqual(
                    data.attachments.map((v: any) => v.element),
                    paths,
                  );
                  return data.attachments;
                };
                const single = await postImages(id, ["1"]);
                assert.equal(single[0].image_id, expected);
                assert.equal(single[0].size, photo.length);
                assert.equal(single[0].type, "image/png");
                assert.equal(
                  (await read(expected, "preview")).content[0].data,
                  png,
                );
                assert.equal((await upload(id, 0, photo)).status, 409);
                assert.equal(
                  (
                    await send("qq_send_image", {
                      mode: "proactive",
                      image_id: expected,
                      request_id: "onebot-no-reuse",
                    })
                  ).reason,
                  "onebot_receive_only",
                );
                const mid = "8".repeat(64);
                assert.equal(
                  (await upload(mid, 0, animationBytes)).status,
                  200,
                );
                assert.equal((await upload(mid, 2, photo)).status, 200);
                const multi = await postImages(mid, [
                  "1.1.2",
                  "1.2.1",
                  "1.2.2.1.1",
                ]);
                assert.equal(multi[1].availability, "missing_url");
                assert.equal(multi[1].image_id, undefined);
                assert.equal(
                  new Set([expected, multi[0].image_id, multi[2].image_id])
                    .size,
                  3,
                );
                assert.equal(multi[0].type, "image/gif");
                assert.equal(
                  (await read(multi[0].image_id)).content[0].data,
                  animationBytes.toString("base64"),
                );
                assert.equal(
                  (await read(multi[2].image_id)).content[0].data,
                  png,
                );
                assert.equal(
                  JSON.parse(
                    (await read(multi[0].image_id, "timing")).content[0].text,
                  ).original_cached,
                  true,
                );
                const last = JSON.parse(events.at(-1)!.body);
                const group_id = last.data.group_id;
                const range = {
                  group_id,
                  limit: 1,
                  start_time: last.timestamp,
                  end_time: new Date(
                    Date.parse(last.timestamp) + 1000,
                  ).toISOString(),
                };
                const firstPage = await send("qq_group_history", range);
                assert.equal(firstPage.messages.length, 1);
                assert.equal(
                  firstPage.messages[0].message_id,
                  last.data.message_id,
                );
                assert.equal(firstPage.messages[0].event_id, last.eventId);
                assert.equal(firstPage.messages[0].user_id, last.data.user_id);
                assert.equal(firstPage.messages[0].sender_name, "小鹿 测试");
                assert.deepEqual(firstPage.messages[0].attachments, multi);
                assert.ok(firstPage.next_cursor);
                const next = { ...range, cursor: firstPage.next_cursor };
                const secondPage = await send("qq_group_history", next);
                assert.equal(
                  secondPage.messages[0].attachments[0].image_id,
                  expected,
                );
                assert.notEqual(
                  secondPage.messages[0].message_id,
                  last.data.message_id,
                );
                assert.equal(
                  (await send("qq_group_history", { ...range, limit: 50 }))
                    .messages.length,
                  3,
                );
                for (const args of [
                  {},
                  { ...next, group_id: "ob_group_" + random() },
                  { ...next, start_time: undefined },
                  { ...range, limit: 51 },
                  { ...range, start_time: "2026-02-31T00:00:00Z" },
                  { group_id: "private" },
                ])
                  assert.equal(
                    (await send("qq_group_history", args)).error,
                    "invalid_parameters",
                  );
                assert.deepEqual(
                  (
                    await send("qq_group_history", {
                      group_id,
                      end_time: last.timestamp,
                    })
                  ).messages,
                  [],
                );
                assert.deepEqual(
                  (
                    await send("qq_group_history", {
                      group_id: "ob_group_" + random(),
                    })
                  ).messages,
                  [],
                );
                const activeToken = access;
                access = original;
                try {
                  assert.deepEqual(
                    (await send("qq_group_history", { group_id })).messages,
                    [],
                  );
                } finally {
                  access = activeToken;
                }
                const bad = {
                  ...msg,
                  id: "9".repeat(64),
                  images: [{ element: "https://test.invalid" }],
                };
                assert.equal((await relay(hook, bad)).status, 422);
                assert.equal(
                  (
                    await relay(hook, {
                      ...bad,
                      images: Array(25).fill({ element: "1" }),
                    })
                  ).status,
                  422,
                );
              },
            );
            await rpc("events/unsubscribe", {
              ...all,
              delivery: { url: sub.delivery.url, mode: "webhook" },
            });
            assert.equal(outbox.length, official);
            events.splice(before);
          },
        );

        await subtest.test(
          "platform C2C and group routing, private history, local status and no approval replay",
          async () => {
            const before = events.length,
              sent = outbox.length,
              grouped = groupOutbox.length;
            const all = { ...sub, arguments: { source: "qq" } };
            await rpc("events/subscribe", all);
            const group = "new-test-group",
              friend = "new-test-friend";
            const plain = {
              message_type: 0,
              msg_elements: [],
              attachments: [],
            };
            const direct = (id: string, content: string, user = owner) =>
              qq(id, user, "C2C_MESSAGE_CREATE", { ...plain, content });
            const ask = (
              id: string,
              content = "<@bot> /status",
              room = group,
              t = "GROUP_AT_MESSAGE_CREATE",
            ) =>
              qq(id, owner, t, {
                ...plain,
                content,
                group_openid: room,
                author: { member_openid: "another-member", nickname: "另一位" },
              });
            async function until(check: () => boolean) {
              for (let i = 0; i < 100 && !check(); i++) await wait(30);
              assert.ok(check());
            }
            let counter = 0;
            async function admin(content: string) {
              const id = "admin-" + ++counter;
              await direct(id, content);
              await until(() => outbox.some((x) => x.msg_id === id));
              return outbox.find((x) => x.msg_id === id)!.content as string;
            }
            const history = (args = {}) =>
              send("longlong_status_history", args);
            const report = (
              status: string,
              request_id: string,
              public_note?: string,
            ) =>
              send("longlong_update_status", {
                status,
                request_id,
                public_note,
              });
            assert.equal((await history()).current, null);
            assert.equal((await req("/_relation", "{}")).status, 404);
            await ask("prebound", "/status", "only-test-group");
            await until(() => groupOutbox.length === grouped + 1);
            assert.match(groupOutbox.at(-1)!.content, /尚未上报/);
            for (const invalid of [
              "two\nlines",
              "@everyone",
              "<@bot>",
              "https://invalid",
              "a".repeat(81),
            ])
              assert.equal(
                (await report("busy", "invalid-1", invalid)).error,
                "invalid_parameters",
              );
            assert.equal(
              (await report("constructor", "invalid-2")).error,
              "invalid_parameters",
            );
            const a = await report("busy", "status-1", "正在处理");
            assert.equal(a.changed, true);
            await wait(35);
            const b = await report("busy", "status-2", "即将完成");
            assert.equal(b.changed, false);
            assert.equal(a.current.changed_at, b.current.changed_at);
            assert.ok(a.current.updated_at < b.current.updated_at);
            assert.equal(
              (await report("busy", "status-2", "即将完成")).duplicate,
              true,
            );
            assert.equal(
              (await report("idle", "status-2")).error,
              "request_id_conflict",
            );
            assert.equal((await history()).history.length, 1);
            await qq("added", owner, "FRIEND_ADD", {
              author: undefined,
              openid: friend,
            });
            await qq("joined", owner, "GROUP_ADD_ROBOT", {
              author: undefined,
              group_openid: group,
            });
            await ask("general", "/status", group, "GROUP_MESSAGE_CREATE");
            await ask("general");
            await ask("general");
            await ask("mention");
            await direct("guest-status", "/status", friend);
            await direct("guest-status", "/status", friend);
            await direct("owner-status", "/status");
            await until(
              () => guestOutbox.length === 3 && outbox.length === sent + 1,
            );
            assert.equal(guestOutbox.filter((m) => m.to === group).length, 2);
            assert.equal(
              guestOutbox.find((m) => m.to === friend)!.msg_id,
              "guest-status",
            );
            for (const m of guestOutbox)
              assert.match(
                m.content,
                /忙碌\n即将完成\n状态变更 .*?\n最后更新 .*?北京时间/,
              );
            assert.equal(events.length, before);
            assert.equal(
              (await report("idle", "status-3")).current.public_note,
              "",
            );
            const page = await history({ limit: 1 });
            assert.equal(page.history.length, 1);
            assert.equal(
              (await history({ before_seq: page.next_before_seq })).history[0]
                .status,
              "busy",
            );
            assert.match(await admin("状态历史"), /空闲[\s\S]*忙碌/);
            const reply = async (
              id: string,
              request_id: string,
              group = false,
            ) =>
              send(group ? "qq_reply_group" : "qq_send_text", {
                ...(group ? {} : { mode: "reply" }),
                message_id: id,
                request_id,
                text: "ok",
              });
            await ask("ordinary", "hello", group, "GROUP_MESSAGE_CREATE");
            await ask("ordinary", "hello", group);
            await until(() => events.length === before + 1);
            const first = JSON.parse(events.at(-1)!.body).data;
            assert.equal(first.channel, "official");
            assert.equal(first.sender_is_owner, false);
            assert.match(first.group_id, /^ofg_/);
            assert.equal(first.sender_name, "另一位");
            const groupLog = await send("qq_group_history", {
              group_id: first.group_id,
            });
            assert.equal(groupLog.messages.length, 1);
            assert.equal(groupLog.messages[0].text, first.text);
            assert.equal(groupLog.messages[0].sender_name, "另一位");
            assert.equal(
              (await reply(first.message_id, "bad-guest-group")).status,
              "error",
            );
            assert.equal(
              (await reply(first.message_id, "good-guest-group", true)).status,
              "sent",
            );
            assert.equal(guestOutbox.at(-1)!.to, group);
            assert.equal(guestOutbox.at(-1)!.msg_id, "ordinary");
            for (const [n, peer] of [friend, "other-test-friend"].entries()) {
              await direct("shared-id", "解释一下 /status 的用途", peer);
              await until(() => events.length === before + 2 + n);
              const dm = JSON.parse(events.at(-1)!.body).data;
              assert.match(dm.user_id, /^ofu_/);
              assert.equal(dm.sender_is_owner, false);
              assert.ok(!JSON.stringify(dm).includes(peer));
              assert.equal(
                (await reply(dm.message_id, "no-group-guest-" + n, true))
                  .status,
                "error",
              );
              assert.equal(
                (await reply(dm.message_id, "good-guest-reply-" + n)).status,
                "sent",
              );
              assert.equal(
                (await reply(dm.message_id, "good-guest-reply-" + n)).duplicate,
                true,
              );
              assert.equal(guestOutbox.at(-1)!.to, peer);
              assert.equal(guestOutbox.at(-1)!.msg_id, "shared-id");
              assert.equal(
                (
                  await send("qq_send_image", {
                    mode: "reply",
                    request_id: "no-owner-media-" + n,
                    message_id: dm.message_id,
                    image_id,
                  })
                ).reason,
                "peer_media_required",
              );
            }
            await wait(300);
            assert.equal(events.length, before + 3);
            assert.equal(guestOutbox.length, 6);
            assert.equal(groupOutbox.length, grouped + 1);
            assert.equal(outbox.length, sent + counter + 1);
            assert.equal(
              (await send("bridge_status", {})).policy.onebot,
              "receive_only",
            );
            await rpc("events/unsubscribe", {
              ...all,
              delivery: { url: sub.delivery.url, mode: "webhook" },
            });
            events.splice(before);
          },
        );
        access = original;
      },
    );
    await t.test(
      "transient error retries with stable event and fresh timestamp",
      async () => {
        deliveryCode = 503;
        await qq("msg2");
        for (let i = 0; i < 30 && events.length < 2; i++) await wait(100);
        deliveryCode = 204;
        for (let i = 0; i < 85 && events.length < 3; i++) await wait(100);
        assert.equal(events.length, 3);
        assert.equal(events[1].body, events[2].body);
        const event_id = JSON.parse(events[1].body).eventId;
        const failures = async () =>
          JSON.parse(
            (
              await rpc("tools/call", {
                name: "qq_delivery_failures",
                arguments: { event_id },
              })
            ).result.content[0].text,
          ).failures;
        let list = await failures();
        for (let i = 0; i < 20 && list[0]?.current_status !== "sent"; i++) {
          await wait(50);
          list = await failures();
        }
        assert.equal(list.length, 1);
        assert.equal(list[0].current_status, "sent");
        assert.equal(list[0].http_status, 503);
        assert.equal(list[0].attempt, 1);
        assert.equal(list[0].attempts, 2);
        assert.equal(list[0].next_retry_at, null);
        assert.ok(
          Date.parse(list[0].scheduled_retry_at) >
            Date.parse(list[0].failed_at),
        );
        assert.doesNotMatch(
          JSON.stringify(list),
          /https|whsec|msg2|private|问/,
        );
        assert.notEqual(
          events[1].headers.get("webhook-timestamp"),
          events[2].headers.get("webhook-timestamp"),
        );
      },
    );
    await t.test(
      "idempotent unsubscribe and expiry prevent delivery",
      async () => {
        const d = {
          ...sub,
          delivery: { url: sub.delivery.url, mode: "webhook" },
        };
        for (let i = 0; i < 2; i++)
          assert.deepEqual((await rpc("events/unsubscribe", d)).result, {});
        await qq("msg3");
        await rpc("events/subscribe", { ...sub, ttlMs: 20 });
        await wait(180);
        await qq("msg4");
        await wait(300);
        assert.equal(events.length, 3);
      },
    );
    await t.test(
      "413 drops only that event, 410 stops the subscription",
      async () => {
        await rpc("events/subscribe", { ...sub, arguments: { source: "qq" } });
        const status = async () =>
          JSON.parse(
            (await rpc("tools/call", { name: "bridge_status" })).result
              .content[0].text,
          );
        for (const code of [413, 410]) {
          deliveryCode = code;
          await qq("terminal-" + code);
          let result = await status();
          for (
            let n = 0;
            n < 30 &&
            !result.deliveries.some((d: { code: number }) => d.code === code);
            n++
          ) {
            await wait(100);
            result = await status();
          }
          const row = result.deliveries.find(
            (d: { code: number }) => d.code === code,
          );
          assert.equal(row.status, code === 410 ? "gone" : "failed");
          assert.equal(result.subscriptions, code === 410 ? 0 : 1);
        }
        deliveryCode = 204;
        const page = async (args = {}) =>
          JSON.parse(
            (
              await rpc("tools/call", {
                name: "qq_delivery_failures",
                arguments: { limit: 1, ...args },
              })
            ).result.content[0].text,
          );
        const latest = await page();
        assert.equal(latest.failures[0].http_status, 410);
        assert.equal(latest.failures[0].current_status, "gone");
        assert.equal(latest.failures[0].scheduled_retry_at, null);
        const previous = await page({ cursor: latest.next_cursor });
        assert.equal(previous.failures[0].http_status, 413);
        assert.equal(previous.failures[0].current_status, "failed");
        await qq("after-410");
        await wait(200);
        assert.equal(events.length, 5);
      },
    );
    await t.test("refresh and revoke invalidate future dispatch", async () => {
      const values = {
        grant_type: "refresh_token",
        refresh_token: refresh,
        client_id: clientId,
      };
      const tokens = (await (await form("/oauth/token", values)).json()) as any;
      assert.ok(tokens.access_token);
      access = tokens.access_token;
      assert.equal((await form("/oauth/token", values)).status, 400);
      await rpc("events/subscribe", sub);
      assert.equal(
        (await form("/oauth/revoke", { token: tokens.refresh_token })).status,
        200,
      );
      assert.equal(
        (await req("/mcp", "{}", { Authorization: "Bearer " + access })).status,
        401,
      );
      await qq("msg5");
      await wait(300);
      assert.equal(events.length, 5);
    });
  } finally {
    await mf.dispose();
  }
});
