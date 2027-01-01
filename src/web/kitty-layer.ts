import type { IBufferCell, IBufferLine, Terminal as Xterm } from "@xterm/xterm";
import type { KittyImages } from "./kitty-images.ts";

const PLACEHOLDER = "\u{10eeee}";
/**
 * 印と空白だけの span。同じ色の文字が混ざった span は、その文字まで隠さないように除く。
 * 印のない空白だけの span も除く。カーソルや、背景色の付いた空白のことがある。
 */
const ONLY_PLACEHOLDERS = /^\s*(?:\u{10eeee}\p{M}*\s*)+$/u;

// kitty の rowcolumn-diacritics.txt の順。符号位置は連続していない。
// https://sw.kovidgoyal.net/kitty/graphics-protocol/#unicode-placeholders
const DIACRITICS = new Map([
  0x305, 0x30d, 0x30e, 0x310, 0x312, 0x33d, 0x33e, 0x33f, 0x346, 0x34a, 0x34b, 0x34c,
  0x350, 0x351, 0x352, 0x357, 0x35b, 0x363, 0x364, 0x365, 0x366, 0x367, 0x368, 0x369,
  0x36a, 0x36b, 0x36c, 0x36d, 0x36e, 0x36f, 0x483, 0x484, 0x485, 0x486, 0x487, 0x592,
  0x593, 0x594, 0x595, 0x597, 0x598, 0x599, 0x59c, 0x59d, 0x59e, 0x59f, 0x5a0, 0x5a1,
  0x5a8, 0x5a9, 0x5ab, 0x5ac, 0x5af, 0x5c4, 0x610, 0x611, 0x612, 0x613, 0x614, 0x615,
  0x616, 0x617, 0x657, 0x658, 0x659, 0x65a, 0x65b, 0x65d, 0x65e, 0x6d6, 0x6d7, 0x6d8,
  0x6d9, 0x6da, 0x6db, 0x6dc, 0x6df, 0x6e0, 0x6e1, 0x6e2, 0x6e4, 0x6e7, 0x6e8, 0x6eb,
  0x6ec, 0x730, 0x732, 0x733, 0x735, 0x736, 0x73a, 0x73d, 0x73f, 0x740, 0x741, 0x743,
  0x745, 0x747, 0x749, 0x74a, 0x7eb, 0x7ec, 0x7ed, 0x7ee, 0x7ef, 0x7f0, 0x7f1, 0x7f3,
  0x816, 0x817, 0x818, 0x819, 0x81b, 0x81c, 0x81d, 0x81e, 0x81f, 0x820, 0x821, 0x822,
  0x823, 0x825, 0x826, 0x827, 0x829, 0x82a, 0x82b, 0x82c, 0x82d, 0x951, 0x953, 0x954,
  0xf82, 0xf83, 0xf86, 0xf87, 0x135d, 0x135e, 0x135f, 0x17dd, 0x193a, 0x1a17, 0x1a75, 0x1a76,
  0x1a77, 0x1a78, 0x1a79, 0x1a7a, 0x1a7b, 0x1a7c, 0x1b6b, 0x1b6d, 0x1b6e, 0x1b6f, 0x1b70, 0x1b71,
  0x1b72, 0x1b73, 0x1cd0, 0x1cd1, 0x1cd2, 0x1cda, 0x1cdb, 0x1ce0, 0x1dc0, 0x1dc1, 0x1dc3, 0x1dc4,
  0x1dc5, 0x1dc6, 0x1dc7, 0x1dc8, 0x1dc9, 0x1dcb, 0x1dcc, 0x1dd1, 0x1dd2, 0x1dd3, 0x1dd4, 0x1dd5,
  0x1dd6, 0x1dd7, 0x1dd8, 0x1dd9, 0x1dda, 0x1ddb, 0x1ddc, 0x1ddd, 0x1dde, 0x1ddf, 0x1de0, 0x1de1,
  0x1de2, 0x1de3, 0x1de4, 0x1de5, 0x1de6, 0x1dfe, 0x20d0, 0x20d1, 0x20d4, 0x20d5, 0x20d6, 0x20d7,
  0x20db, 0x20dc, 0x20e1, 0x20e7, 0x20e9, 0x20f0, 0x2cef, 0x2cf0, 0x2cf1, 0x2de0, 0x2de1, 0x2de2,
  0x2de3, 0x2de4, 0x2de5, 0x2de6, 0x2de7, 0x2de8, 0x2de9, 0x2dea, 0x2deb, 0x2dec, 0x2ded, 0x2dee,
  0x2def, 0x2df0, 0x2df1, 0x2df2, 0x2df3, 0x2df4, 0x2df5, 0x2df6, 0x2df7, 0x2df8, 0x2df9, 0x2dfa,
  0x2dfb, 0x2dfc, 0x2dfd, 0x2dfe, 0x2dff, 0xa66f, 0xa67c, 0xa67d, 0xa6f0, 0xa6f1, 0xa8e0, 0xa8e1,
  0xa8e2, 0xa8e3, 0xa8e4, 0xa8e5, 0xa8e6, 0xa8e7, 0xa8e8, 0xa8e9, 0xa8ea, 0xa8eb, 0xa8ec, 0xa8ed,
  0xa8ee, 0xa8ef, 0xa8f0, 0xa8f1, 0xaab0, 0xaab2, 0xaab3, 0xaab7, 0xaab8, 0xaabe, 0xaabf, 0xaac1,
  0xfe20, 0xfe21, 0xfe22, 0xfe23, 0xfe24, 0xfe25, 0xfe26, 0x10a0f, 0x10a38, 0x1d185, 0x1d186, 0x1d187,
  0x1d188, 0x1d189, 0x1d1aa, 0x1d1ab, 0x1d1ac, 0x1d1ad, 0x1d242, 0x1d243, 0x1d244,
].map((cp, index) => [String.fromCodePoint(cp), index]));

