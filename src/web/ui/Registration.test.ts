import { afterEach, expect, test, vi } from "vitest";
import { clockAfter } from "./Registration.tsx";

afterEach(() => void vi.useRealTimers());

test("いつまで待つかを、今日なら時刻だけ、次の日なら日付も付けて伝える", () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 31, 20, 5, 1) });
  const after = (minutes: number) => clockAfter(Date.now() + minutes * 60_000);
  expect([15, 120, 240, 24 * 60].map(after)).toEqual(["8:21 PM", "10:06 PM", "January 1 at 12:06 AM", "January 1 at 8:06 PM"]);
});
