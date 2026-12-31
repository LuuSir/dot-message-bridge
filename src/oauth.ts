import {
  configured,
  day,
  hash,
  keyId,
  minute,
  object,
  principal,
  random,
  readBody,
  response,
  same,
  type Env,
} from "./common";
import type { Storage } from "./storage";

const clientURL = "https://chatgpt.com/oauth/client.json",
  redirect = "https://chatgpt.com/connector_platform_oauth_redirect",
  scope = "messages:read";
export const sendScope = "messages:send";
const both = scope + " " + sendScope;
const allowedRedirect = (uri: string) =>
  uri === redirect ||
  /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{5,160}$/.test(uri);
const dcrId = (env: Env, uri: string) =>
  "client_" + keyId(env, "client", env.PUBLIC_ORIGIN, uri);
const resource = (env: Env) => env.PUBLIC_ORIGIN + "/mcp";
const invalid = (error = "invalid_request") => response({ error }, 400);
export const challenge = (env: Env) =>
  response({ error: "unauthorized" }, 401, {
    "WWW-Authenticate":
      'Bearer resource_metadata="' +
      env.PUBLIC_ORIGIN +
      '/.well-known/oauth-protected-resource/mcp", scope="' +
      scope +
      '"',
  });
type Grant = { client: string; owner: string; aud: string; permission: string };
type AuthCode = Grant & { redirect: string; challenge: string };
type Token = { grant: string };
function lookup<T>(db: Storage, key: string): T | undefined {
  const raw = db.get(key);
  return raw ? JSON.parse(raw) : undefined;
}
export function grantValid(db: Storage, id: string) {
  const g = lookup<Grant>(db, "grant:" + id);
  return (
    configured(db.env) &&
    g?.owner === principal(db.env) &&
    g.aud === resource(db.env) &&
    (g.permission === scope || g.permission === both)
  );
}
export function maySend(db: Storage, grant: string) {
  return (
    grantValid(db, grant) &&
    lookup<Grant>(db, "grant:" + grant)?.permission === both
  );
}
export function authorized(db: Storage, req: Request) {
  const secret = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(
    req.headers.get("authorization") || "",
  )?.[1];
  const t = secret ? lookup<Token>(db, "access:" + hash(secret)) : undefined;
  return t && grantValid(db, t.grant) ? t.grant : undefined;
}
function rate(db: Storage, bucket: string, limit: number) {
  const k = "limit:" + bucket + ":" + Math.floor(Date.now() / minute);
  const hits = Number(db.get(k) || 0);
  if (hits >= limit) return true;
  db.put(k, String(hits + 1), 2 * minute);
  return false;
}
function unique(p: URLSearchParams) {
  return [...p.keys()].length === new Set(p.keys()).size;
}
async function form(req: Request) {
  if (
    req.headers.get("content-type")?.split(";")[0].trim() !==
    "application/x-www-form-urlencoded"
  )
    return;
  const params = new URLSearchParams((await readBody(req, 16384)).toString());
  if (unique(params)) return params;
}
async function clientAllowed(db: Storage, client: string, uri: string) {
  if (!allowedRedirect(uri)) return false;
  if (same(client, dcrId(db.env, uri))) return true;
  if (client !== clientURL || uri !== redirect) return false;
  if (db.get("cimd")) return true;
  try {
    const r = await fetch(clientURL, {
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return false;
    const c = JSON.parse((await readBody(r, 16384)).toString());
    if (
      c.client_id !== clientURL ||
      !Array.isArray(c.redirect_uris) ||
      !c.redirect_uris.includes(uri) ||
      !(
        c.token_endpoint_auth_method === "none" ||
        c.token_endpoint_auth_methods_supported?.includes("none")
      )
    )
      return false;
    db.put("cimd", "1", 60 * minute);
    return true;
  } catch {
    return false;
  }
}
function page(nonce: string, send: boolean) {
  return new Response(
    `<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>授权 ChatGPT · Message Bridge</title>
 <style>body{font:17px/1.65 system-ui;margin:auto;max-width:27rem;padding:10vh 1.5rem;color:#182d36;background:#f6f7f4}small{color:#066555}h1{font-size:1.6rem}input,button{box-sizing:border-box;width:100%;font:inherit;border:1px solid #acc0bc;border-radius:8px;margin:8px 0;padding:12px}button{background:#0b6052;color:white;cursor:pointer}label{font-weight:600}</style>
 <small>Message Bridge / QQ</small><h1>${send ? "允许 ChatGPT 收发 QQ 消息" : "允许 ChatGPT 读取 QQ 消息"}</h1>
 <p>读取公开状态历史和已配对账号以及服务范围内好友和群聊的授权消息，包括文字、图片、语音、文档、ZIP 和转发内容。连接后，在目标 ChatGPT 会话中发起订阅才会推送。</p>
 ${send ? "<p><strong>发送权限</strong> 允许在原官方私聊回复文字、图片和语音，并更新用户和群可查询的公开状态和说明。若管理员允许群回复，可在原群中公开回复文字、图片和语音。OneBot 仅接收消息。启用文字朗读时，朗读内容会发送到 Azure 语音服务。</p>" : "<p>仅授予读取权限，不能发消息或更新状态。</p>"}<p>请确认你刚刚在 ChatGPT 发起了连接。取消可直接关闭此页。</p>
 <form method="post"><input type="hidden" name="nonce" value="${nonce}"><label>桥接服务登录密码<input required name="password" type="password" autocomplete="current-password" placeholder="OWNER_PASSWORD"></label><button>授权给 ChatGPT</button></form></html>`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com; frame-ancestors 'none'; base-uri 'none'",
        "Referrer-Policy": "same-origin",
      },
    },
  );
}
function issue(db: Storage, grant: string, g: Grant) {
  const at = random(),
    rt = random();
  db.put("grant:" + grant, JSON.stringify(g), 30 * day);
  db.put("access:" + hash(at), JSON.stringify({ grant }), 60 * minute);
  db.put("refresh:" + hash(rt), JSON.stringify({ grant }), 30 * day);
  return response({
    access_token: at,
    token_type: "Bearer",
    expires_in: 3600,
    refresh_token: rt,
    scope: g.permission,
  });
}
function revoke(db: Storage, id: string) {
  db.del("grant:" + id);
  for (const s of db
    .exec<{ id: string }>("SELECT id FROM subs WHERE grant_id=?", id)
    .toArray()) {
    db.exec(
      "UPDATE deliveries SET status='revoked' WHERE sub=? AND status='pending'",
      s.id,
    );
    db.exec("DELETE FROM subs WHERE id=?", s.id);
  }
  db.clearBodies();
}
export async function oauth(db: Storage, req: Request) {
  const env = db.env,
    issuer = env.PUBLIC_ORIGIN,
    url = new URL(req.url),
    path = url.pathname,
    p = url.searchParams,
    post = req.method === "POST";
  const aud = resource(env);
  if (env.SETUP_KEY) {
    if (path === "/oauth/authorize")
      db.count(post ? "authorize_post" : "authorize_get");
    if (path === "/oauth/token") db.count("token_request");
    if (path.startsWith("/.well-known/")) db.count("oauth_metadata");
  }
  if (
    req.method === "GET" &&
    path.startsWith("/.well-known/oauth-protected-resource")
  )
    return response({
      resource: aud,
      authorization_servers: [issuer],
      scopes_supported: [scope, sendScope, "offline_access"],
      bearer_methods_supported: ["header"],
    });
  if (
    req.method === "GET" &&
    path === "/.well-known/oauth-authorization-server"
  )
    return response({
      issuer,
      authorization_endpoint: issuer + "/oauth/authorize",
      token_endpoint: issuer + "/oauth/token",
      registration_endpoint: issuer + "/oauth/register",
      revocation_endpoint: issuer + "/oauth/revoke",
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [scope, sendScope, "offline_access"],
    });
  if (post && path === "/oauth/register") {
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req, 16384)).toString());
    } catch {
      return invalid();
    }
    if (
      !object(body) ||
      !Array.isArray(body.redirect_uris) ||
      body.redirect_uris.length !== 1 ||
      typeof body.redirect_uris[0] !== "string" ||
      !allowedRedirect(body.redirect_uris[0])
    )
      return invalid("invalid_redirect_uri");
    if (
      body.token_endpoint_auth_method &&
      body.token_endpoint_auth_method !== "none"
    )
      return invalid("invalid_client_metadata");
    return response(
      {
        client_id: dcrId(env, body.redirect_uris[0]),
        redirect_uris: body.redirect_uris,
        client_name: "ChatGPT",
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: both,
      },
      201,
    );
  }
  if (!configured(env)) return response({ error: "pairing_required" }, 503);
  if (path === "/oauth/authorize" && (post || req.method === "GET")) {
    const client = p.get("client_id") || "",
      uri = p.get("redirect_uri") || "",
      pkce = p.get("code_challenge") || "",
      state = p.get("state") || "";
    if (
      !unique(p) ||
      url.search.length > 8192 ||
      !state ||
      p.get("response_type") !== "code" ||
      p.get("resource") !== aud ||
      p.get("code_challenge_method") !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/.test(pkce) ||
      !(await clientAllowed(db, client, uri))
    )
      return invalid();
    if (
      (p.get("scope") || scope)
        .split(" ")
        .some((s) => s !== scope && s !== sendScope && s !== "offline_access")
    )
      return invalid("invalid_scope");
    const nonce = (ts: string) => ts + "." + keyId(env, "form", url.search, ts);
    const requestedScopes = (p.get("scope") || scope).split(" ");
    const send = requestedScopes.includes(sendScope);
    if (!requestedScopes.includes(scope)) return invalid("invalid_scope");
    if (!post) return page(nonce(String(Date.now())), send);
    const values = await form(req);
    const n = values?.get("nonce") || "",
      ts = n.split(".")[0];
    if (
      req.headers.get("Origin") !== issuer ||
      !/^\d{13}$/.test(ts) ||
      Math.abs(Date.now() - Number(ts)) > 10 * minute ||
      !same(n, nonce(ts))
    )
      return invalid();
    if (rate(db, "login", 10)) return response({ error: "slow_down" }, 429);
    if (!same(values?.get("password") || "", env.OWNER_PASSWORD!))
      return response({ error: "access_denied" }, 403);
    const code = random();
    const grant: AuthCode = {
      owner: principal(env),
      aud,
      permission: send ? both : scope,
      client,
      redirect: uri,
      challenge: pkce,
    };
    db.count("consent");
    db.put("code:" + hash(code), JSON.stringify(grant), 2 * minute);
    const dest = new URL(uri);
    dest.searchParams.set("code", code);
    dest.searchParams.set("state", state);
    dest.searchParams.set("iss", issuer);
    return new Response(null, {
      status: 303,
      headers: {
        Location: dest.href,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  }
  if (!post || !["/oauth/token", "/oauth/revoke"].includes(path))
    return response({}, 405);
  const values = await form(req);
  if (!values) return invalid();
  const client = values.get("client_id"),
    requested = values.get("resource");
  if (path === "/oauth/revoke") {
    const key = hash(values.get("token") || "");
    const t =
      lookup<Token>(db, "refresh:" + key) ?? lookup<Token>(db, "access:" + key);
    if (
      t &&
      (!client || lookup<Grant>(db, "grant:" + t.grant)?.client === client)
    )
      db.txn(() => revoke(db, t.grant));
    return response({});
  }
  if (!client || (requested && aud !== requested))
    return invalid("invalid_target");
  if (
    values.has("scope") &&
    values
      .get("scope")!
      .split(" ")
      .some((s) => s !== scope && s !== sendScope && s !== "offline_access")
  )
    return invalid("invalid_scope");
  const matchingScope = (value: string) =>
    !values.has("scope") ||
    values.get("scope")!.split(" ").includes(sendScope) === (value === both);
  const gt = values.get("grant_type");
  if (gt === "authorization_code") {
    const verifier = values.get("code_verifier") || "",
      k = "code:" + hash(values.get("code") || "");
    const c = lookup<AuthCode>(db, k);
    if (
      !c ||
      !matchingScope(c.permission) ||
      c.owner !== principal(env) ||
      client !== c.client ||
      c.aud !== aud ||
      values.get("redirect_uri") !== c.redirect ||
      !/^[-._~a-zA-Z0-9]{43,128}$/.test(verifier) ||
      !same(hash(verifier), c.challenge)
    )
      return invalid("invalid_grant");
    return db.txn(() => {
      db.del(k);
      db.count("connected");
      return issue(db, random(), {
        owner: c.owner,
        client,
        aud,
        permission: c.permission,
      });
    });
  }
  if (gt === "refresh_token") {
    const k = "refresh:" + hash(values.get("refresh_token") || ""),
      t = lookup<Token>(db, k);
    const g = t && lookup<Grant>(db, "grant:" + t.grant);
    if (
      !t ||
      !g ||
      !matchingScope(g.permission) ||
      client !== g.client ||
      !grantValid(db, t.grant)
    )
      return invalid("invalid_grant");
    return db.txn(() => {
      db.del(k);
      return issue(db, t.grant, g);
    });
  }
  return invalid("unsupported_grant_type");
}
