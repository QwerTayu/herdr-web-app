import { type BufferLike, type CellPos, collectLogicalLine } from "./terminal-links.ts";

// 指で文字を選ぶときの、範囲の数え方。
// xterm の `select(col, row, cells)` は「始まりのセルと、読む順のセル数」で選ぶので、選択も同じ形で持つ。
// 行をまたぐ範囲も 1 本の数直線になり、広げる・つまみを動かすが、どちらも足し引きだけで書ける。

/** 読む順に数えたセルの番号。`row * cols + col`（どちらも 0 始まり。row は遡った分を含むバッファの行）。 */
export type CellOffset = number;

/** 選んだセルの並び。`from` のセルを含み、`to` のセルは含まない。 */
export type CellSpan = { readonly from: CellOffset; readonly to: CellOffset };

/** xterm の `select` に渡す形。 */
export type SelectArgs = { readonly col: number; readonly row: number; readonly cells: number };

/** 単語の区切り。xterm の `wordSeparator` と同じ並びに、タブと全角空白を足す。 */
const SEPARATORS = new Set([...` ()[]{}'"\``, "\t", "　"]);

const isSeparator = (ch: string): boolean => SEPARATORS.has(ch);

/**
 * 全角文字の 2 セルめに触れていたら、その文字の頭のセルに寄せる。
 * 2 セルめから選び始めると、xterm はそこを空白として読み、写した文字の頭が空白になる。
 */
export function snapToLeadingCell(buffer: BufferLike, pos: CellPos): CellPos {
  const cell = buffer.getLine(pos.y - 1)?.getCell(pos.x - 1);
  return cell && cell.getWidth() === 0 && pos.x > 1 ? { x: pos.x - 1, y: pos.y } : pos;
}

/** 1-based のセル位置を、読む順の番号に直す。 */
export function offsetOfCell({ x, y }: CellPos, cols: number): CellOffset {
  return (y - 1) * cols + (x - 1);
}

/** 読む順の番号を、1-based のセル位置に戻す。 */
export function cellOfOffset(offset: CellOffset, cols: number): CellPos {
  return { x: (offset % cols) + 1, y: Math.floor(offset / cols) + 1 };
}

/** 選んだ範囲を、xterm の `select` に渡す形にする。 */
export function selectArgs({ from, to }: CellSpan, cols: number): SelectArgs {
  return { col: from % cols, row: Math.floor(from / cols), cells: Math.max(1, to - from) };
}

/**
 * `pos`（1-based セル）の下にある単語。空白の上なら、続く空白のひとかたまり。
 * 行末の空きに触れたときは、その論理行のいちばん近い文字に寄せる。文字のない行なら null。
 */
export function wordSpanAt(buffer: BufferLike, cols: number, pos: CellPos): CellSpan | null {
  const logical = collectLogicalLine(buffer, pos.y - 1);
  if (!logical || logical.text === "") return null;
  const starts = logical.starts.map((cell) => offsetOfCell(cell, cols));
  const ends = logical.ends.map((cell) => offsetOfCell(cell, cols));
  const target = offsetOfCell(pos, cols);

  let at = starts.findIndex((start, index) => target >= start && target <= (ends[index] ?? start));
  if (at < 0) {
    const first = starts[0] ?? 0;
    const last = ends.at(-1) ?? first;
    if (target < first) at = 0;
    else if (target > last) at = ends.length - 1;
    else return null;
  }

  const text = logical.text;
  const separator = isSeparator(text[at] ?? "");
  let begin = at;
  let end = at;
  while (begin > 0 && isSeparator(text[begin - 1] ?? "") === separator) begin--;
  while (end + 1 < text.length && isSeparator(text[end + 1] ?? "") === separator) end++;

  const from = starts[begin];
  const to = ends[end];
  return from === undefined || to === undefined ? null : { from, to: to + 1 };
}

/** 長押しで選んだ単語を残したまま、指のいるセルまで広げる。単語の中に指があれば、単語のまま。 */
export function extendSpan(word: CellSpan, target: CellOffset): CellSpan {
  if (target >= word.to) return { from: word.from, to: target + 1 };
  if (target < word.from) return { from: target, to: word.to };
  return word;
}

/** 片方のつまみを、指のいるセルへ動かす。もう片方は動かさず、1 セルより短くはならない。 */
export function moveEdge(span: CellSpan, edge: "from" | "to", target: CellOffset): CellSpan {
  if (edge === "from") return { from: Math.max(0, Math.min(target, span.to - 1)), to: span.to };
  return { from: span.from, to: Math.max(target + 1, span.from + 1) };
}
