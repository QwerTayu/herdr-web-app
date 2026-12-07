import type { AbsolutePath } from "../protocol/index.ts";
import { FileLoad, type Files, type LoadProblem, type LoadState } from "./file-load.ts";
import { watchFile } from "./file-watch.ts";
import type { Point, Size } from "./image-viewer.ts";
import { loadEngine, type OpenProblem, openPdf, type PdfDocument, PdfOpenError, type PdfOpening } from "./pdf.ts";
import { type Readable, Store } from "./store.ts";

// Herdr アプリの pdf-view と同じに見せる。縦に続けて見る形と 1 ページずつの形、拡大と縮小、書き換わったら描き直す。
// 大きさの決め方とキーは、アプリの mod（~/.config/herdr-app/mods/pdf-view/main.js）に合わせた。

/** ページの間。 */
export const GAP = 14;
/** ページのまわりの余白。 */
export const PAD = 20;
/** 縦に続けて見るとき、倍率 1 で、幅をここまで広げる。 */
const FIT_WIDTH_MAX = 1100;
/** 大きさのわからないページを、この大きさとみなす。 */
const A4: Size = { width: 595, height: 842 };
export const ZOOM_STEP = 1.25;
const ZOOM_MIN = 0.2;
const ZOOM_MAX = 6;

/** 縦に続けて見るか、1 ページずつ見るか。 */
export type PdfMode = "scroll" | "pages";

export type PdfProblem = LoadProblem | OpenProblem;

/** 読み終えて開けるまで。 */
export type PdfPending =
  | Exclude<LoadState<unknown>, { kind: "read" }>
  /** 読み終えて、pdf.js が開いている。 */
  | { readonly kind: "opening" }
  | { readonly kind: "failed"; readonly problem: PdfProblem };

export type PdfState = {
  readonly path: AbsolutePath;
  /** 開けたら、その PDF。書き換わって読み直す間も、前の PDF を出したままにする。 */
  readonly body: PdfPending | { readonly kind: "shown"; readonly document: PdfDocument; readonly bytes: number };
  /** 書き換わったので読み直している間の進み具合か、読み直せなかったわけ。 */
  readonly refresh: Exclude<PdfPending, { kind: "stopped" }> | null;
  readonly mode: PdfMode;
  /** 1 なら、縦に続けて見るときは幅に、1 ページずつ見るときはページ全体に合わせる。 */
  readonly zoom: number;
  /** 今のページ（0 から）。縦に続けて見るときは、いちばん上に出ているページ。 */
  readonly page: number;
  /** そのページの頭に移るよう、画面に頼んだ。頼むたびに新しいものにする。 */
  readonly jump: { readonly page: number } | null;
};

/** PDF を開く道。テストでは、pdf.js の代わりを渡す。 */
export type PdfEngine = {
  readonly open: (bytes: Uint8Array<ArrayBuffer>) => PdfOpening;
  /** 開く前に、描く部品を読んでおく。 */
  readonly preload: () => void;
};

const PDFJS: PdfEngine = { open: openPdf, preload: () => void loadEngine().catch(() => {}) };

/** 1 回の読み。書き換わるたびに、新しく読む。 */
type Generation = { readonly load: FileLoad<PdfOpening>; unsubscribe: () => void };

/** pdf-view の場所 1 つ。読むのは、見せ始めてから。 */
export class PdfViewer {
  readonly kind = "pdf";
  readonly #files: Files;
  readonly #engine: PdfEngine;
  readonly #state: Store<PdfState>;
  /** 出している PDF を読んだもの。 */
  #shown: Generation | null = null;
  /** いちばん新しい読み。出しているものと同じこともある。 */
  #latest: Generation | null = null;
  #started = false;
  #watchers = 0;
  /** 最後に見た大きさと時刻。見えなくなって見張りを止めても覚えておき、また見えたら続きから見る。 */
  #stamp: string | null = null;
  #stopWatching: (() => void) | null = null;

