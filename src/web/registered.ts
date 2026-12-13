import type { RegisteredBrowser } from "./hub.ts";

/** 一覧に出す順。このブラウザを先に、ほかは使った時刻の新しい順。使った時刻のないものは、最後に登録した日の順。 */
export function sortBrowsers(browsers: readonly RegisteredBrowser[]): RegisteredBrowser[] {
  return browsers.toSorted(
    (a, b) =>
      Number(b.current) - Number(a.current) ||
      (b.usedAt ?? Number.NEGATIVE_INFINITY) - (a.usedAt ?? Number.NEGATIVE_INFINITY) ||
      b.registeredAt - a.registeredAt,
  );
}

/** 一覧の 1 行の名前。v1.2.0 より前に登録したものは、種類がわからない。 */
export const browserName = ({ browser }: RegisteredBrowser): string => browser ?? "Unknown browser";

/** 一覧の 1 行の、日付の行。「Registered Dec 13 · used 2 h ago · expires Jan 12」。 */
export function browserDates({ registeredAt, usedAt, expiresAt }: RegisteredBrowser, now = Date.now()): string {
  return [`Registered ${day(registeredAt, now)}`, used(usedAt, now), `expires ${day(expiresAt, now)}`].join(" · ");
}

function used(at: number | null, now: number): string {
  if (at === null) return "not used since v1.2.0";
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "used now";
  if (minutes < 60) return `used ${minutes} min ago`;
  if (minutes < 24 * 60) return `used ${Math.floor(minutes / 60)} h ago`;
  return `used ${day(at, now)}`;
}

/** 「Dec 13」。年が違えば「Dec 13, 2025」。 */
function day(time: number, now: number): string {
  const date = new Date(time);
  const year = date.getFullYear() === new Date(now).getFullYear() ? {} : ({ year: "numeric" } as const);
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", ...year });
}
