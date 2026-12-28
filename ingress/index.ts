// Optional public relay on a different account. No credentials, storage, or logging.
export default {
  async fetch(request: Request, env: { BRIDGE_ORIGIN: string }) {
    if (new URL(request.url).pathname !== "/qq/webhook")
      return new Response(null, { status: 404 });
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    if (Number(request.headers.get("content-length")) > 524288)
      return new Response(null, { status: 413 });
    const headers = new Headers({
      "Content-Type": "application/json",
      "User-Agent": "MessageBridgeIngress/1.0",
    });
    for (const key of [
      "X-Bot-Appid",
      "X-Signature-Ed25519",
      "X-Signature-Timestamp",
    ]) {
      const v = request.headers.get(key);
      if (v) headers.set(key, v);
    }
    const origin = new URL(env.BRIDGE_ORIGIN);
    if (
      origin.protocol !== "https:" ||
      origin.origin !== env.BRIDGE_ORIGIN ||
      !origin.hostname.endsWith(".workers.dev")
    )
      return new Response(null, { status: 503 });
    try {
      const r = await fetch(origin.origin + "/qq/webhook", {
        method: "POST",
        headers,
        body: request.body,
        redirect: "manual",
        signal: AbortSignal.timeout(9000),
      });
      if (r.status >= 300 && r.status < 400)
        return new Response(null, { status: 502 });
      return new Response(r.body, {
        status: r.status,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      });
    } catch {
      return new Response(null, { status: 502 });
    }
  },
} satisfies ExportedHandler<{ BRIDGE_ORIGIN: string }>;
