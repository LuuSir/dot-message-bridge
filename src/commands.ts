// Also match the array-format OneBot relay's textual mentions and quotes.
export function statusRequest(raw: string) {
  const line = raw
    .trim()
    .replace(
      /^(?:\[reply\]\s*)?(?:(?:\[at\]|<@!?[\w-]+>|@龙龙|@[\d]{4,16})\s*)?/iu,
      "",
    );
  return /^\/status$/i.test(line);
}
// The official response can itself show up in the other bot's group stream.
export function statusEcho(raw: string) {
  const text = raw
    .trim()
    .replace(/^(?:\[reply\]\s*)?(?:\[at\]\s*)?/i, "")
    .replace(/\r\n/g, "\n");
  return (
    text === "龙龙尚未上报状态。" ||
    /^龙龙 · (空闲|忙碌|等待|休息|离线)\n(?:[^\n]{1,80}\n)?状态变更 [0-9 :-]+\n最后更新 [0-9 :-]+（北京时间）$/.test(
      text,
    )
  );
}
