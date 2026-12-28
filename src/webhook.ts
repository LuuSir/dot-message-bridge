import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import { keyId, minute, random, readBody, same } from "./common";
import type { Storage } from "./storage";
export type Destination = {
  url: string;
  secret: string;
  previous?: string;
  rotateUntil?: number;
};
export class CallbackError extends Error {
  constructor(public reason: string) {
    super("CallbackEndpointError");
  }
}
export function target(input: unknown) {
  if (
    typeof input !== "string" ||
    input.length > 4096 ||
    /[\s\\#]/.test(input) ||
    !/^https:\/\/[a-z0-9.-]+(?::443)?\//i.test(input)
  )
    throw new CallbackError("invalid_url");
  const u = new URL(input);
  if (
    u.port ||
    u.username ||
    u.password ||
    u.protocol !== "https:" ||
    !/(?:^|\.)(?:chatgpt\.com|openai\.com)$/.test(u.hostname) ||
    u.hostname.includes("..") ||
    u.pathname === "/"
  )
    throw new CallbackError("invalid_url");
  return u.href;
}
export function validSecret(secret: unknown): secret is string {
  if (
    typeof secret !== "string" ||
    !/^whsec_[a-zA-Z0-9+/]{32,86}={0,2}$/.test(secret)
  )
    return false;
  const s = secret.slice(6),
    bytes = Buffer.from(s, "base64");
  const encoded = bytes.toString("base64");
  return (
    bytes.length >= 24 &&
    bytes.length <= 64 &&
    (s === encoded || s === encoded.replace(/=+$/, ""))
  );
}
export function signature(
  secret: string,
  id: string,
  ts: number,
  body: string,
) {
  if (!validSecret(secret)) throw Error("signing key");
  return (
    "v1," +
    createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
      .update(id + "." + ts + "." + body)
      .digest("base64")
  );
}
export type Post = (url: string, init: RequestInit) => Promise<Response>;
export async function post(
  dest: Destination,
  sub: string,
  id: string,
  body: string,
  send: Post = fetch,
) {
  if (Buffer.byteLength(body) > 262144)
    return new Response(null, { status: 413 });
  // Production transport is Workers global fetch. The edge checks IPs at connection
  // time and validates TLS for the original hostname. Never follow a Location.
  const url = target(dest.url);
  const ts = Math.floor(Date.now() / 1000),
    sigs = [signature(dest.secret, id, ts, body)];
  if (dest.previous && (dest.rotateUntil ?? 0) > Date.now())
    sigs.push(signature(dest.previous, id, ts, body));
  return send(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(ts),
      "webhook-signature": sigs.join(" "),
      "X-MCP-Subscription-Id": sub,
    },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
  });
}
export async function verifyCallback(
  db: Storage,
  owner: string,
  sub: string,
  dest: Destination,
  send?: Post,
) {
  const key = "verified:" + keyId(db.env, owner, target(dest.url));
  if (db.get(key)) return;
  const challenge = random(),
    until = Date.now() + 10000;
  try {
    const res = await post(
      dest,
      sub,
      "verify_" + random(),
      JSON.stringify({ type: "verification", challenge }),
      send,
    );
    if (!res.ok) {
      await res.body?.cancel();
      throw new CallbackError(
        res.status >= 500
          ? "http_5xx"
          : res.status >= 400
            ? "http_4xx"
            : "challenge_failed",
      );
    }
    let echoed: unknown;
    try {
      echoed = JSON.parse((await readBody(res, 4096)).toString())?.challenge;
    } catch {
      throw new CallbackError("challenge_failed");
    }
    if (
      Date.now() >= until ||
      typeof echoed !== "string" ||
      !same(echoed, challenge)
    )
      throw new CallbackError("challenge_failed");
    db.put(key, "1", 10 * minute);
  } catch (e) {
    if (e instanceof CallbackError) throw e;
    throw new CallbackError(
      e instanceof Error && /timeout|abort/i.test(e.name)
        ? "timeout"
        : "connection_refused",
    );
  }
}
