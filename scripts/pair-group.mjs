import { spawnSync } from "node:child_process";
const {
  PUBLIC_ORIGIN: origin,
  SETUP_KEY: key,
  CLOUDFLARE_ACCOUNT_ID: account,
} = process.env;
const [action, mode = "owner_mentions", flag] = process.argv.slice(2);
if (
  !origin ||
  !origin.startsWith("https://") ||
  new URL(origin).origin !== origin ||
  !key ||
  key.length < 32 ||
  !["start", "finish"].includes(action) ||
  !["owner_mentions", "mentions", "all"].includes(mode) ||
  (flag !== undefined && flag !== "--allow-replies") ||
  (action === "finish" && !account)
)
  throw Error(
    "Set PUBLIC_ORIGIN, SETUP_KEY and CLOUDFLARE_ACCOUNT_ID. Use start or finish [owner_mentions|mentions|all] [--allow-replies].",
  );
const r = await fetch(origin + "/_status?pair=group", {
  method: action === "start" ? "POST" : "GET",
  headers: {
    Authorization: "Bearer " + key,
    "User-Agent": "MessageBridgeSetup/1.0",
  },
  redirect: "error",
  signal: AbortSignal.timeout(15000),
});
if (!r.ok) throw Error("Setup failed with HTTP " + r.status);
const result = await r.json();
if (action === "start") {
  if (!/^join-[A-Za-z0-9_-]{24}$/.test(result.token))
    throw Error("Invalid pairing response");
  console.log(
    "Mention the bot once in your target group within 15 minutes, with only this code:",
    result.token,
  );
} else {
  const candidate = result.candidate;
  const valid = (v) =>
    typeof v === "string" && /^[A-Za-z0-9_-]{4,128}$/.test(v);
  if (
    !valid(candidate?.QQ_GROUP_OPENID) ||
    !valid(candidate?.QQ_GROUP_MEMBER_OPENID)
  )
    throw Error(
      "No verified group event. Check that the bot received the pairing code.",
    );
  const { status } = spawnSync(
    "node_modules/.bin/wrangler",
    ["secret", "bulk"],
    {
      input: JSON.stringify({
        QQ_GROUP_OPENID: candidate.QQ_GROUP_OPENID,
        QQ_GROUP_MEMBER_OPENID: candidate.QQ_GROUP_MEMBER_OPENID,
        QQ_GROUP_MODE: mode,
        QQ_GROUP_REPLIES: String(flag === "--allow-replies"),
      }),
      stdio: ["pipe", "inherit", "inherit"],
    },
  );
  if (status !== 0) throw Error("Unable to set group secrets");
  console.log(
    "Paired. Delete SETUP_KEY and refresh your MCP tools and events.",
  );
}
