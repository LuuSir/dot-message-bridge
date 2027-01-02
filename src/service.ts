import { response, object, readBody, TooLarge, type Obj } from "./common";
import type { Storage } from "./storage";
import { oauth, authorized, challenge } from "./oauth";
import { subscribe, catalog, deliver, RpcError } from "./events";
import { CallbackError } from "./webhook";
import { canReplyGroup } from "./group";
import { sendNames, sendTools, sendTool } from "./send";
import { maySend } from "./oauth";
import { fileDescriptor, fileTool } from "./files";
import { voiceTool, voiceDescriptor } from "./voice";
import { imageTool, readDescriptor } from "./media";
import { groupHistory, deliveryFailures, readHistory } from "./history";
import { current, updateTool, historyTool, presenceTool } from "./presence";

const serverInfo = { name: "message-bridge", version: "1.6.0" };
const capabilities = { tools: {}, events: {} };
const status = {
  name: "bridge_status",
  title: "Check message bridge status",
  description:
    "Inspect QQ pairing, subscription and delivery counts and the last public self-report. No chat contents or credentials. Update the public status only via longlong_update_status.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  securitySchemes: [{ type: "oauth2", scopes: ["messages:read"] }],
};
const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
async function rpc(db: Storage, method: string, p: Obj, grant: string) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion:
          versions.find((v) => v === p.protocolVersion) ?? versions[0],
        capabilities,
        serverInfo,
      };
    case "server/discover":
      return { supportedVersions: ["2026-07-28"], capabilities, serverInfo };
    case "ping":
      return {};
    case "tools/list":
      return {
        tools: [
          status,
          updateTool,
          historyTool,
          groupHistory,
          deliveryFailures,
          readDescriptor,
          voiceDescriptor,
          fileDescriptor,
          ...sendTools(db),
        ],
      };
    case "tools/call":
      if (p.name === groupHistory.name || p.name === deliveryFailures.name)
        return readHistory(
          db,
          grant,
          p.name,
          p.arguments === undefined ? {} : p.arguments,
        );
      if (p.name === updateTool.name || p.name === historyTool.name)
        return presenceTool(
          db,
          grant,
          p.name,
          p.arguments === undefined ? {} : p.arguments,
        );
      if (typeof p.name === "string" && sendNames.has(p.name))
        return sendTool(db, grant, p.name, p.arguments);
      if (p.name === "qq_read_file") return fileTool(db, p.arguments);
      if (p.name === "qq_read_voice") return voiceTool(db, p.arguments);
      if (p.name === "qq_read_image") return imageTool(db, p.arguments);
      if (
        p.name !== "bridge_status" ||
        (p.arguments !== undefined &&
          (!object(p.arguments) || Object.keys(p.arguments).length > 0))
      )
        throw new RpcError(-32602, "Invalid tool");
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ...db.status(),
              longlong: current(db),
              can_send: maySend(db, grant),
              can_reply_group: canReplyGroup(db.env) && maySend(db, grant),
            }),
          },
        ],
      };
    case "events/list":
      db.count("events_list");
      return { events: [catalog] };
    case "events/subscribe":
      db.count("subscription_request");
      return await subscribe(db, grant, p);
    case "events/unsubscribe":
      db.count("unsubscribe_request");
      return await subscribe(db, grant, p, true);
    default:
      throw new RpcError(-32601, "Method not found");
  }
}
async function mcp(db: Storage, req: Request) {
  if (req.method !== "POST") return response({}, 405, { Allow: "POST" });
  const grant = authorized(db, req);
  if (!grant) {
    if (db.env.SETUP_KEY) db.count("auth_required");
    return challenge(db.env);
  }
  if (
    req.headers.get("content-type")?.split(";")[0].trim() !== "application/json"
  )
    return response({}, 415);
  let id: string | number | null = null;
  const fail = (code: number, message: string, data?: Obj) =>
    response({
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data ? { data } : {}) },
    });
  let msg: unknown;
  try {
    msg = JSON.parse((await readBody(req, 32768)).toString());
  } catch (e) {
    if (e instanceof TooLarge) throw e;
    return fail(-32700, "Parse error");
  }
  if (!object(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string")
    return fail(-32600, "Invalid request");
  if (!("id" in msg)) return new Response(null, { status: 202 });
  if (typeof msg.id !== "string" && typeof msg.id !== "number")
    return fail(-32600, "Invalid request");
  id = msg.id;
  const p = msg.params === undefined ? {} : msg.params;
  if (!object(p)) return fail(-32602, "Invalid parameters");
  try {
    const result = await rpc(db, msg.method, p, grant);
    const modern =
      msg.method === "server/discover" ||
      req.headers.get("MCP-Protocol-Version") === "2026-07-28";
    return response({
      jsonrpc: "2.0",
      id,
      result: modern ? { resultType: "complete", ...result } : result,
    });
  } catch (e) {
    if (e instanceof RpcError) return fail(e.code, e.message, e.data);
    if (e instanceof CallbackError)
      return fail(-32015, "CallbackEndpointError", { reason: e.reason });
    return fail(-32603, "Internal error");
  }
}
export async function endpoint(db: Storage, req: Request) {
  const path = new URL(req.url).pathname;
  try {
    return await (path === "/mcp" ? mcp(db, req) : oauth(db, req));
  } catch (e) {
    if (e instanceof TooLarge)
      return response({ error: "body_too_large" }, 413);
    throw e;
  } finally {
    if (req.method === "POST" || path === "/oauth/authorize")
      await db.schedule();
  }
}
export const drain = deliver;
