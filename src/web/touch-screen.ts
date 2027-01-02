import type { Terminal as Xterm } from "@xterm/xterm";
import { hasOtherLink, type TerminalLink, terminalLinks, terminalPaths } from "./terminal-links.ts";
import { type CellSpan, cellOfOffset, extendSpan, moveEdge, offsetOfCell, selectArgs, snapToLeadingCell, wordSpanAt } from "./terminal-select.ts";

// 指で使う画面の、端末の上での指の扱い。
// xterm 6 は指でのスクロールも、指での文字の選びも持たないので、ここで作る。
//
// - なぞる: 遡る（全画面のプログラムには、ホイールとして渡す）。マウスを使うプログラムには、横になぞった分も渡す。
// - 長押し: その下の単語を選び、両端につまみと Copy を出す。そのまま指を動かすと広がる。
// - つまみを引く: その端だけを動かす。
// - タップ: パスの上なら開き方の窓。ほかは、ブラウザに任せる（選択は消える）。
//
// 選んだ範囲は xterm の選択そのものを見る（`getSelectionPosition`）。遡った行が捨てられたときに
// ずれないよう、こちら側に写しを持たない。

/** 指でさわったとみなす長さと、その間に指が動いてよい距離。 */
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;
/** 縦の何倍より横に動いたら、横になぞったとみなすか。縦に読むときの指は、少し斜めに動く。 */
const SIDEWAYS = 1.5;

/** Copy のボタンと、画面の端との余白。 */
const COPY_MARGIN_PX = 44;
/** 選択の上に Copy を出せる高さ。足りなければ、選択の下に出す。 */
const COPY_ROOM_PX = 36;

export type TouchHost = {
  /** 全画面のプログラムと、マウスを使うプログラムは、自分で中身を動かす。 */
  scrollsItself(): boolean;
  /** マウスを使うプログラムは、横のホイールも受け取る。 */
  scrollsSideways(): boolean;
  /** 横のホイールを `columns` 回（右が正）伝える。 */
  scrollSideways(columns: number, at: { readonly clientX: number; readonly clientY: number }): void;
  /** 端末に出たパスをタップした。 */
  /** 試す順のパスの候補。 */
  openPath(rawPaths: readonly string[]): void;
};

/** 指が今していること。 */
type Gesture =
  /** 指が触れていない。触れていても、もう何もしない。 */
  | { readonly kind: "none" }
  /** 1 本の指が降りて、長押しになるか、なぞりになるか、タップになるかを待っている。離すまでに画面が流れるので、`paths` は触れたときに決める。 */
  | { readonly kind: "press"; readonly x: number; readonly y: number; readonly cell: { readonly x: number; readonly y: number } | null; readonly paths: readonly string[] | null }
  /** なぞって動かしている。向きは始めに決め、途中で変えない。 */
  | { readonly kind: "scroll"; readonly sideways: boolean }
  /** 長押しで単語を選び、指でそこから広げている。 */
  | { readonly kind: "extend"; readonly word: CellSpan }
  /** つまみを引いている。 */
  | { readonly kind: "grip"; readonly edge: "from" | "to" };

export class TouchScreen {
  readonly #xterm: Xterm;
  readonly #host: TouchHost;
  /**
   * 指で使う画面か。PC では、つまみも Copy も下線も出さない（xterm のいつもの選択と、
   * マウスを乗せたときの下線がある）。
   */
  readonly #forTouch: boolean;
  #gesture: Gesture = { kind: "none" };
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** 描き直しの申し込み。1 枚に 1 度だけ描く。 */
  #frame = 0;
  #layer: HTMLDivElement | null = null;
  #bars: HTMLDivElement | null = null;
  #grips: readonly [HTMLDivElement, HTMLDivElement] | null = null;
  #copy: HTMLButtonElement | null = null;
  /** なぞった分の、まだ行や桁にならない端数。 */
  #unscrolled = 0;
  #lastX = 0;
  #lastY = 0;

  constructor(xterm: Xterm, host: TouchHost, forTouch = matchMedia("(any-pointer: coarse)").matches) {
    this.#xterm = xterm;
    this.#host = host;
    this.#forTouch = forTouch;
  }