  constructor(files: Files, path: AbsolutePath, engine: PdfEngine = PDFJS) {
    this.#files = files;
    this.#engine = engine;
    this.#state = new Store<PdfState>({
      path,
      body: { kind: "reading", received: 0, total: null },
      refresh: null,
      mode: "scroll",
      zoom: 1,
      page: 0,
      jump: null,
    });
  }

  get state(): Readable<PdfState> {
    return this.#state;
  }

  /** 見せ始めた。何度呼んでもよい。 */
  open(): void {
    if (this.#started) return;
    this.#started = true;
    // バイト列を読んでいる間に、描く部品も読んでおく。
    this.#engine.preload();
    this.#begin();
  }

  /** 見えている間だけ、書き換わったかを確かめる。返した関数で止める。md-preview と同じ形。 */
  watch(): () => void {
    this.#watchers++;
    if (this.#watchers === 1) {
      this.#stopWatching = watchFile(this.#files, this.#state.get().path, () => this.#begin(), {
        from: this.#stamp,
        seen: (stamp) => {
          this.#stamp = stamp;
        },
      });
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (--this.#watchers <= 0) {
        this.#stopWatching?.();
        this.#stopWatching = null;
      }
    };
  }

  /** 初めから読み直す。 */
  retry(): void {
    this.#begin();
  }

  stop(): void {
    this.#latest?.load.stop();
  }

  dispose(): void {
    this.#watchers = 0;
    this.#stopWatching?.();
    this.#stopWatching = null;
    for (const generation of new Set([this.#latest, this.#shown])) if (generation) drop(generation);
    this.#latest = this.#shown = null;
  }

  setMode(mode: PdfMode): void {
    const { page } = this.#state.get();
    if (mode !== this.#state.get().mode) this.#set({ mode, jump: { page } });
  }

  /** そのページに移る。端より外には行かない。 */
  go(page: number): void {
    const count = pageCount(this.#state.get());
    if (count === 0) return;
    const at = Math.min(count - 1, Math.max(0, page));
    this.#set({ page: at, jump: { page: at } });
  }

  /** 前（-1）か次（1）のページ。 */
  step(delta: number): void {
    this.go(this.#state.get().page + delta);
  }

  /** 縦に続けて見ているとき、スクロールして、いちばん上のページが変わった。 */
  at(page: number): void {
    if (page !== this.#state.get().page) this.#set({ page });
  }

  zoomBy(factor: number): void {
    this.zoomTo(this.#state.get().zoom * factor);
  }

  /** 1 なら、幅かページ全体に合わせる。 */
  zoomTo(zoom: number): void {
    this.#set({ zoom: Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom)) });
  }

  /** 新しく読む。読みかけのものがあればやめる。出しているものは、新しいものが開けるまで出したままにする。 */
  #begin(): void {
    if (this.#latest && this.#latest !== this.#shown) drop(this.#latest);
    const load = new FileLoad(this.#files, this.#state.get().path, this.#engine.open, (opening) => opening.close());
    const generation: Generation = { load, unsubscribe: () => {} };
    this.#latest = generation;
    generation.unsubscribe = load.state.subscribe((state) => this.#loaded(generation, state));
    load.start();
  }

  #loaded(generation: Generation, state: LoadState<PdfOpening>): void {
    if (generation !== this.#latest) return;
    if (state.kind !== "read") return this.#report(state);
    this.#report({ kind: "opening" });
    state.value.document.then(
      (document) => this.#opened(generation, document, state.bytes),
      (error: unknown) => {
        if (generation === this.#latest) this.#report({ kind: "failed", problem: error instanceof PdfOpenError ? error.problem : "notPdf" });
      },
    );
  }

  /** 開けるまでの様子。出している PDF があれば、読み直しの様子として出す。 */
  #report(pending: PdfPending): void {
    if (!this.#shown) this.#set({ body: pending });
    else this.#set({ refresh: pending.kind === "stopped" ? null : pending });
  }

  #opened(generation: Generation, document: PdfDocument, bytes: number): void {
    if (generation !== this.#latest) return;
    const before = this.#shown;
    this.#shown = generation;
    const page = Math.min(this.#state.get().page, Math.max(0, document.sizes.length - 1));
    this.#set({ body: { kind: "shown", document, bytes }, refresh: null, page });
    if (before) drop(before);
  }

  #set(change: Partial<PdfState>): void {
    this.#state.set({ ...this.#state.get(), ...change });
  }
}

function drop(generation: Generation): void {
  generation.unsubscribe();
  generation.load.dispose();
}

/** 開いた PDF のページ数。開いていなければ 0。 */
export function pageCount({ body }: PdfState): number {
  return body.kind === "shown" ? body.document.sizes.length : 0;
}

/** 置いたページ 1 つ。広さの左上から測る。 */
export type Placed = { readonly index: number; readonly left: number; readonly top: number; readonly width: number; readonly height: number };

/** ページを置いた広さ。 */
export type Layout = { readonly pages: readonly Placed[]; readonly width: number; readonly height: number };

/**
 * ページを置く。縦に続けて見るときは、全部のページを上から並べ、倍率 1 で最初のページを幅に合わせる（広い画面では 1100px まで）。
 * 幅の違うページは、最初のページとの比で広げる。1 ページずつ見るときは、今のページだけを、倍率 1 でページ全体が収まるように置く。
 * 置く場所より小さければ、真ん中に置く。
 */
export function layoutOf(sizes: readonly Size[], mode: PdfMode, page: number, zoom: number, box: Size): Layout {
  if (mode === "pages") {
    const size = usable(sizes[page] ?? sizes[0]);
    const fit = Math.min((box.width - PAD * 2) / size.width, (box.height - PAD * 2) / size.height);
    const width = Math.max(40, Math.round(size.width * fit * zoom));
    const height = Math.round((width * size.height) / size.width);
    const area = { width: Math.max(width + PAD * 2, box.width), height: Math.max(height + PAD * 2, box.height) };
    return { ...area, pages: [{ index: page, left: (area.width - width) / 2, top: (area.height - height) / 2, width, height }] };
  }
  const shapes = sizes.map(usable);
  const first = shapes[0]?.width ?? A4.width;
  const base = Math.max(120, Math.min(FIT_WIDTH_MAX, box.width - PAD * 2)) * zoom;
  const sized = shapes.map((size) => {
    const width = Math.max(1, Math.round((base * size.width) / first));
    return { width, height: Math.max(1, Math.round((width * size.height) / size.width)) };
  });
  const width = Math.max(box.width, Math.max(0, ...sized.map((size) => size.width)) + PAD * 2);
  let top = PAD;
  const pages = sized.map((size, index) => {
    const placed = { index, left: (width - size.width) / 2, top, ...size };
    top += size.height + GAP;
    return placed;
  });
  return { pages, width, height: Math.max(box.height, top - GAP + PAD) };
}

/** 壊れた PDF は、幅や高さが 0 のことがある。割り算が NaN や Infinity にならないように、A4 に倒す。 */
function usable(size: Size | undefined): Size {
  return {
    width: size && size.width > 0 ? size.width : A4.width,
    height: size && size.height > 0 ? size.height : A4.height,
  };
}

/** 縦の `top` から `height` の間に、少しでも入るページ。 */
export function pagesIn({ pages }: Layout, top: number, height: number): readonly Placed[] {
  return pages.filter((page) => page.top < top + height && page.top + page.height > top);
}

/** 縦に続けて見ているとき、いちばん上に出ているページ。下の端まで行ったら、最後のページ。 */
export function topPage(layout: Layout, scrollTop: number, viewHeight: number): number {
  const last = layout.pages.at(-1);
  if (!last) return 0;
  if (scrollTop + viewHeight >= layout.height - 1) return last.index;
  return (layout.pages.find((page) => page.top + page.height + GAP > scrollTop + 40) ?? last).index;
}

/** そのページの頭を出すスクロールの位置。最初のページなら、いちばん上。 */
export function jumpTop(layout: Layout, index: number): number {
  const page = layout.pages.find((each) => each.index === index);
  return !page || page === layout.pages[0] ? 0 : page.top - GAP;
}

/**
 * 置き方を `before` から `after` に変えても（拡大・縮小、広さが変わった、新しく読んだ）、置く場所の `at` の下に、
 * 同じページの同じ点が来るスクロールの位置。`at` は、置く場所の左上から測る。
 */
export function keepPagePoint(before: Layout, after: Layout, scroll: Point, at: Point): Point {
  const x = scroll.x + at.x;
  const y = scroll.y + at.y;
  const from = before.pages.find((page) => y < page.top + page.height + GAP) ?? before.pages.at(-1);
  const to = from && after.pages.find((page) => page.index === from.index);
  if (!from || !to) return { x: Math.max(0, scroll.x), y: Math.max(0, scroll.y) };
  return {
    x: Math.max(0, to.left + ((x - from.left) / from.width) * to.width - at.x),
    y: Math.max(0, to.top + ((y - from.top) / from.height) * to.height - at.y),
  };
}
