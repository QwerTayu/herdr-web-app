import { describe, expect, test } from "vitest";
import { readLayout, type Tab } from "../protocol/index.ts";
import { placeDividers, placePanes } from "./layout.ts";
import { SplitSizes } from "./split-sizes.ts";

const shell = (address: string, rest: object = {}) => ({ id: address, type: "block", content: { terminal: address }, ...rest });

function tabOf(root: object): Tab {
  const tab = readLayout({ spaces: [{ id: "sp", tabs: [{ id: "tab", root }] }] })[0]?.tabs[0];
  if (!tab) throw new Error("タブが読めていない");
  return tab;
}

/** 左に a、右に上下の b と c。 */
const TAB = tabOf({
  id: "row",
  type: "row",
  children: [shell("a", { size: { weight: 1 } }), { id: "col", type: "column", size: { weight: 1 }, children: [shell("b"), shell("c")] }],
});

const widths = (tab: Tab) => placePanes(tab).map(({ pane, rect }) => [pane.id, rect.width.share, rect.height.share]);

describe("境界線", () => {
  test("比で分けた分割の、隣り合う 2 つの間ごとに出る。線の位置と、動かせる範囲がわかる", () => {
    const dividers = placeDividers(TAB);
    expect(dividers.map(({ split, kind, index, children, weights }) => [split, kind, index, children, weights])).toEqual([
      ["col", "column", 0, ["b", "c"], [1, 1]],
      ["row", "row", 0, ["a", "col"], [1, 1]],
    ]);
    const [inner, outer] = dividers;
    expect([outer?.at.share, outer?.from.share, outer?.to.share]).toEqual([0.5, 0, 1]);
    expect([inner?.at.share, inner?.from.share, inner?.to.share, inner?.rect.left.share]).toEqual([0.5, 0, 1, 0.5]);
  });

  test("px で決まった子がある分割には出さない。隠した子は数えない", () => {
    const tab = tabOf({ id: "row", type: "row", children: [shell("a", { size: { px: 300 } }), shell("b"), shell("c", { hidden: true })] });
    expect(placeDividers(tab)).toEqual([]);
    const hidden = tabOf({ id: "row", type: "row", children: [shell("a"), shell("b", { hidden: true }), shell("c")] });
    expect(placeDividers(hidden).map(({ children }) => children)).toEqual([["a", "c"]]);
  });
});

describe("このブラウザで決めた比", () => {
  test("覚えた比を、その分割にだけ当てる。ほかの分割はアプリの比のまま", () => {
    const sizes = new SplitSizes([]);
    sizes.set("box", "row", ["a", "col"], [3, 1]);
    expect(widths(sizes.apply("box", TAB))).toEqual([
      ["a", 0.75, 1],
      ["b", 0.25, 0.5],
      ["c", 0.25, 0.5],
    ]);
    // ほかのマシンの同じ id には当てない。
    expect(sizes.apply("other", TAB)).toBe(TAB);
  });

  test("子の顔ぶれが変わったら（分割した、閉じた）、当てずにアプリの比に戻す", () => {
    const sizes = new SplitSizes([]);
    sizes.set("box", "row", ["a", "col"], [3, 1]);
    const split = tabOf({ id: "row", type: "row", children: [shell("a"), shell("d"), { id: "col", type: "column", children: [shell("b"), shell("c")] }] });
    expect(sizes.apply("box", split)).toBe(split);
  });

  test("忘れると、アプリの比に戻る。変わるたびに知らせる", () => {
    const sizes = new SplitSizes([]);
    const seen: number[] = [];
    sizes.changes.subscribe(() => seen.push(sizes.changes.get()));
    sizes.set("box", "col", ["b", "c"], [1, 2]);
    expect(widths(sizes.apply("box", TAB))[1]).toEqual(["b", 0.5, 1 / 3]);
    sizes.forget("box", "col");
    sizes.forget("box", "col");
    expect(sizes.apply("box", TAB)).toBe(TAB);
    expect(seen.at(-1)).toBe(2);
  });

  test("前に覚えた比から始められる", () => {
    const sizes = new SplitSizes([["box\0row", { children: ["a", "col"], weights: [3, 1] }]]);
    expect(widths(sizes.apply("box", TAB))[0]).toEqual(["a", 0.75, 1]);
  });
});
