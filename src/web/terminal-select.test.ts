import { describe, expect, test } from "vitest";
import { makeBuffer } from "./test/fake-buffer.ts";
import { cellOfOffset, extendSpan, moveEdge, offsetOfCell, selectArgs, snapToLeadingCell, wordSpanAt } from "./terminal-select.ts";

const COLS = 20;

/** 単語として選ばれる文字を、読みやすく確かめるための写し。 */
function selected(buffer: ReturnType<typeof makeBuffer>, cols: number, x: number, y: number): string | null {
  const span = wordSpanAt(buffer, cols, { x, y });
  if (!span) return null;
  const line = buffer.getLine(y - 1);
  if (!line) return null;
  let text = "";
  for (let offset = span.from; offset < span.to; offset++) {
    const cell = cellOfOffset(offset, cols);
    text += line.getCell(cell.x - 1)?.getChars() ?? "";
  }
  return text;
}

describe("セルの番号", () => {
  test("1-based のセル位置と、読む順の番号を行き来できる", () => {
    expect(offsetOfCell({ x: 1, y: 1 }, COLS)).toBe(0);
    expect(offsetOfCell({ x: 5, y: 3 }, COLS)).toBe(44);
    expect(cellOfOffset(44, COLS)).toEqual({ x: 5, y: 3 });
    expect(cellOfOffset(0, COLS)).toEqual({ x: 1, y: 1 });
  });

  test("選んだ範囲を xterm の select の形にする。長さは 1 セル以上", () => {
    expect(selectArgs({ from: 44, to: 48 }, COLS)).toEqual({ col: 4, row: 2, cells: 4 });
    expect(selectArgs({ from: 5, to: 5 }, COLS)).toEqual({ col: 5, row: 0, cells: 1 });
  });
});

describe("全角文字の頭に寄せる", () => {
  test("2 セルめに触れたら頭のセルにし、ほかはそのまま", () => {
    const buffer = makeBuffer([{ text: "図: 資料.md" }], COLS);
    // "図"(1-2) ":"(3) " "(4) "資"(5-6) "料"(7-8)
    expect(snapToLeadingCell(buffer, { x: 6, y: 1 })).toEqual({ x: 5, y: 1 });
    expect(snapToLeadingCell(buffer, { x: 5, y: 1 })).toEqual({ x: 5, y: 1 });
    expect(snapToLeadingCell(buffer, { x: 3, y: 1 })).toEqual({ x: 3, y: 1 });
    expect(snapToLeadingCell(buffer, { x: 2, y: 1 })).toEqual({ x: 1, y: 1 });
  });

  test("行がなければ、そのまま返す", () => {
    const buffer = makeBuffer([{ text: "ab" }], COLS);
    expect(snapToLeadingCell(buffer, { x: 1, y: 9 })).toEqual({ x: 1, y: 9 });
  });
});

describe("長押しで選ぶ単語", () => {
  test("触れた文字の単語だけを選ぶ", () => {
    const buffer = makeBuffer([{ text: "git status --short" }], COLS);
    expect(selected(buffer, COLS, 2, 1)).toBe("git");
    expect(selected(buffer, COLS, 6, 1)).toBe("status");
    expect(selected(buffer, COLS, 13, 1)).toBe("--short");
  });

  test("空白の上では、続く空白のひとかたまりを選ぶ", () => {
    const buffer = makeBuffer([{ text: "a   b" }], COLS);
    expect(selected(buffer, COLS, 3, 1)).toBe("   ");
  });

  test("全角文字の 2 セル目に触れても、その文字の単語を選ぶ", () => {
    const buffer = makeBuffer([{ text: "図: 資料.md" }], COLS);
    // "図"(1-2) ":"(3) " "(4) "資"(5-6) "料"(7-8) "."(9) "m"(10) "d"(11)
    expect(selected(buffer, COLS, 6, 1)).toBe("資料.md");
    expect(selected(buffer, COLS, 2, 1)).toBe("図:");
  });

  test("行末の空きに触れたら、その行のいちばん近い文字に寄せる", () => {
    const buffer = makeBuffer([{ text: "echo hi" }], COLS);
    expect(selected(buffer, COLS, 18, 1)).toBe("hi");
  });

  test("折り返した行は 1 本につなぎ、またぐ単語をまとめて選ぶ", () => {
    // 1 行めはちょうど 20 セルで埋まり、単語が 2 行めの "cc" まで続く。
    const buffer = makeBuffer([{ text: "aaaaaaaaaa/bbbbbbbbb" }, { text: "cc ok", wrapped: true }], COLS);
    expect(wordSpanAt(buffer, COLS, { x: 3, y: 1 })).toEqual({ from: 0, to: 22 });
    // 2 行めの続きに触れても、同じ 1 つの単語を選ぶ。
    expect(wordSpanAt(buffer, COLS, { x: 2, y: 2 })).toEqual({ from: 0, to: 22 });
    // 2 行めの "ok" は別の単語。
    expect(wordSpanAt(buffer, COLS, { x: 5, y: 2 })).toEqual({ from: 23, to: 25 });
  });

  test("文字のない行では選ばない", () => {
    const buffer = makeBuffer([{ text: "" }], COLS);
    expect(wordSpanAt(buffer, COLS, { x: 3, y: 1 })).toBeNull();
  });
});

describe("選んだあとに広げる", () => {
  const word = { from: 10, to: 14 };

  test("単語の先へ動かすと後ろへ、手前へ動かすと前へ広がる", () => {
    expect(extendSpan(word, 20)).toEqual({ from: 10, to: 21 });
    expect(extendSpan(word, 4)).toEqual({ from: 4, to: 14 });
    expect(extendSpan(word, 12)).toEqual(word);
  });

  test("つまみは、もう片方を動かさず、1 セルより短くならない", () => {
    expect(moveEdge(word, "from", 6)).toEqual({ from: 6, to: 14 });
    expect(moveEdge(word, "to", 30)).toEqual({ from: 10, to: 31 });
    // 行き過ぎても、反対側を追い越さない。
    expect(moveEdge(word, "from", 99)).toEqual({ from: 13, to: 14 });
    expect(moveEdge(word, "to", 2)).toEqual({ from: 10, to: 11 });
  });
});
