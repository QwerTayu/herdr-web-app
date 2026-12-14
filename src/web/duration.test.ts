import { describe, expect, test } from "vitest";
import { duration } from "./duration.ts";

const MINUTE = 60_000;

describe("duration", () => {
  test.each([
    [0, "<1m"],
    [MINUTE - 1, "<1m"],
    [MINUTE, "1m"],
    [59 * MINUTE + 59_999, "59m"],
    [60 * MINUTE, "1h"],
    [23 * 60 * MINUTE + 59 * MINUTE, "23h"],
    [24 * 60 * MINUTE, "1d"],
    [50 * 60 * MINUTE, "2d"],
  ])("%i ms は %s", (ms, label) => {
    expect(duration(ms)).toBe(label);
  });

  test("時計がずれて先の時刻なら <1m", () => {
    expect(duration(-5 * MINUTE)).toBe("<1m");
  });
});
