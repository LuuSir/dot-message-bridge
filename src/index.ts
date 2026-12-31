import { DurableObject } from "cloudflare:workers";
import type { Chat } from "./group";
import { Storage } from "./storage";
import { ack, qq } from "./qq";
import { relation } from "./channels";
import { response, TooLarge, type Env, type Obj } from "./common";
import { endpoint, drain } from "./service";
import { onebot, relayAuth, relayPaths } from "./onebot";

export class MessageBridge extends DurableObject<Env> {
  store: Storage;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Storage(ctx, env);
  }
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (relayPaths.has(path)) return onebot(this.store, request, path);
    if (path === "/_relation") {
      const { kind, d } = await request.json<{ kind: string; d: Obj }>();
      relation(this.store, kind, d);
      return ack();
    }
    if (path === "/_ingest") {
      const { d, chat } = await request.json<{ d: Obj; chat: Chat }>();
      return this.store.ingest(d, chat);
    }
    if (path === "/_count") {
      this.store.count(await request.text());
      return response({});
    }
    if (path === "/_status") return this.store.setup(request);
    return endpoint(this.store, request);
  }
  async alarm() {
    this.store.purge();
    try {
      await drain(this.store);
    } finally {
      await this.store.schedule();
    }
  }
}
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    try {
      const url = new URL(req.url),
        p = url.pathname;
      const bridge = () => env.BRIDGE.get(env.BRIDGE.idFromName("personal-v1"));
      if (
        env.SETUP_KEY &&
        (p.startsWith("/qq") ||
          (req.method === "POST" &&
            p !== "/mcp" &&
            !p.startsWith("/oauth") &&
            p !== "/_status"))
      ) {
        const step =
          p === "/qq/webhook"
            ? req.method === "POST"
              ? "qq_post"
              : "qq_other_method"
            : "other_path";
        ctx.waitUntil(
          bridge().fetch(env.PUBLIC_ORIGIN + "/_count", {
            method: "POST",
            body: step,
          }),
        );
      }
      if (p === "/health") return response({ ok: true });
      if (
        !/^[a-f0-9]{64}$/.test(env.BRIDGE_KEY) ||
        !env.PUBLIC_ORIGIN ||
        url.origin !== env.PUBLIC_ORIGIN
      )
        return response({ error: "unavailable" }, 503);
      if (relayPaths.has(p)) {
        if (!relayAuth(env, req, p)) return response({}, 403);
        return await bridge().fetch(req);
      }
      if (p === "/qq/webhook") {
        if (req.method !== "POST") return response({}, 405, { Allow: "POST" });
        return await qq(
          req,
          env,
          (d, chat) =>
            bridge().fetch(env.PUBLIC_ORIGIN + "/_ingest", {
              method: "POST",
              body: JSON.stringify({ d, chat }),
            }),
          (key) => {
            if (env.SETUP_KEY)
              ctx.waitUntil(
                bridge().fetch(env.PUBLIC_ORIGIN + "/_count", {
                  method: "POST",
                  body: key,
                }),
              );
          },
          (kind, d) =>
            bridge().fetch(env.PUBLIC_ORIGIN + "/_relation", {
              method: "POST",
              body: JSON.stringify({ kind, d }),
            }),
        );
      }
      if (p === "/_status" && !env.SETUP_KEY) return response({}, 404);
      if (
        ![
          "/mcp",
          "/_status",
          "/.well-known/oauth-protected-resource/mcp",
          "/.well-known/oauth-protected-resource",
          "/.well-known/oauth-authorization-server",
          "/oauth/authorize",
          "/oauth/register",
          "/oauth/token",
          "/oauth/revoke",
        ].includes(p)
      )
        return response({}, 404);
      if (
        req.headers.has("Origin") &&
        ![env.PUBLIC_ORIGIN, "https://chatgpt.com"].includes(
          req.headers.get("Origin")!,
        )
      )
        return response({}, 403);
      return await bridge().fetch(req);
    } catch (e) {
      return e instanceof TooLarge
        ? response({ error: "body_too_large" }, 413)
        : response({ error: "unavailable" }, 503);
    }
  },
} satisfies ExportedHandler<Env>;