export type KittyCell = IBufferCell & {
  getUnderlineColor(): number;
  getUnderlineColorMode(): number;
};

type Mark = {
  id: number;
  row: number;
  col: number;
  mode: number;
  underline: number;
  underlineMode: number;
};

/** 左の印から値を引き継ぐのは、文字と下線の色が同じで、書いてある行・列も続きになるときだけ。 */
export function kittyMark(cell: KittyCell, left: Mark | null): Mark | null {
  const text = cell.getChars();
  if (!text.startsWith(PLACEHOLDER) || (!cell.isFgRGB() && !cell.isFgPalette())) return null;
  const [, y, x, high] = text;
  const row = DIACRITICS.get(y ?? "");
  const col = DIACRITICS.get(x ?? "");
  const upper = DIACRITICS.get(high ?? "");
  if ((y && row === undefined) || (x && col === undefined) || (high && (upper === undefined || upper > 255))) return null;

  const low = cell.getFgColor();
  const mode = cell.getFgColorMode();
  const underline = cell.getUnderlineColor();
  const underlineMode = cell.getUnderlineColorMode();
  const follows =
    left && (left.id & 0xffffff) === low && left.mode === mode &&
    left.underline === underline && left.underlineMode === underlineMode &&
    (row === undefined || row === left.row) && (col === undefined || col === left.col + 1);
  const top = upper ?? (follows ? left.id >>> 24 : 0);
  return {
    id: top * 0x1000000 + low,
    row: row ?? (follows ? left.row : 0),
    col: col ?? (follows ? left.col + 1 : 0),
    mode,
    underline,
    underlineMode,
  };
}

/** 横に続く印をまとめ、同じ画像をマスの数だけ描かずに済ませる。 */
function* runs(line: IBufferLine, cell: KittyCell, cols: number) {
  let left: Mark | null = null;
  let first: Mark | null = null;
  let start = 0;
  for (let x = 0; x <= cols; x++) {
    const placeholder = x < cols && line.getCell(x, cell) && cell.getChars().startsWith(PLACEHOLDER);
    const mark: Mark | null = placeholder ? kittyMark(cell, left) : null;
    if (!mark || !left || mark.id !== left.id || mark.row !== left.row || mark.col !== left.col + 1) {
      if (left) yield { start, end: x, mark: first };
      if (placeholder && !mark) yield { start: x, end: x + 1, mark: null };
      start = x;
      first = mark;
    }
    left = mark;
  }
}

