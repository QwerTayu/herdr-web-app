import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type AbsolutePath, FileError, type FolderListing, readAbsolutePath } from "../protocol/index.ts";
import type { Files } from "./file-load.ts";
import { SETTLE_MS, WATCH_MS } from "./file-watch.ts";
import type { Size } from "./image-viewer.ts";
import { type PdfDocument, PdfOpenError, type PdfOpening } from "./pdf.ts";
import {
  GAP,
  jumpTop,
  keepPagePoint,
  type Layout,
  layoutOf,
  PAD,
  type PdfEngine,
  type PdfState,
  PdfViewer,
  pageCount,
  pagesIn,
  topPage,
} from "./pdf-viewer.ts";

const PATH = readAbsolutePath("/home/me/paper.pdf") as AbsolutePath;
const A4 = { width: 595, height: 842 };

type Read = { resolve(bytes: Uint8Array<ArrayBuffer> | null): void; reject(error: unknown): void; progress(received: number, total: number): void };

/** 頼まれた読みを、テストが答えるまで待たせるマシン。大きさと時刻も、テストが決める。 */
class FakeFiles implements Files {
  readonly reads: Read[] = [];
  stampNow = "100 1";
  stamps = 0;

  read(_path: AbsolutePath, _signal: unknown, progress: Read["progress"]) {
    return new Promise<Uint8Array<ArrayBuffer> | null>((resolve, reject) => this.reads.push({ resolve, reject, progress }));
  }

  async list(): Promise<string[]> {
    return [];
  }

  async entries(): Promise<FolderListing> {
    return { entries: [], limited: false };
  }

  async stamp() {
    this.stamps++;
    return this.stampNow;
  }

  whenOnline() {
    return () => {};
  }

  get last(): Read {
    const read = this.reads.at(-1);
    if (!read) throw new Error("まだ読んでいない");
    return read;
  }
}

/** pdf.js の代わり。バイト列の長さのページ数の PDF を開く。テストが答えるまで、開き終えない。 */
class FakeEngine implements PdfEngine {
  readonly opened: { readonly bytes: number; resolve(): void; reject(error: unknown): void }[] = [];
  readonly closed: number[] = [];
  preloads = 0;

  readonly open = (bytes: Uint8Array<ArrayBuffer>): PdfOpening => {
    const { promise, resolve, reject } = Promise.withResolvers<PdfDocument>();
    const pages = bytes.length;
    const document: PdfDocument = { sizes: Array.from({ length: pages }, () => A4), draw: () => ({ canvas: Promise.resolve(null), cancel() {} }), drawText: () => ({ layer: Promise.resolve(null), cancel() {} }), forget() {} };
    this.opened.push({ bytes: pages, resolve: () => resolve(document), reject });
    return { document: promise, close: () => void this.closed.push(pages) };
  };

  readonly preload = () => void this.preloads++;

