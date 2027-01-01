/**
 * 1 セルに収まらない字形を、横だけ縮めて収める。
 *
 * East Asian Width が ambiguous の記号（①・℡ など）は、core も xterm も 1 セルと数えるが、Menlo に字形がなく、
 * Hiragino などの全角の字形（1em）に落ちる。xterm の DOM レンダラーは、測った字形の幅とセルの幅の差を
 * 負の letter-spacing にするので、後ろの文字の位置は格子どおりでも、字形そのものが次のセルに重なる。
 *
 * ここでは、描かれた行の span のうち、字形がセルより広いものを `span.term-fit` で包み、`scaleX` で横だけ縮める。
 * 高さと、行の中の位置は変えない。縮める文字の決め方は、xterm の WebGL レンダラーの `rescaleOverlappingGlyphs`
 * （`browser/renderer/shared/RendererUtils.ts` の `allowRescaling`）と同じにしてある。
 */

/** 端末の格子。xterm が今使っている値を、描いたあとに読む。 */
export type Grid = {
  /** 1 セルの幅（CSS px）。 */
  readonly cell: number;
  /** その符号位置が使うセルの数。xterm がその文字を何セルに置いたか。 */
  cells(cp: number): number;
};

/** 縮めた字形を包む要素の印。見え方は screen.css にある。 */
const FIT_CLASS = "term-fit";

/** セルの何倍より広い字形を縮めるか。xterm と同じく、少しはみ出すだけの字形は、読みやすさのために縮めない。 */
const OVERFLOW = 1.5;

/** 絵文字。xterm の `isEmoji` と同じ範囲。字形の形が決まっているので、縮めずに少し重なるままにする。 */
function isEmoji(cp: number): boolean {
  return (
    (cp >= 0x1f600 && cp <= 0x1f64f) ||
    (cp >= 0x1f300 && cp <= 0x1f5ff) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x2600 && cp <= 0x26ff) ||
    (cp >= 0x2700 && cp <= 0x27bf) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff)
  );
}

/** 前の文字に付く印（結合文字・異体字セレクタ・ZWJ）。1 セルに何文字入るかが数えられなくなるので、縮めない。 */
const JOINING = /^[\p{M}\u200d]$/u;

/** この文字を縮めてよいか。 */
function canFit(char: string, grid: Grid): boolean {
  const cp = char.codePointAt(0) ?? 0;
  // ASCII と Latin-1 は、等幅のフォントがそのまま持っている。
  if (cp <= 0xff) return false;
  // 2 セルの全角は、2 セルぶんの字形でよい。
  if (grid.cells(cp) !== 1) return false;
  if (JOINING.test(char)) return false;
  if (isEmoji(cp)) return false;
  // Powerline と Nerd Font は、セルいっぱいに描くことが形の一部。
  if (cp >= 0xe000 && cp <= 0xf8ff) return false;
  return true;
}

/** 全部が縮めてよい文字なら、その文字数（= 1 文字 1 セルなので、セルの数）。1 つでも違えば 0。 */
function fittableChars(text: string, grid: Grid): number {
  let chars = 0;
  for (const char of text) {
    if (!canFit(char, grid)) return 0;
    chars++;
  }
  return chars;
}

/**
 * `rows` の行に描かれた文字のうち、セルからはみ出す字形を、1 セルに収まるまで縮める。
 * 幅は `grid` から計算で出すので、ここでレイアウトをやり直させることはない。
 */
export function fitGlyphs(rows: Iterable<Element>, grid: Grid): void {
  const { cell } = grid;
  if (!(cell > 0)) return;
  for (const row of rows) {
    for (const child of row.children) {
      const span = child as HTMLElement;
      // xterm は、字形の幅とセルの幅が違う span にだけ letter-spacing を置く。負なら、字形のほうが広い。
      const spacing = Number.parseFloat(span.style.letterSpacing);
      if (!(spacing < 0)) continue;
      const chars = fittableChars(span.textContent ?? "", grid);
      if (chars === 0) continue;
      // 縮めてよい文字はどれも 1 セルなので、字形の幅はセルの幅から letter-spacing を引いたぶん。
      const glyph = cell - spacing;
      if (!(glyph > cell * OVERFLOW)) continue;
      const fit = span.ownerDocument.createElement("span");
      fit.className = FIT_CLASS;
      // 包みはセルのぶんだけ場所を取り、中の字形（これより広い）を縮めて中に入れる。
      fit.style.width = `${chars * cell}px`;
      fit.style.transform = `scaleX(${cell / glyph})`;
      fit.append(...span.childNodes);
      // 字形を縮めたので、詰め直す必要はなくなる。包みの幅が、そのまま送り幅になる。
      span.style.letterSpacing = "0px";
      span.append(fit);
    }
  }
}

/**
 * `rows`（`.xterm-rows`）の行が描き直されるたびに、その行を `redrawn` に渡す。返した関数を呼ぶと止まる。
 *
 * xterm の `onRender` は、選択・フォーカス・リンクの下線で描き直したときには来ないので、DOM を見張る。
 * 見張るのは行の差し替え（`rows` の子の childList）だけで、`redrawn` が包みを入れた分は、
 * 親が行ではないことで見分けて読み飛ばす。
 */
export function watchRows(rows: Element, redrawn: (rows: Iterable<Element>) => void): () => void {
  redrawn(rows.children);
  const observer = new MutationObserver((records) => {
    const changed = new Set<Element>();
    for (const { target } of records) {
      if (target.parentNode === rows && target instanceof Element) changed.add(target);
    }
    if (changed.size > 0) redrawn(changed);
  });
  observer.observe(rows, { childList: true, subtree: true });
  return () => observer.disconnect();
}
