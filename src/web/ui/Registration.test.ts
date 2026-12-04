import { afterEach, expect, test, vi } from "vitest";
import { clockAfter } from "./Registration.tsx";

afterEach(() => void vi.useRealTimers());

test("いつまで待つかを、今日なら時刻だけ、次の日なら日付も付けて伝える", () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 31, 20, 5, 1) });
  const after = (minutes: number) => clockAfter(Date.now() + minutes * 60_000);
  expect([15, 120, 240, 24 * 60].map(after)).toEqual(["20:21", "22:06", "1月1日 0:06", "1月1日 20:06"]);
});