  /** `element` は xterm の作った画面全体（`.xterm`）。 */
  watch(element: HTMLElement): void {
    if (this.#forTouch) this.#build(element);
    element.addEventListener("touchstart", (event) => this.#start(event), { passive: false });
    element.addEventListener("touchmove", (event) => this.#move(event), { passive: false });
    const end = (event: TouchEvent) => this.#end(event);
    element.addEventListener("touchend", end, { passive: false });
    // 通知や端からのスワイプで iPhone が指の操作を取り上げたとき。タップではないので、パスを開かない。
    element.addEventListener("touchcancel", (event) => {
      if (this.#gesture.kind === "press") this.#gesture = { kind: "none" };
      this.#end(event);
    }, { passive: false });
    // 指の画面だけ止める。PC の右クリックは、xterm が選んだ文字を写せるようにブラウザのメニューに任せる。
    if (this.#forTouch) {
      element.addEventListener("contextmenu", (event) => {
        if (this.#gesture.kind === "extend" || this.#gesture.kind === "grip" || this.#span()) event.preventDefault();
      });
    }
    this.#xterm.onRender(() => this.#repaint());
    this.#xterm.onScroll(() => this.#repaint());
    this.#xterm.onSelectionChange(() => this.#repaint());
    this.#repaint();
  }

  // ---- 指 ----

  #start(event: TouchEvent): void {
    clearTimeout(this.#timer);
    const touch = event.touches[0];
    this.#lastX = touch?.clientX ?? 0;
    this.#lastY = touch?.clientY ?? 0;
    this.#unscrolled = 0;
    if (event.touches.length !== 1 || !touch) {
      this.#gesture = { kind: "none" };
      return;
    }
    // Copy の上で始まった指は、ボタンが止めるので、ここには来ない。
    const grip = event.target instanceof Element ? event.target.closest<HTMLElement>(".term-grip") : null;
    if (grip) {
      event.preventDefault();
      this.#gesture = { kind: "grip", edge: grip.dataset.edge === "from" ? "from" : "to" };
      return;
    }
    const cell = this.#cellAt(touch.clientX, touch.clientY, false);
    const rect = cell && this.#screen()?.getBoundingClientRect();
    const paths = rect ? tappedPaths(this.#xterm, touch.clientX - rect.left, touch.clientY - rect.top, rect.width, rect.height) : null;
    this.#gesture = { kind: "press", x: touch.clientX, y: touch.clientY, cell, paths };
    this.#timer = setTimeout(() => this.#longPress(), LONG_PRESS_MS);
  }

  /** 長押しになった。下にある単語を選ぶ。文字がなければ、何もしない指にする。 */
  #longPress(): void {
    this.#timer = undefined;
    const gesture = this.#gesture;
    if (gesture.kind !== "press") return;
    const word = gesture.cell && wordSpanAt(this.#xterm.buffer.active, this.#xterm.cols, gesture.cell);
    if (!word) {
      // 選ぶものがない。そのまま指を動かしたら、遡れるようにしておく。
      this.#gesture = { kind: "scroll", sideways: false };
      return;
    }
    this.#gesture = { kind: "extend", word };
    this.#select(word);
  }

  #move(event: TouchEvent): void {
    const touch = event.touches[0];
    if (!touch || event.touches.length > 1) {
      clearTimeout(this.#timer);
      this.#gesture = { kind: "none" };
      return;
    }
    const gesture = this.#gesture;
    if (gesture.kind === "extend" || gesture.kind === "grip") {
      event.preventDefault();
      const cell = this.#cellAt(touch.clientX, touch.clientY, true);
      if (!cell) return;
      const target = offsetOfCell(cell, this.#xterm.cols);
      if (gesture.kind === "extend") return this.#select(extendSpan(gesture.word, target));
      const span = this.#span();
      if (span) this.#select(moveEdge(span, gesture.edge, target));
      return;
    }
    if (gesture.kind === "press" && Math.hypot(touch.clientX - gesture.x, touch.clientY - gesture.y) > LONG_PRESS_MOVE_PX) {
      clearTimeout(this.#timer);
      const sideways = Math.abs(touch.clientX - gesture.x) > SIDEWAYS * Math.abs(touch.clientY - gesture.y) && this.#host.scrollsSideways();
      // 横に動かせるようになる前に、縦に動かした端数が残っていることがある。
      if (sideways) this.#unscrolled = 0;
      this.#gesture = { kind: "scroll", sideways };
    } else if (gesture.kind !== "press" && gesture.kind !== "scroll") {
      // 何もしない指。`#lastY` は前の指のもので、ここで遡ると画面が飛ぶ。
      return;
    }
    event.preventDefault();
    // 横にも動かせる端末では、向きが決まるまで動かさない。`#lastX` と `#lastY` は触れた場所のままなので、決まったら、そこからの分が動く。
    if (this.#gesture.kind === "press" && this.#host.scrollsSideways()) return;
    if (this.#gesture.kind === "scroll" && this.#gesture.sideways) this.#scrollSideways(touch);
    else this.#scroll(event, touch);
  }

  #end(event: TouchEvent): void {
    clearTimeout(this.#timer);
    const gesture = this.#gesture;
    this.#gesture = { kind: "none" };
    // 選び終わりは、続くマウスのイベントを止める。届くと、xterm が選択を消して端末にフォーカスする。
    if (gesture.kind === "extend" || gesture.kind === "grip") {
      event.preventDefault();
      return;
    }
    // パス以外のタップは、今までどおりブラウザに任せる（xterm が選択を消す）。
    if (gesture.kind !== "press" || !gesture.paths) return;
    event.preventDefault();
    this.#clear();
    this.#host.openPath(gesture.paths);
  }

  /** 指の動いた `distance` が、行か桁のいくつ分か。1 つに足りない分は、次に足す。 */
  #stepsOf(distance: number, size: number): number {
    // 隠れている間は大きさが 0 で、数えられない。
    if (!(size > 0)) return 0;
    this.#unscrolled += distance / size;
    const steps = Math.trunc(this.#unscrolled);
    this.#unscrolled -= steps;
    return steps;
  }

  #scrollSideways(touch: Touch): void {
    const element = this.#screen();
    if (!element) return;
    const columns = this.#stepsOf(this.#lastX - touch.clientX, element.clientWidth / this.#xterm.cols);
    this.#lastX = touch.clientX;
    if (columns === 0) return;
    this.#host.scrollSideways(columns, touch);
  }

  #scroll(event: TouchEvent, touch: Touch): void {
    const element = this.#screen();
    if (!element) return;
    const { clientX, clientY } = touch;
    const lines = this.#stepsOf(this.#lastY - clientY, element.clientHeight / this.#xterm.rows);
    this.#lastY = clientY;
    if (lines === 0) return;

    if (!this.#host.scrollsItself()) {
      this.#xterm.scrollLines(lines);
      return;
    }
    // 全画面のプログラムには、ホイールとして渡す。矢印とマウスの報告のどちらにするかは xterm が選ぶ。
    // xterm は、ピクセルで渡した小さな動きを 3 割に縮め、1 つのイベントから 1 行分しか送らない。
    const deltaMode = WheelEvent.DOM_DELTA_LINE;
    const wheel = { deltaY: Math.sign(lines), deltaMode, clientX, clientY, bubbles: true, cancelable: true };
    const target = event.target instanceof Element && !event.target.closest(".term-touch") ? event.target : element;
    for (let i = 0; i < Math.abs(lines); i++) target.dispatchEvent(new WheelEvent("wheel", wheel));
  }

  // ---- 選択 ----

  /** 今 xterm が選んでいる範囲。選んでいなければ null。 */
  #span(): CellSpan | null {
    const position = this.#xterm.getSelectionPosition();
    if (!position) return null;
    const cols = this.#xterm.cols;
    return { from: position.start.y * cols + position.start.x, to: position.end.y * cols + position.end.x };
  }

  /**
   * xterm に選ばせる。描き直しは自分で頼む。xterm の `onSelectionChange` は、`clearSelection` の
   * あとに同じ範囲を選び直すと鳴らない（`clearSelection` が、鳴らす前の値を直さずに鳴らすため）。
   */
  #select(span: CellSpan): void {
    const { col, row, cells } = selectArgs(span, this.#xterm.cols);
    this.#xterm.select(col, row, cells);
    this.#repaint();
  }

  #clear(): void {
    this.#xterm.clearSelection();
    this.#repaint();
  }

  /** 写せたら選択を消す。写せなければ、わけを Copy のボタンに出す。 */
  #copyToClipboard(): void {
    const button = this.#copy;
    if (!button) return;
    const text = this.#xterm.getSelection();
    // 空きだけを選ぶと、xterm は空の文字を返す。黙って終わらずに、そう出す。
    if (text === "") return this.#say(button, "Nothing to copy");
    navigator.clipboard.writeText(text).then(
      () => this.#clear(),
      () => this.#say(button, "Copy failed"),
    );
  }

  /** ボタンの字をしばらく変えて、元に戻す。 */
  #say(button: HTMLButtonElement, message: string): void {
    button.textContent = message;
    setTimeout(() => {
      if (button.textContent === message) button.textContent = "Copy";
    }, 2_000);
  }

  // ---- 場所の計算 ----

  #screen(): HTMLElement | null {
    const { element } = this.#xterm;
    return element?.querySelector<HTMLElement>(".xterm-screen") ?? element ?? null;
  }

  /**
   * 画面上の座標（clientX, clientY）の下にあるセル（1-based。y は遡った分を含むバッファの行）。
   * `clamp` なら、画面の外に出た指も、いちばん近いセルにする。
   */
  #cellAt(clientX: number, clientY: number, clamp: boolean): { readonly x: number; readonly y: number } | null {
    const rect = this.#screen()?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const { cols, rows } = this.#xterm;
    let col = Math.floor(((clientX - rect.left) / rect.width) * cols);
    let row = Math.floor(((clientY - rect.top) / rect.height) * rows);
    if (clamp) {
      col = Math.min(cols - 1, Math.max(0, col));
      row = Math.min(rows - 1, Math.max(0, row));
    } else if (col < 0 || col >= cols || row < 0 || row >= rows) {
      return null;
    }
    const buffer = this.#xterm.buffer.active;
    return snapToLeadingCell(buffer, { x: col + 1, y: buffer.viewportY + row + 1 });
  }

  // ---- 重ねて描くもの ----

  #build(element: HTMLElement): void {
    const screen = element.querySelector<HTMLElement>(".xterm-screen") ?? element;
    const layer = document.createElement("div");
    layer.className = "term-touch";
    const bars = document.createElement("div");
    bars.className = "term-links";
    bars.setAttribute("aria-hidden", "true");
    const grips = [0, 1].map((index) => {
      const grip = document.createElement("div");
      grip.className = "term-grip";
      grip.dataset.edge = index === 0 ? "from" : "to";
      grip.hidden = true;
      grip.append(document.createElement("i"));
      return grip;
    }) as unknown as [HTMLDivElement, HTMLDivElement];
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "term-copy";
    copy.textContent = "Copy";
    copy.hidden = true;
    // 押した合図が xterm に届くと、写す前に選択が消える。
    // 指のときは、離したときに写す。click は離した位置で探し直すので、指を当てている間に端末の行が増えて
    // ボタンが動くと、端末に届いて選択を消す。touchend は、指を当てたボタンに届く。
    copy.addEventListener("touchstart", (event) => event.stopPropagation());
    copy.addEventListener("touchend", (event) => {
      event.stopPropagation();
      // あとから来る click と、まねた mousedown を止める。
      event.preventDefault();
      this.#copyToClipboard();
    });
    copy.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    copy.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.#copyToClipboard();
    });
    layer.append(bars, ...grips, copy);
    screen.append(layer);
    this.#layer = layer;
    this.#bars = bars;
    this.#grips = grips;
    this.#copy = copy;
  }

  #repaint(): void {
    if (this.#frame) return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = 0;
      this.#paint();
    });
  }

  #paint(): void {
    const layer = this.#layer;
    const screen = this.#screen();
    const rect = screen?.getBoundingClientRect();
    if (!layer || !rect || rect.width <= 0 || rect.height <= 0) return;
    const { cols, rows } = this.#xterm;
    const cell = { width: rect.width / cols, height: rect.height / rows };
    layer.style.setProperty("--cell-height", `${cell.height}px`);
    this.#paintLinks(cell);
    this.#paintSelection(cell, rect.width);
  }

  /** 画面に出ているパスに下線を引く。折り返した行は、行ごとに分けて引く。 */
  #paintLinks(cell: { readonly width: number; readonly height: number }): void {
    const bars = this.#bars;
    if (!bars) return;
    const buffer = this.#xterm.buffer.active;
    const { cols, rows } = this.#xterm;
    const top = buffer.viewportY;
    const pieces: { readonly left: number; readonly top: number; readonly width: number }[] = [];
    for (let row = top; row < top + rows; ) {
      let first = row;
      while (first > 0 && buffer.getLine(first)?.isWrapped) first--;
      // この論理行の終わりまで、まとめて済ませる。行ごとに上へ辿り直すと、長く折り返した行で何度も読み直す。
      let last = row;
      while (last + 1 < buffer.length && buffer.getLine(last + 1)?.isWrapped) last++;
      row = last + 1;
      for (const link of terminalLinks(this.#xterm, first)) {
        for (let y = link.start.y; y <= link.end.y; y++) {
          const at = y - 1 - top;
          if (at < 0 || at >= rows) continue;
          const from = y === link.start.y ? link.start.x : 1;
          const to = y === link.end.y ? link.end.x : cols;
          pieces.push({ left: (from - 1) * cell.width, top: at * cell.height, width: (to - from + 1) * cell.width });
        }
      }
    }
    while (bars.childElementCount > pieces.length) bars.lastElementChild?.remove();
    while (bars.childElementCount < pieces.length) bars.append(document.createElement("i"));
    pieces.forEach((piece, index) => {
      const bar = bars.children[index];
      if (bar instanceof HTMLElement) bar.style.cssText = `left:${piece.left}px;top:${piece.top}px;width:${piece.width}px`;
    });
  }

  /** 選んだ範囲の両端につまみを、その近くに Copy を置く。選んでいなければ、どれも隠す。 */
  #paintSelection(cell: { readonly width: number; readonly height: number }, width: number): void {
    const grips = this.#grips;
    const copy = this.#copy;
    if (!grips || !copy) return;
    const span = this.#span();
    const top = this.#xterm.buffer.active.viewportY;
    const rows = this.#xterm.rows;
    if (!span || span.to <= span.from) {
      for (const grip of grips) grip.hidden = true;
      copy.hidden = true;
      return;
    }
    const cols = this.#xterm.cols;
    const head = cellOfOffset(span.from, cols);
    const tail = cellOfOffset(span.to - 1, cols);
    const headRow = head.y - 1 - top;
    const tailRow = tail.y - 1 - top;

    const place = (grip: HTMLDivElement, left: number, atRow: number, bottom: boolean) => {
      const visible = atRow >= 0 && atRow < rows;
      grip.hidden = !visible;
      if (visible) grip.style.cssText = `left:${left}px;top:${(atRow + (bottom ? 1 : 0)) * cell.height}px`;
    };
    place(grips[0], (head.x - 1) * cell.width, headRow, false);
    place(grips[1], tail.x * cell.width, tailRow, true);

    const above = headRow * cell.height;
    const room = above >= COPY_ROOM_PX;
    const at = room ? headRow : tailRow;
    copy.hidden = at < 0 || at >= rows;
    if (copy.hidden) return;
    // 1 行の中なら真ん中、行をまたぐなら始まりの上に出す。
    const over = head.y === tail.y ? (head.x - 1 + tail.x) / 2 : head.x - 1;
    const left = Math.min(width - COPY_MARGIN_PX, Math.max(COPY_MARGIN_PX, over * cell.width));
    const y = room ? above : (tailRow + 1) * cell.height;
    copy.style.cssText = `left:${left}px;top:${y}px;--lift:${room ? "calc(-100% - 6px)" : "6px"}`;
  }
}