/** 画像を指定のマスの中央に収める。座標は左上のマスの左上から。 */
export function fitKittyImage(image: { width: number; height: number }, width: number, height: number) {
  const scale = Math.min(width / image.width, height / image.height);
  const w = image.width * scale;
  const h = image.height * scale;
  return { x: (width - w) / 2, y: (height - h) / 2, width: w, height: h };
}

/** 印に付く結合文字の字形は、マスの外まではみ出す。塗って隠すと隣のマスに残るので、`rows` の行の字形を描かせない。 */
export function hidePlaceholders(rows: Iterable<Element>): void {
  for (const row of rows) {
    for (const span of row.children) {
      if (ONLY_PLACEHOLDERS.test(span.textContent ?? "")) (span as HTMLElement).style.visibility = "hidden";
    }
  }
}

/** 印が初めて見えるまで、画面いっぱいの canvas のメモリは取らない。 */
export function watchKitty(xterm: Xterm, screen: HTMLElement, cell: KittyCell, images: Pick<KittyImages, "get">, background: string): void {
  let ctx: CanvasRenderingContext2D | null = null;
  let full = true;
  xterm.onScroll(() => { full = true; });
  xterm.onResize(() => { full = true; });
  xterm.onRender(({ start, end }) => {
    const { cols, rows } = xterm;
    const buffer = xterm.buffer.active;
    // xterm が書いた寸法を使う。文字の大きさや画素の比が変わったときも測り直す。
    const width = Math.round(Number.parseFloat(screen.style.width) * devicePixelRatio);
    const height = Math.round(Number.parseFloat(screen.style.height) * devicePixelRatio);
    if (!(width > 0 && height > 0)) return;
    const cw = width / cols;
    const ch = height / rows;
    if (ctx && (ctx.canvas.width !== width || ctx.canvas.height !== height)) {
      ctx.canvas.width = width;
      ctx.canvas.height = height;
      full = true;
    }
    if (full) {
      start = 0;
      end = rows - 1;
      full = false;
    }
    const top = Math.round(start * ch);
    ctx?.clearRect(0, top, width, Math.round((end + 1) * ch) - top);
    for (let y = start; y <= end; y++) {
      const line = buffer.getLine(buffer.viewportY + y);
      if (!line?.translateToString(true).includes(PLACEHOLDER)) continue;
      if (!ctx) {
        const canvas = document.createElement("canvas");
        canvas.className = "term-kitty";
        canvas.width = width;
        canvas.height = height;
        ctx = canvas.getContext("2d");
        if (!ctx) return;
        screen.append(canvas);
      }
      ctx.fillStyle = background;
      const py = Math.round(y * ch);
      const h = Math.round((y + 1) * ch) - py;
      for (const { start: x, end, mark } of runs(line, cell, cols)) {
        const px = Math.round(x * cw);
        const w = Math.round(end * cw) - px;
        // ほかの文字と同じ span に入った印も、画像がないときに見えないようにする。
        ctx.fillRect(px, py, w, h);
        const image = mark && images.get(mark.id);
        if (!mark || !image || mark.col >= image.cols || mark.row >= image.rows) continue;
        const fit = fitKittyImage(image.bitmap, image.cols * cw, image.rows * ch);
        // 同じ画像の原点から描き、印のあるマスだけを切り出す。端を画素に丸め、隙間を作らない。
        ctx.save();
        ctx.beginPath();
        ctx.rect(px, py, w, h);
        ctx.clip();
        ctx.drawImage(image.bitmap, (x - mark.col) * cw + fit.x, (y - mark.row) * ch + fit.y, fit.width, fit.height);
        ctx.restore();
      }
    }
  });
}
