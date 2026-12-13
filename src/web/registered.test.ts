import { describe, expect, test } from "vitest";
import type { RegisteredBrowser } from "./hub.ts";
import { browserDates, browserName, sortBrowsers } from "./registered.ts";

const NOW = new Date(2026, 11, 14, 9, 0).getTime();
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const row = (patch: Partial<RegisteredBrowser>): RegisteredBrowser => ({
  id: "x",
  browser: "Chrome · macOS",
  registeredAt: NOW - DAY,
  usedAt: NOW,
  expiresAt: NOW + 29 * DAY,
  current: false,
  ...patch,
});

describe("sortBrowsers", () => {
  test("このブラウザを先に、ほかは使った時刻の新しい順。使った時刻のないものは最後に、登録の新しい順", () => {
    const rows = [
      row({ id: "old-unknown", usedAt: null, registeredAt: NOW - 20 * DAY }),
      row({ id: "used-long-ago", usedAt: NOW - 5 * DAY }),
      row({ id: "here", current: true, usedAt: NOW - 10 * DAY }),
      row({ id: "newer-unknown", usedAt: null, registeredAt: NOW - 2 * DAY }),
      row({ id: "used-now", usedAt: NOW }),
    ];
    expect(sortBrowsers(rows).map(({ id }) => id)).toEqual(["here", "used-now", "used-long-ago", "newer-unknown", "old-unknown"]);
  });
});

describe("browserName", () => {
  test("種類がわからない登録は Unknown browser", () => {
    expect(browserName(row({}))).toBe("Chrome · macOS");
    expect(browserName(row({ browser: null }))).toBe("Unknown browser");
  });
});

describe("browserDates", () => {
  test.each<[string, number | null, string]>([
    ["今", NOW - 30_000, "used now"],
    ["分", NOW - 5 * MINUTE, "used 5 min ago"],
    ["時間", NOW - 3 * 60 * MINUTE, "used 3 h ago"],
    ["日", NOW - 3 * DAY, "used Dec 11"],
    ["使った時刻がない", null, "not used since v1.2.0"],
  ])("使った時刻: %s", (_, usedAt, text) => {
    expect(browserDates(row({ usedAt }), NOW)).toBe(`Registered Dec 13 · ${text} · expires Jan 12, 2027`);
  });
});
