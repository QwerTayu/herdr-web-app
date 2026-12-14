// Agents の一覧の行に出す、状態が変わってからの時間。Herdr アプリの Agents と同じ書き方にする。

/** `ms` ミリ秒を「<1m」「12m」「3h」「2d」にする。分・時・日は切り捨て。 */
export function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}
