import { describe, expect, test } from "vitest";
import { lanesOf } from "./git-lanes.ts";

const commit = (hash: string, ...parents: string[]) => ({ hash, parents });
const line = (from: number, to: number, color: number) => ({ from, to, color });

describe("枝の線", () => {
  test("1 本の履歴は、全部 0 列目にまっすぐ並ぶ。いちばん上は上半分の線がなく、根は下半分の線がない", () => {
    const { rows, width } = lanesOf([commit("c", "b"), commit("b", "a"), commit("a")]);
    expect(width).toBe(1);
    expect(rows).toEqual([
      { lane: 0, color: 0, top: [], bottom: [line(0, 0, 0)] },
      { lane: 0, color: 0, top: [line(0, 0, 0)], bottom: [line(0, 0, 0)] },
      { lane: 0, color: 0, top: [line(0, 0, 0)], bottom: [] },
    ]);
  });

  test("枝分かれ: 同じ親を持つ 2 つの先は 2 列に分かれ、親の行で 1 列目が 0 列目へ曲がって合流する", () => {
    // main（m）と feature（f）が、どちらも b から分かれた。
    const { rows, width } = lanesOf([commit("m", "b"), commit("f", "b"), commit("b", "a"), commit("a")]);
    expect(width).toBe(2);
    expect(rows[0]).toEqual({ lane: 0, color: 0, top: [], bottom: [line(0, 0, 0)] });
    expect(rows[1]).toEqual({ lane: 1, color: 1, top: [line(0, 0, 0)], bottom: [line(0, 0, 0), line(1, 1, 1)] });
    expect(rows[2]).toEqual({ lane: 0, color: 0, top: [line(0, 0, 0), line(1, 0, 1)], bottom: [line(0, 0, 0)] });
    // 合流したあとは、1 列目を使わない。
    expect(rows[3]).toEqual({ lane: 0, color: 0, top: [line(0, 0, 0)], bottom: [] });
  });

  test("マージ: 2 つ目の親は、新しい列へ曲がって出る。新しい列には、上から来るまっすぐな線を描かない", () => {
    const { rows, width } = lanesOf([commit("m", "a", "f"), commit("f", "a"), commit("a")]);
    expect(width).toBe(2);
    expect(rows[0]).toEqual({ lane: 0, color: 0, top: [], bottom: [line(0, 0, 0), line(0, 1, 1)] });
    expect(rows[1]).toEqual({ lane: 1, color: 1, top: [line(0, 0, 0), line(1, 1, 1)], bottom: [line(0, 0, 0), line(1, 1, 1)] });
    expect(rows[2]).toEqual({ lane: 0, color: 0, top: [line(0, 0, 0), line(1, 0, 1)], bottom: [] });
  });

  test("マージの 2 つ目の親を、もう別の列が待っていれば、その列へ曲がる。その列のまっすぐな線は残す", () => {
    // t の親 f を 0 列目が待っているところへ、f をマージした m が来る。
    const { rows } = lanesOf([commit("t", "f"), commit("m", "a", "f"), commit("f", "a"), commit("a")]);
    expect(rows[1]).toEqual({
      lane: 1,
      color: 1,
      top: [line(0, 0, 0)],
      bottom: [line(0, 0, 0), line(1, 1, 1), line(1, 0, 0)],
    });
    expect(rows[2]).toEqual({ lane: 0, color: 0, top: [line(0, 0, 0), line(1, 1, 1)], bottom: [line(0, 0, 0), line(1, 1, 1)] });
  });

  test("まだコミットしていない変更の行は、0 列目から HEAD の行まで線を引く。HEAD より新しいほかの枝は、隣の列に出る", () => {
    // HEAD は h。n は別の枝の、h より新しいコミット。
    const { rows, width } = lanesOf([commit("*", "h"), commit("n", "x"), commit("h", "x"), commit("x")]);
    expect(width).toBe(2);
    expect(rows[0]).toEqual({ lane: 0, color: 0, top: [], bottom: [line(0, 0, 0)] });
    expect(rows[1]).toEqual({ lane: 1, color: 1, top: [line(0, 0, 0)], bottom: [line(0, 0, 0), line(1, 1, 1)] });
    expect(rows[2]).toEqual({ lane: 0, color: 0, top: [line(0, 0, 0), line(1, 1, 1)], bottom: [line(0, 0, 0), line(1, 1, 1)] });
    expect(rows[3]).toEqual({ lane: 0, color: 0, top: [line(0, 0, 0), line(1, 0, 1)], bottom: [] });
  });

  test("親が読んだ範囲の外にある列は、いちばん下まで続く。合流して空いた列は、次の枝が使う", () => {
    // a の親 z は、読んだ 400 件の外。
    const { rows } = lanesOf([commit("p", "a"), commit("q", "a"), commit("a", "z"), commit("r", "s"), commit("s")]);
    expect(rows[3]).toEqual({ lane: 1, color: 2, top: [line(0, 0, 0)], bottom: [line(0, 0, 0), line(1, 1, 2)] });
    expect(rows[4]?.top).toEqual([line(0, 0, 0), line(1, 1, 2)]);
    expect(rows[4]?.bottom).toEqual([line(0, 0, 0)]);
  });
});
