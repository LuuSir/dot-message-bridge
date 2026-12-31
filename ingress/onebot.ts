import { relayAuth } from "../src/onebot";
import { readBody, response, type Env } from "../src/common";

type Secrets = Pick<Env, "ONEBOT_INGRESS" | "ONEBOT_POLL"> & {
  BRIDGE_ORIGIN: string;
};

export default {
  async fetch(req: Request, env: Secrets) {
    const path = new URL(req.url).pathname;
    if (!relayAuth(env, req, path)) return response({}, 403);
    try {
      if (
        !/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(
          env.BRIDGE_ORIGIN,
        )
      )
        return response({}, 503);
      const body = await readBody(req, 49152);
      const res = await fetch(env.BRIDGE_ORIGIN + path, {
        method: "POST",
        redirect: "manual",
        body,
        signal: AbortSignal.timeout(8000),
        headers: {
          "Content-Type": "application/json",
          Authorization: req.headers.get("Authorization")!,
          "X-Dot2QQ-Channel": req.headers.get("X-Dot2QQ-Channel")!,
        },
      });
      if (res.status !== 200)
        return response({}, res.status >= 400 ? res.status : 502);
      return response(await res.json());
    } catch {
      return response({}, 502);
    }
  },
} satisfies ExportedHandler<Secrets>;
