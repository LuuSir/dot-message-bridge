import { relayAuth, imageHook, maxImageBytes } from "../src/onebot";
import { readBody, response, TooLarge, type Env } from "../src/common";

type Secrets = Pick<Env, "ONEBOT_INGRESS"> & {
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
      const image = path === imageHook;
      const body = await readBody(req, image ? maxImageBytes : 49152);
      const res = await fetch(env.BRIDGE_ORIGIN + path, {
        method: "POST",
        redirect: "manual",
        body,
        signal: AbortSignal.timeout(8000),
        headers: {
          "Content-Type": image
            ? "application/octet-stream"
            : "application/json",
          ...(image
            ? {
                "X-Dot2QQ-Message": req.headers.get("X-Dot2QQ-Message") ?? "",
                "X-Dot2QQ-Slot": req.headers.get("X-Dot2QQ-Slot") ?? "",
              }
            : {}),
          Authorization: req.headers.get("Authorization")!,
          "X-Dot2QQ-Channel": req.headers.get("X-Dot2QQ-Channel")!,
        },
      });
      if (res.status !== 200)
        return response({}, res.status >= 400 ? res.status : 502);
      return response(await res.json());
    } catch (e) {
      if (e instanceof TooLarge) return response({}, 413);
      return response({}, 502);
    }
  },
} satisfies ExportedHandler<Secrets>;
