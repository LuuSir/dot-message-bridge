import { spawnSync } from "node:child_process";
const {
  PUBLIC_ORIGIN: origin,
  SETUP_KEY: key,
  CLOUDFLARE_ACCOUNT_ID: account,
} = process.env;
const mode = process.argv[2];
if (
  !origin ||
  !origin.startsWith("https://") ||
  new URL(origin).origin !== origin ||
  !key ||
  key.length < 32 ||
  !["start", "finish"].includes(mode)
)
  throw Error("Set PUBLIC_ORIGIN and SETUP_KEY. Run pair.mjs start or finish.");
if (mode === "finish" && !account)
  throw Error("Set CLOUDFLARE_ACCOUNT_ID for the target Worker.");
const r = await fetch(origin + "/_status", {
  method: mode === "start" ? "POST" : "GET",
  headers: { Authorization: "Bearer " + key },
  redirect: "error",
  signal: AbortSignal.timeout(15000),
});
if (!r.ok) throw Error("Setup failed with HTTP " + r.status);
const result = await r.json();
if (mode === "start") {
  if (!/^bind-[A-Za-z0-9_-]{24}$/.test(result.token))
    throw Error("Invalid response");
  console.log(
    "Send this once in a private QQ chat with your bot within 15 minutes:",
    result.token,
  );
} else {
  if (
    result.paired ||
    typeof result.openid !== "string" ||
    !/^[a-zA-Z0-9_-]{4,128}$/.test(result.openid)
  )
    throw Error("Already paired or no verified QQ message yet");
  const { status } = spawnSync(
    "node_modules/.bin/wrangler",
    ["secret", "put", "QQ_OPENID"],
    { input: result.openid, stdio: ["pipe", "inherit", "inherit"] },
  );
  if (status !== 0) throw Error("Unable to store QQ_OPENID");
  console.log("Paired. Remove SETUP_KEY with Wrangler.");
}