  get last() {
    const opened = this.opened.at(-1);
    if (!opened) throw new Error("まだ開いていない");
    return opened;
  }
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const pages = (count: number) => new Uint8Array(count);
const shownPages = (state: PdfState) => (state.body.kind === "shown" ? pageCount(state) : state.body.kind);

describe("PDF を開く", () => {
  let files: FakeFiles;
  let engine: FakeEngine;
  let viewer: PdfViewer;
  let stopWatch: () => void;
  const state = () => viewer.state.get();

  /** 読んで開き、出すところまで。 */
  async function show(count: number): Promise<void> {
    files.last.resolve(pages(count));
    await settle();
    engine.last.resolve();
    await settle();
  }

  /** ファイルが書き換わったのに気づくまで待つ。 */
  async function rewrite(stamp: string): Promise<void> {
    files.stampNow = stamp;
    await vi.advanceTimersByTimeAsync(WATCH_MS + SETTLE_MS);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    files = new FakeFiles();
    engine = new FakeEngine();
    viewer = new PdfViewer(files, PATH, engine);
    // 画面に出ている間は、PdfView が watch() を持っている。
    stopWatch = viewer.watch();
  });

  afterEach(() => {
    stopWatch();
    viewer.dispose();
    vi.useRealTimers();
  });

  test("見せ始めてから読み、進み具合を出す。読み終えたら開き、開けたらページを出す", async () => {
    expect(files.reads).toHaveLength(0);
    viewer.open();
    viewer.open();
    expect([files.reads.length, engine.preloads]).toEqual([1, 1]);
    files.last.progress(100, 300);
    expect(state().body).toEqual({ kind: "reading", received: 100, total: 300 });
    files.last.resolve(pages(3));
    await settle();
    expect(state().body).toEqual({ kind: "opening" });
    engine.last.resolve();
    await settle();
    expect([shownPages(state()), state().body.kind === "shown" && state().body]).toMatchObject([3, { bytes: 3 }]);
  });

  test("PDF として読めないものと、パスワード付きのものは、わけを出す。もう一度読める", async () => {
    viewer.open();
    files.last.resolve(pages(2));
    await settle();
    engine.last.reject(new PdfOpenError("password"));
    await settle();
    expect(state().body).toEqual({ kind: "failed", problem: "password" });
    viewer.retry();
    files.last.resolve(pages(2));
    await settle();
    engine.last.reject(new Error("壊れている"));
    await settle();
    expect(state().body).toEqual({ kind: "failed", problem: "notPdf" });
    viewer.retry();
    files.last.reject(new FileError("missing"));
    await settle();
    expect(state().body).toEqual({ kind: "failed", problem: "missing" });
    expect(files.reads).toHaveLength(3);
  });

  test("読むのをやめたら、そう出す。開けたものは、捨てるときに閉じる", async () => {
    viewer.open();
    viewer.stop();
    expect(state().body).toEqual({ kind: "stopped" });
    viewer.retry();
    await show(4);
    viewer.dispose();
    expect(engine.closed).toEqual([4]);
  });

  test("書き換わったら読み直す。読み直す間は前の PDF を出したまま進み具合を出し、新しいものが開けたら替えて、前のものを閉じる", async () => {
    viewer.open();
    await show(5);
    const before = state().body;
    await rewrite("200 2");
    expect(files.reads).toHaveLength(2);
    files.last.progress(50, 200);
    expect([state().body, state().refresh]).toEqual([before, { kind: "reading", received: 50, total: 200 }]);
    files.last.resolve(pages(7));
    await settle();
    expect([state().body, state().refresh]).toEqual([before, { kind: "opening" }]);
    engine.last.resolve();
    await settle();
    expect([shownPages(state()), state().refresh, engine.closed]).toEqual([7, null, [5]]);
  });

  test("読み直せなければ、前の PDF を出したまま、わけを出す。次に書き換わったら、また読み直す", async () => {
    viewer.open();
    await show(5);
    await rewrite("200 2");
    files.last.resolve(pages(1));
    await settle();
    engine.last.reject(new PdfOpenError("notPdf"));
    await settle();
    expect([shownPages(state()), state().refresh]).toEqual([5, { kind: "failed", problem: "notPdf" }]);
    await rewrite("300 3");
    await show(6);
    expect([shownPages(state()), state().refresh, engine.closed]).toEqual([6, null, [1, 5]]);
  });

  test("読み直している途中で、また書き換わったら、途中のものを捨てて読み直す", async () => {
    viewer.open();
    await show(5);
    await rewrite("200 2");
    const first = files.last;
    await rewrite("300 3");
    expect(files.reads).toHaveLength(3);
    first.resolve(pages(9));
    await settle();
    expect(engine.opened).toHaveLength(1);
    await show(8);
    expect(shownPages(state())).toBe(8);
  });

  test("見えなくなって watch を止めたら、書き換わったかを見に行かない", async () => {
    viewer.open();
    await show(2);
    stopWatch();
    const stamps = files.stamps;
    files.stampNow = "200 2";
    await vi.advanceTimersByTimeAsync(WATCH_MS * 3 + SETTLE_MS);
    expect([files.stamps - stamps, files.reads.length]).toEqual([0, 1]);
    // また見えたら、見に行き直す。
    stopWatch = viewer.watch();
    await vi.advanceTimersByTimeAsync(WATCH_MS + SETTLE_MS * 2);
    expect(files.reads.length).toBe(2);
  });

  test("ページが減ったら、今のページを最後のページにする", async () => {
    viewer.open();
    await show(10);
    viewer.go(8);
    await rewrite("200 2");
    await show(3);
    expect(state().page).toBe(2);
  });

  test("捨てたら、書き換わったかを見に行かない", async () => {
    viewer.open();
    await show(2);
    viewer.dispose();
    await rewrite("200 2");
    expect(files.reads).toHaveLength(1);
  });
});

describe("ページを移る・倍率を変える", () => {
  let viewer: PdfViewer;
  const state = () => viewer.state.get();

  beforeEach(async () => {
    vi.useFakeTimers();
    const files = new FakeFiles();
    const engine = new FakeEngine();
    viewer = new PdfViewer(files, PATH, engine);
    viewer.open();
    files.last.resolve(pages(5));
    await settle();
    engine.last.resolve();
    await settle();
  });

  afterEach(() => {
    viewer.dispose();
    vi.useRealTimers();
  });

  test("前後のページに移り、端より外には行かない。移るたびに、そのページの頭を出すよう頼む", () => {
    viewer.step(1);
    expect([state().page, state().jump]).toEqual([1, { page: 1 }]);
    const jump = state().jump;
    viewer.go(1);
    expect(state().jump).not.toBe(jump);
    viewer.go(99);
    expect(state().page).toBe(4);
    viewer.step(-9);
    expect(state().page).toBe(0);
  });

  test("スクロールしてページが変わったことは、頭に移るよう頼まない", () => {
    viewer.at(3);
    expect([state().page, state().jump]).toEqual([3, null]);
  });

  test("形を替えても、今のページを出す", () => {
    viewer.at(2);
    viewer.setMode("pages");
    expect([state().mode, state().page, state().jump]).toEqual(["pages", 2, { page: 2 }]);
  });

  test("倍率は 1.25 倍ずつ、0.2 から 6 まで。1 で合わせる", () => {
    viewer.zoomBy(1.25);
    expect(state().zoom).toBe(1.25);
    viewer.zoomTo(100);
    expect(state().zoom).toBe(6);
    viewer.zoomTo(0.01);
    expect(state().zoom).toBe(0.2);
    viewer.zoomTo(1);
    expect(state().zoom).toBe(1);
  });
});