/** セルの縦横比が違うので、指の中心から下線の付いた文字の矩形までを px で比べる。 */
export function tappedPaths(term: Xterm, x: number, y: number, width: number, height: number): readonly string[] | null {
  if (x < 0 || y < 0 || x >= width || y >= height) return null;
  const radius = 14;
  const cw = width / term.cols;
  const ch = height / term.rows;
  // 隣の行の真ん中を押したときは、その行を押したとみなす。
  const reach = Math.min(radius, ch * 0.45);
  const buffer = term.buffer.active;
  const top = buffer.viewportY;
  // https などのリンクの上なら、近くのパスを探さず、xterm に開かせる。
  if (hasOtherLink(term, { x: Math.floor(x / cw) + 1, y: top + Math.floor(y / ch) + 1 })) return null;
  let nearest: TerminalLink | null = null;
  let distance = Infinity;
  for (let row = Math.max(0, Math.floor((y - reach) / ch)); row < term.rows && row * ch <= y + reach; row++) {
    const line = top + row + 1;
    for (const link of terminalLinks(term, line - 1)) {
      if (line < link.start.y || line > link.end.y) continue;
      const left = line === link.start.y ? (link.start.x - 1) * cw : 0;
      const right = line === link.end.y ? link.end.x * cw : width;
      if (x >= left && x < right && Math.floor(y / ch) === row) return terminalPaths(buffer, link);
      const dx = Math.max(0, left - x, x - right);
      const dy = Math.max(0, row * ch - y, y - (row + 1) * ch);
      const d = Math.hypot(dx, dy);
      if (dx <= radius && dy <= reach && d < distance) {
        nearest = link;
        distance = d;
      }
    }
  }
  return nearest && terminalPaths(buffer, nearest);
}
