import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Ending } from "./pipe.ts";
import { RECHECK_MS, whileRegistered } from "./recheck.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function start(isRegistered: () => Promise<boolean>) {
  const endings: Ending[] = [];
  let hungUp = 0;
  const check = vi.fn(isRegistered);
  const hangUp = whileRegistered(check, () => () => void hungUp++)({
    opened() {},
    data() {},
    ended: (ending) => endings.push(ending),
  });
  return { endings, check, hangUp, hungUp: () => hungUp };
}

test("登録がある間は、何度確かめても続く", async () => {
  const { endings, check } = start(async () => true);
  await vi.advanceTimersByTimeAsync(10 * RECHECK_MS);
  expect(check).toHaveBeenCalledTimes(10);
  expect(endings).toEqual([]);
});

test.each([
  ["登録がなくなった", async () => false, 1],
  ["確かめに失敗した", async () => Promise.reject(new Error("Gate に届かない")), 1],
  ["確かめの答えが来ない", () => new Promise<boolean>(() => {}), 2],
])("%sら終わらせる", async (_, isRegistered, rounds) => {
  const { endings } = start(isRegistered);
  await vi.advanceTimersByTimeAsync(rounds * RECHECK_MS - 1);
  expect(endings).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(endings).toEqual(["failed"]);
});

test("切ったら、もう確かめない", async () => {
  const { check, hangUp, hungUp } = start(async () => true);
  hangUp();
  await vi.advanceTimersByTimeAsync(10 * RECHECK_MS);
  expect(check).not.toHaveBeenCalled();
  expect(hungUp()).toBe(1);
});