describe("ページを置く", () => {
  const box: Size = { width: 800, height: 600 };
  const portrait = (count: number) => Array.from({ length: count }, () => A4);

  test("縦に続けるときは、倍率 1 で幅に合わせ、上から余白と間を空けて並べる", () => {
    const layout = layoutOf(portrait(3), "scroll", 0, 1, box);
    const width = 800 - PAD * 2;
    const height = Math.round((width * 842) / 595);
    expect(layout.pages.map(({ left, top, width, height }) => [left, top, width, height])).toEqual([
      [PAD, PAD, width, height],
      [PAD, PAD + height + GAP, width, height],
      [PAD, PAD + (height + GAP) * 2, width, height],
    ]);
    expect([layout.width, layout.height]).toEqual([800, PAD + height * 3 + GAP * 2 + PAD]);
  });

  test("広い画面では幅を 1100px までにして、真ん中に置く。横向きのページは、最初のページとの比で広げる", () => {
    const layout = layoutOf([A4, { width: 842, height: 595 }], "scroll", 0, 1, { width: 2000, height: 900 });
    expect(layout.pages.map(({ width }) => width)).toEqual([1100, Math.round((1100 * 842) / 595)]);
    expect(layout.pages[0]?.left).toBe((2000 - 1100) / 2);
  });

  test("拡大して置く場所より広くなったら、広さを広げて、横にもスクロールできるようにする", () => {
    const layout = layoutOf(portrait(1), "scroll", 0, 2, box);
    expect(layout.pages[0]?.width).toBe((800 - PAD * 2) * 2);
    expect(layout.width).toBe((800 - PAD * 2) * 2 + PAD * 2);
  });

  test("1 ページずつのときは、今のページだけを、倍率 1 でページ全体が収まるように、真ん中に置く", () => {
    const layout = layoutOf(portrait(3), "pages", 2, 1, box);
    const height = 600 - PAD * 2;
    const width = Math.round((595 * height) / 842);
    expect(layout.pages).toEqual([{ index: 2, left: (800 - width) / 2, top: PAD, width, height }]);
  });

  test("幅か高さが 0 の壊れたページでも、NaN や Infinity にならない", () => {
    const broken: Size[] = [
      { width: 0, height: 842 },
      { width: 595, height: 0 },
      { width: 0, height: 0 },
    ];
    for (const mode of ["scroll", "pages"] as const) {
      const layout = layoutOf(broken, mode, 0, 1, box);
      const numbers = [layout.width, layout.height, ...layout.pages.flatMap(({ left, top, width, height }) => [left, top, width, height])];
      expect(numbers.every((value) => Number.isFinite(value))).toBe(true);
      expect(layout.pages.every(({ width, height }) => width > 0 && height > 0)).toBe(true);
    }
  });

  test("見えている範囲に入るページだけを選ぶ。いちばん上のページと、頭に移る位置", () => {
    const layout = layoutOf(portrait(10), "scroll", 0, 1, box);
    const [, second, third] = layout.pages as Layout["pages"] & [unknown, { top: number }, { top: number }];
    expect(pagesIn(layout, second.top, 600).map(({ index }) => index)).toEqual([1]);
    expect(pagesIn(layout, second.top - GAP - 1, 600).map(({ index }) => index)).toEqual([0, 1]);
    expect(topPage(layout, 0, 600)).toBe(0);
    expect(topPage(layout, jumpTop(layout, 2), 600)).toBe(2);
    expect(jumpTop(layout, 0)).toBe(0);
    expect(jumpTop(layout, 2)).toBe(third.top - GAP);
    expect(topPage(layout, layout.height - 600, 600)).toBe(9);
  });

  test("拡大しても、押さえた点の下に、同じページの同じ点が来る", () => {
    const before = layoutOf(portrait(10), "scroll", 0, 1, box);
    const after = layoutOf(portrait(10), "scroll", 0, 2, box);
    const page = before.pages[4] as Layout["pages"][number];
    // 5 ページ目の、横の真ん中、縦の 1/4 を、置く場所の (300, 200) で押さえる。
    const point = { x: page.left + page.width / 2, y: page.top + page.height / 4 };
    const at = { x: 300, y: 200 };
    const next = keepPagePoint(before, after, { x: point.x - at.x, y: point.y - at.y }, at);
    const moved = after.pages[4] as Layout["pages"][number];
    expect(next.x + at.x).toBeCloseTo(moved.left + moved.width / 2, 5);
    expect(next.y + at.y).toBeCloseTo(moved.top + moved.height / 4, 5);
  });
});
