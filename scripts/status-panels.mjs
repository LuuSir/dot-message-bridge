/**
 * node scripts/status-panels.mjs [--apply]
 * QQ_BOT_ACCESS_TOKEN is a short-lived bot token, never a login cookie or AppSecret.
 * Defaults to read-only. Operates only on the global c2c/group command panels.
 * Reports actions, never tokens, IDs, per-user targets, or panel contents.
 */
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const scopes = ["c2c", "group"];
const item = {
  name: "/status",
  type: "command",
  desc: "查看龙龙的状态和更新时间",
  only_admin: false,
};
async function inspect(request, scope) {
  let cursor = "",
    global;
  const seen = new Set();
  do {
    const params = new URLSearchParams({ scope, limit: "50" });
    if (cursor) params.set("cursor", cursor);
    const page = await request("GET", "/v2/panels?" + params);
    if (
      !Array.isArray(page.records) ||
      page.records.some(
        (r) =>
          r.scope !== scope || !["all", "specific"].includes(r.target_type),
      )
    )
      throw Error("unexpected panel list");
    for (const record of page.records) {
      if (record.target_type !== "all") continue;
      if (global) throw Error("ambiguous global panel");
      global = record;
    }
    if (page.is_end === true) break;
    cursor = page.next_cursor;
    if (!cursor && page.is_end !== false) break;
    if (
      typeof cursor !== "string" ||
      !cursor ||
      seen.has(cursor) ||
      seen.size >= 20
    )
      throw Error("invalid pagination");
    seen.add(cursor);
  } while (cursor);
  if (!global)
    return {
      action: "create",
      method: "POST",
      path: "/v2/panels",
      body: { scope, target_type: "all", panel: { items: [item] } },
    };
  if (!/^[a-zA-Z0-9_-]+$/.test(global.panel_id ?? ""))
    throw Error("invalid panel ID");
  const path = "/v2/panels/" + global.panel_id;
  const detail = await request("GET", path);
  if (
    detail.scope !== scope ||
    detail.target_type !== "all" ||
    detail.panel_id !== global.panel_id ||
    !Array.isArray(detail.panel?.items)
  )
    throw Error("invalid panel detail");
  const items = detail.panel.items;
  const existing = items.filter((x) =>
    /^\/?status$/i.test(x.name?.trim() ?? ""),
  );
  if (existing.length) {
    if (
      existing.length !== 1 ||
      existing[0].type !== "command" ||
      existing[0].name !== "/status"
    )
      throw Error("conflicting status command");
    return { action: "present" };
  }
  if (items.length >= 20) throw Error("panel full");
  return {
    action: "append",
    method: "PUT",
    path,
    body: { panel: { ...detail.panel, items: [...items, item] } },
    version: detail.version,
  };
}
export async function sync(request, apply = false) {
  const plans = [];
  for (const scope of scopes)
    plans.push([scope, await inspect(request, scope)]);
  const result = {};
  for (const [scope, plan] of plans) {
    result[scope] = plan.action;
    if (!apply || plan.action === "present") continue;
    if (!isDeepStrictEqual(plan, await inspect(request, scope)))
      throw Error("panel changed, rerun check");
    await request(plan.method, plan.path, plan.body);
    if ((await inspect(request, scope)).action !== "present")
      throw Error("read-back pending, check before retry");
    result[scope] = "verified";
  }
  return result;
}
async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== "--apply"))
    throw Error("Usage: node scripts/status-panels.mjs [--apply]");
  const token = process.env.QQ_BOT_ACCESS_TOKEN;
  if (!token || /\s/.test(token))
    throw Error("Set QQ_BOT_ACCESS_TOKEN on a trusted server");
  async function request(method, path, data) {
    const res = await fetch("https://api.bot.qq.com" + path, {
      method,
      headers: {
        Authorization: "QQBot " + token,
        "Content-Type": "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      body: data ? JSON.stringify(data) : undefined,
    });
    if (!res.ok) throw Error("HTTP " + res.status);
    const response = await res.json().catch(() => {
      throw Error("unexpected QQ response");
    });
    if (response.code) throw Error("QQ error " + Number(response.code));
    return response;
  }
  console.log(await sync(request, args[0] === "--apply"));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
