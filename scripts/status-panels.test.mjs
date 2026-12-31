import { test } from "node:test";
import assert from "node:assert/strict";
import { sync } from "./status-panels.mjs";
function fixture() {
  const existing = { type: "command", name: "/other", desc: "保留" };
  const records = new Map([
    [
      "group",
      {
        scope: "group",
        panel_id: "panel_1",
        target_type: "all",
        panel: { items: [existing], remark: "keep", version: 4 },
      },
    ],
  ]);
  const writes = [];
  async function request(method, path, body) {
    const url = new URL(path, "https://dummy.invalid");
    const scope = url.searchParams.get("scope");
    if (method === "GET" && scope) {
      const row = records.get(scope);
      return {
        records: [{ scope, target_type: "specific" }, ...(row ? [row] : [])],
        is_end: true,
      };
    }
    if (method === "GET")
      return structuredClone(
        [...records.values()].find((r) => path.endsWith("/" + r.panel_id)),
      );
    writes.push(method);
    if (method === "POST") records.set("c2c", { ...body, panel_id: "panel_2" });
    else if (method === "PUT" && path === "/v2/panels/panel_1")
      records.get("group").panel = body.panel;
    else assert.fail("unexpected write");
  }
  return { records, request, writes, existing };
}
test("panel dry-run, create, preserve, verify and idempotent re-run", async () => {
  const { records, request, writes, existing } = fixture();
  assert.deepEqual(await sync(request), { c2c: "create", group: "append" });
  assert.deepEqual(writes, []);
  assert.deepEqual(await sync(request, true), {
    c2c: "verified",
    group: "verified",
  });
  const group = records.get("group").panel;
  assert.deepEqual(group.items[0], existing);
  assert.equal(group.remark, "keep");
  assert.equal(group.version, 4);
  assert.deepEqual(await sync(request, true), {
    c2c: "present",
    group: "present",
  });
  assert.deepEqual(writes, ["POST", "PUT"]);
});
test("status name conflicts block writes in both scopes", async () => {
  const { records, request, writes } = fixture();
  records.get("group").panel.items.push({ type: "link", name: "/status" });
  await assert.rejects(sync(request, true), /conflicting/);
  assert.deepEqual(writes, []);
});
test("failed list fetch cannot lead to a blind create", async () => {
  await assert.rejects(
    sync(async () => ({}), true),
    /unexpected/,
  );
});
