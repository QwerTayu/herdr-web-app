import { describe, expect, test } from "vitest";
import { type CodeResult, type CodeState, tryCode } from "./totp.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
/** RFC 6238 の例の種。 */
const SEED = new TextEncoder().encode("12345678901234567890");
const START: CodeState = { lastStep: 0, failures: 0, lockedUntil: 0 };
/** どの時刻の番号とも違う（この種では、下のテストの時刻に現れない）。 */
const WRONG = "000000";

/** 起きた順に試す。 */
function tryAll(attempts: readonly (readonly [code: string, now: number])[], state = START) {
  const results: CodeResult[] = [];
  for (const [code, now] of attempts) {
    const { result, next } = tryCode(state, { code, seed: SEED, now });
    results.push(result);
    state = next;
  }
  return { results: results.map(({ kind }) => kind), last: results.at(-1), state };
}

describe("番号", () => {
  // RFC 6238 の付録 B の、SHA-1 の 8 桁の例。6 桁の番号は、その下 6 桁になる。
  test.each([
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ])("1970 年から %i 秒の番号は %s の下 6 桁", (seconds, eight) => {
    expect(tryAll([[eight.slice(2), seconds * SECOND]]).results).toEqual(["accepted"]);
  });

  test("その番号が出ている 30 秒と、前後の 30 秒だけ通す", () => {
    // 005924 が出るのは、ここから 30 秒間。
    const from = 1234567890 * SECOND;
    const at = (seconds: number) => tryAll([["005924", from + seconds * SECOND]]).results[0];
    expect([-30.001, -30, 0, 30, 59.999, 60].map(at)).toEqual([
      "wrongCode",
      "accepted",
      "accepted",
      "accepted",
      "accepted",
      "wrongCode",
    ]);
  });

  test.each(["", "28708", "2870820"])("長さの違う番号（%j）は、確かめずに失敗する", (code) => {
    expect(() => tryAll([[code, 59 * SECOND]])).toThrow();
  });
});

describe("使い回し", () => {
  // 1111111109 秒と 1111111111 秒は、隣り合う 30 秒にある。
  const earlier: [string, number] = ["081804", 1111111111 * SECOND];
  const later: [string, number] = ["050471", 1111111111 * SECOND];

  test("前の番号を使ったあとに、次の番号は使える", () => {
    expect(tryAll([earlier, later]).results).toEqual(["accepted", "accepted"]);
  });

  test("使った番号と、それより前の番号は使えない", () => {
    expect(tryAll([later, later, earlier]).results).toEqual(["accepted", "wrongCode", "wrongCode"]);
  });
});

describe("間違いが続いたとき", () => {
  const now = 1234567890 * SECOND;
  const RIGHT = "005924";
  const wrong = (count: number, at = now) => Array.from({ length: count }, () => [WRONG, at] as const);

  test("4 回までは、次に正しければ通し、数え直す", () => {
    const { results, state } = tryAll([...wrong(4), [RIGHT, now]]);
    expect(results).toEqual([...Array(4).fill("wrongCode"), "accepted"]);
    expect(state.failures).toBe(0);
  });

  test("5 回目から 15 分は、正しい番号も断る。断っている間に試しても延びない", () => {
    const { last, state } = tryAll(wrong(5));
    const until = now + 15 * MINUTE;
    expect(last).toEqual({ kind: "locked", until });
    expect(tryAll([[RIGHT, now], [RIGHT, now + 1], [WRONG, until - 1]], state)).toMatchObject({
      results: ["locked", "locked", "locked"],
      last: { until },
      state,
    });
  });

  test("15 分たてば正しい番号で通るが、間違えると 1 回でまた 15 分断る", () => {
    const until = 1234567890 * SECOND;
    const { state } = tryAll(wrong(5, until - 15 * MINUTE));
    expect(tryAll([[RIGHT, until]], state).results).toEqual(["accepted"]);
    expect(tryAll([[WRONG, until]], state).last).toEqual({ kind: "locked", until: until + 15 * MINUTE });
  });

  test("1 日じゅう試し続けても、調べるのは 100 回まで", () => {
    let state = START;
    let checked = 0;
    for (let at = now; at < now + DAY; at += SECOND) {
      const { next } = tryCode(state, { code: WRONG, seed: SEED, now: at });
      if (next.failures > state.failures) checked++;
      state = next;
    }
    expect(checked).toBe(100);
  });
});
