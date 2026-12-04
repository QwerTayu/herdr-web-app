import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Ending } from "./pipe.ts";
import { ANSWER_LIMIT_MS, RECHECK_MS, whileAdmitted } from "./recheck.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const yes = async () => true;
const gone = async () => false;
const broken = async () => Promise.reject(new Error("Gate に届かない"));
const silent = () => new Promise<boolean>(() => {});

/** 順に違う答えを返し、なくなったら、登録があると答え続ける。 */
function start(...answers: (() => Promise<boolean>)[]) {
  const endings: Ending[] = [];
  let hungUp = 0;
  const check = vi.fn(() => (answers.shift() ?? yes)());
  const hangUp = whileAdmitted(check, () => () => void hungUp++)({
    opened() {},
    data() {},
    ended: (ending) => endings.push(ending),
  });
  return { endings, check, hangUp, hungUp: () => hungUp };
}

test("登録がある間は、何度確かめても続く", async () => {
  const { endings, check } = start();
  await vi.advanceTimersByTimeAsync(10 * RECHECK_MS);
  expect(check).toHaveBeenCalledTimes(10);
  expect(endings).toEqual([]);
});

test("確かめられないことがあっても、続かなければ終わらせない", async () => {
  const { endings, check } = start(broken, yes, silent, yes, broken, yes, silent);
  await vi.advanceTimersByTimeAsync(10 * RECHECK_MS);
  expect(check).toHaveBeenCalledTimes(10);
  expect(endings).toEqual([]);
});

test.each([
  ["登録がなくなった", [gone], RECHECK_MS],
  ["確かめられなかった次に、登録がなくなっていた", [broken, gone], 2 * RECHECK_MS],
  ["続けて 2 度、確かめに失敗した", [broken, broken], 2 * RECHECK_MS],
  ["続けて 2 度、答えがなかった", [silent, silent], 2 * RECHECK_MS + ANSWER_LIMIT_MS],
])("%sら終わらせる", async (_, answers, after) => {
  const { endings } = start(...answers);
  await vi.advanceTimersByTimeAsync(after - 1);
  expect(endings).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(endings).toEqual(["failed"]);
});

test("答えを待つのをやめたあとでも、登録がないとわかったら終わらせる", async () => {
  const { endings } = start(() => new Promise((resolve) => setTimeout(resolve, ANSWER_LIMIT_MS + 1, false)));
  await vi.advanceTimersByTimeAsync(RECHECK_MS + ANSWER_LIMIT_MS);
  expect(endings).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(endings).toEqual(["failed"]);
});

test("答えを待つのをやめたあとの失敗は、もう 1 度とは数えない", async () => {
  const { endings } = start(() => new Promise((_, reject) => setTimeout(reject, ANSWER_LIMIT_MS + 1, "遅れた")));
  await vi.advanceTimersByTimeAsync(10 * RECHECK_MS);
  expect(endings).toEqual([]);
});

test("切ったら、もう確かめない", async () => {
  const { check, hangUp, hungUp } = start();
  hangUp();
  await vi.advanceTimersByTimeAsync(10 * RECHECK_MS);
  expect(check).not.toHaveBeenCalled();
  expect(hungUp()).toBe(1);
});
