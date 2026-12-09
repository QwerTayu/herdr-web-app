import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type AbsolutePath, DisconnectedError, FileError, type FolderListing, readAbsolutePath } from "../protocol/index.ts";
import { FileLoad, type Files } from "./file-load.ts";
import { fitScale, ImageViewer, keepPoint, scaleOf } from "./image-viewer.ts";

const path = (value: string) => readAbsolutePath(value) as AbsolutePath;

type Read = {
  readonly path: AbsolutePath;
  readonly signal: { readonly aborted: boolean };
  readonly progress: (received: number, total: number) => void;
  resolve(bytes: Uint8Array<ArrayBuffer> | null): void;
  reject(error: unknown): void;
};

/** 頼まれた読みを、テストが答えるまで待たせるマシン。 */
class FakeFiles implements Files {
  readonly reads: Read[] = [];
  readonly lists: AbsolutePath[] = [];
  /** 一覧の答え。Promise なら、それが決まるまで答えない。 */
  names: readonly string[] | Error | Promise<readonly string[]> = [];
  #online: (() => void)[] = [];

  read(path: AbsolutePath, signal: { readonly aborted: boolean }, progress: Read["progress"]) {
    return new Promise<Uint8Array<ArrayBuffer> | null>((resolve, reject) => this.reads.push({ path, signal, progress, resolve, reject }));
  }

  async list(folder: AbsolutePath) {
    this.lists.push(folder);
    if (this.names instanceof Error) throw this.names;
    return this.names;
  }

  async entries(): Promise<FolderListing> {
    return { entries: [], limited: false };
  }

  async stamp(): Promise<string> {
    throw new Error("見ない");
  }

  whenOnline(then: () => void) {
    this.#online.push(then);
    return () => void (this.#online = this.#online.filter((each) => each !== then));
  }

  /** マシンとつながった。 */
  connect(): void {
    const waiting = this.#online;
    this.#online = [];
    for (const then of waiting) then();
  }

  get last(): Read {
    const read = this.reads.at(-1);
    if (!read) throw new Error("まだ読んでいない");
    return read;
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const bytes = (length: number) => new Uint8Array(length).fill(7);
const encode = (text: string) => {
  const raw = new TextEncoder().encode(text);
  const out = new Uint8Array(raw.length);
  out.set(raw);
  return out;
};
/** 中身の先頭で PNG と見分けられる、`length` バイトの画像（8 バイト以上）。 */
const png = (length: number) => {
  const out = bytes(length);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return out;
};
/** 中身の先頭で HEIC と見分けられる画像。このブラウザでは描けない。 */
const heic = () => {
  const out = bytes(3000);
  out.set(encode("\0\0\0\x18ftypheic"));
  return out;
};

describe("ファイルを読む", () => {
  let files: FakeFiles;
  let closed: string[];
  const load = () => new FileLoad(files, path("/home/me/a.png"), (read) => `value-${read.length}`, (value) => void closed.push(value));

  beforeEach(() => {
    files = new FakeFiles();
    closed = [];
  });

  test("見せ始めたときに 1 度だけ読み、進み具合を伝え、読んだら使う形にする", async () => {
    const file = load();
    expect(files.reads).toHaveLength(0);
    file.start();
    file.start();
    expect(files.reads).toHaveLength(1);
    files.last.progress(0, 300);
    files.last.progress(100, 300);
    expect(file.state.get()).toEqual({ kind: "reading", received: 100, total: 300 });
    files.last.resolve(bytes(300));
    await settle();
    expect(file.state.get()).toEqual({ kind: "read", value: "value-300", bytes: 300 });
  });

  test("やめると、続きを読まず、遅れて届いたものも使わない。もう一度読むと、初めから読む", async () => {
    const file = load();
    file.start();
    const first = files.last;
    file.stop();
    expect([file.state.get(), first.signal.aborted]).toEqual([{ kind: "stopped" }, true]);
    first.progress(50, 300);
    first.resolve(bytes(300));
    await settle();
    expect(file.state.get()).toEqual({ kind: "stopped" });
    file.retry();
    expect([files.reads.length, file.state.get()]).toEqual([2, { kind: "reading", received: 0, total: null }]);
  });

  test("読めないわけを伝える。わけのわからない失敗は failed", async () => {
    const file = load();
    file.start();
    files.last.reject(new FileError("tooBig"));
    await settle();
    expect(file.state.get()).toEqual({ kind: "failed", problem: "tooBig" });
    file.retry();
    files.last.reject(new Error("壊れた答え"));
    await settle();
    expect(file.state.get()).toEqual({ kind: "failed", problem: "failed" });
  });

  test("マシンとの接続が切れて読めなかったら、つながったときに読み直す。捨てたら読み直さない", async () => {
    const file = load();
    file.start();
    files.last.reject(new DisconnectedError("切れた"));
    await settle();
    expect(file.state.get()).toEqual({ kind: "failed", problem: "offline" });
    files.connect();
    expect(files.reads).toHaveLength(2);
    files.last.reject(new DisconnectedError("また切れた"));
    await settle();
    file.dispose();
    files.connect();
    expect(files.reads).toHaveLength(2);
  });

  test("捨てたり読み直したりすると、前に読んだものを捨てる", async () => {
    const file = load();
    file.start();
    files.last.resolve(bytes(10));
    await settle();
    file.retry();
    expect(closed).toEqual(["value-10"]);
    files.last.resolve(bytes(20));
    await settle();
    file.dispose();
    expect(closed).toEqual(["value-10", "value-20"]);
  });
});

describe("画像", () => {
  let files: FakeFiles;
  let made: Blob[];
  let revoked: string[];

  beforeEach(() => {
    files = new FakeFiles();
    made = [];
    revoked = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      made.push(blob as Blob);
      return `blob:${made.length}`;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => void revoked.push(url));
  });
  afterEach(() => vi.restoreAllMocks());

  async function opened(file = "/home/me/shots/b.png", content: Uint8Array<ArrayBuffer> = png(1000)) {
    const viewer = new ImageViewer(files, path(file));
    viewer.open();
    files.last.resolve(content);
    await settle();
    return viewer;
  }

  test("読んだ画像を、中身の種類の blob にする。名前の拡張子では決めない", async () => {
    // 名前は .bin でも、中身が PNG なら image/png。.png と名乗っても、中身が JPEG なら image/jpeg。
    await opened("/home/me/shots/plan.bin", png(1000));
    await opened("/home/me/shots/b.png", (() => {
      const jpeg = bytes(1000);
      jpeg.set([0xff, 0xd8, 0xff, 0xe0]);
      return jpeg;
    })());
    expect(made.map(({ type, size }) => [type, size])).toEqual([
      ["image/png", 1000],
      ["image/jpeg", 1000],
    ]);
  });

  test.each([
    ["拡張子のない HTML", "/home/me/shots/page", encode("<!DOCTYPE html>\n<html><body>hi</body></html>\n")],
    [".png と名乗る HTML", "/home/me/shots/page.png", encode("<html><script>window.pwned = 1</script></html>")],
    [".svg と名乗る HTML", "/home/me/shots/page.svg", encode("<!DOCTYPE html>\n<html><body>hi</body></html>\n")],
    ["ただの文字", "/home/me/shots/notes.png", encode("ただのメモ\n")],
    ["空のファイル", "/home/me/shots/empty.png", bytes(0)],
  ])("%s は、blob にせず notImage で断る", async (_, file, content) => {
    const viewer = await opened(file, content);
    expect(viewer.state.get().load).toEqual({ kind: "failed", problem: "notImage" });
    expect(made).toEqual([]);
  });

  test("同じフォルダの画像を、数を数として名前の順に並べる。画像でないものと . で始まるものは入らない", async () => {
    files.names = ["shot-10.png", "notes.md", "shot-2.JPG", ".shot-1.png", "b.png", "Shot-1.webp", "movie.mp4"];
    const viewer = await opened();
    expect(files.lists).toEqual(["/home/me/shots"]);
    expect(viewer.state.get().siblings).toEqual([
      "/home/me/shots/b.png",
      "/home/me/shots/Shot-1.webp",
      "/home/me/shots/shot-2.JPG",
      "/home/me/shots/shot-10.png",
    ]);
  });

  test("アプリで開いたのが . で始まる名前や画像でない拡張子でも、一覧に入れて、そこから前後に移る", async () => {
    files.names = ["a.png", ".b.dat", "c.png"];
    const viewer = await opened("/home/me/shots/.b.dat");
    expect(viewer.state.get().siblings.map((each) => each.split("/").at(-1))).toEqual([".b.dat", "a.png", "c.png"]);
  });

  test("前後に移ると、前の画像を捨て、収める倍率に戻して読む。端まで行くと、反対の端に回る", async () => {
    files.names = ["a.png", "b.png", "c.png"];
    const viewer = await opened();
    viewer.drawn({ width: 800, height: 600 });
    viewer.zoomTo(2);
    viewer.step(1);
    expect(viewer.state.get()).toMatchObject({ path: "/home/me/shots/c.png", natural: null, zoom: null, load: { kind: "reading" } });
    expect([revoked, files.last.path]).toEqual([["blob:1"], "/home/me/shots/c.png"]);
    files.last.resolve(png(16));
    await settle();
    viewer.step(1);
    expect(viewer.state.get().path).toBe("/home/me/shots/a.png");
    viewer.step(-1);
    expect(viewer.state.get().path).toBe("/home/me/shots/c.png");
    // 読みかけのものは、届いても使わない。
    expect(files.reads.at(-2)?.signal.aborted).toBe(true);
  });

  test.each(["/home/me/shots/", "/"])("末尾が / の %s は、そのフォルダの中を前後の画像にしない", async (file) => {
    files.names = ["a.png", "b.png"];
    const viewer = new ImageViewer(files, path(file));
    viewer.open();
    files.last.reject(new FileError("folder"));
    await settle();
    viewer.retry();
    await settle();
    expect([files.lists, viewer.state.get().siblings]).toEqual([[], [file]]);
  });

  test("一覧が読めなければ、今の画像だけで、前後には移らない", async () => {
    files.names = new FileError("missing");
    const viewer = await opened();
    viewer.step(1);
    expect([viewer.state.get().siblings, files.reads.length]).toEqual([["/home/me/shots/b.png"], 1]);
  });

  test("切れている間に開いた画像は、つながって読めたら、前後の画像の一覧も読み直す", async () => {
    files.names = new DisconnectedError("切れた");
    const viewer = new ImageViewer(files, path("/home/me/shots/b.png"));
    viewer.open();
    files.last.reject(new DisconnectedError("切れた"));
    await settle();
    files.names = ["a.png", "b.png", "c.png"];
    files.connect();
    files.last.resolve(png(10));
    await settle();
    expect(viewer.state.get().siblings).toEqual(["/home/me/shots/a.png", "/home/me/shots/b.png", "/home/me/shots/c.png"]);
  });

  test("一覧を読んでいる間は、読み直しても、次の一覧を頼まない", async () => {
    let answer = (_: readonly string[]) => {};
    files.names = new Promise((resolve) => (answer = resolve));
    const viewer = new ImageViewer(files, path("/home/me/shots/b.png"));
    viewer.open();
    files.last.reject(new FileError("failed"));
    await settle();
    viewer.retry();
    viewer.retry();
    expect(files.lists).toHaveLength(1);
    answer(["a.png", "b.png"]);
    await settle();
    expect(viewer.state.get().siblings).toEqual(["/home/me/shots/a.png", "/home/me/shots/b.png"]);
  });

  test("収める倍率は、余白を残して置く場所に入る大きさで、等倍より大きくしない", async () => {
    const viewer = await opened();
    expect(scaleOf(viewer.state.get())).toBeNull();
    viewer.drawn({ width: 1000, height: 500 });
    viewer.measure({ width: 432, height: 1000 });
    expect(scaleOf(viewer.state.get())).toBe(0.4);
    viewer.measure({ width: 2000, height: 2000 });
    expect(scaleOf(viewer.state.get())).toBe(1);
    expect(fitScale({ width: 10, height: 10 }, { width: 0, height: 0 })).toBe(1);
  });

  test("拡大と縮小は、今の倍率に掛ける。5% から 1600% まで。収めるに戻せる", async () => {
    const viewer = await opened();
    viewer.drawn({ width: 1000, height: 500 });
    viewer.measure({ width: 432, height: 1000 });
    viewer.zoomBy(1.25);
    expect(viewer.state.get().zoom).toBeCloseTo(0.5);
    for (let i = 0; i < 30; i++) viewer.zoomBy(1.25);
    expect(viewer.state.get().zoom).toBe(16);
    viewer.zoomTo(0.001);
    expect(viewer.state.get().zoom).toBe(0.05);
    viewer.zoomTo(null);
    expect(scaleOf(viewer.state.get())).toBe(0.4);
  });

  test("このブラウザで描けない画像は、倍率を決めない", async () => {
    const viewer = await opened("/home/me/shots/photo.heic", heic());
    viewer.broken();
    viewer.measure({ width: 400, height: 300 });
    viewer.zoomBy(2);
    expect([viewer.state.get().natural, viewer.state.get().zoom]).toEqual(["broken", null]);
  });

  test("捨てると、読んだ画像も捨てる", async () => {
    const viewer = await opened();
    viewer.dispose();
    expect(revoked).toEqual(["blob:1"]);
  });
});

test("拡大しても、押さえた点の下には、画像の同じ点が来る", () => {
  // 1000x500 の画像を、400x300 の場所に収めている（0.368 倍）。真ん中を押さえて等倍にすると、画像の真ん中が真ん中に来る。
  const natural = { width: 1000, height: 500 };
  const box = { width: 400, height: 300 };
  expect(keepPoint(natural, box, 0.368, 1, { x: 0, y: 0 }, { x: 200, y: 150 })).toEqual({ x: 316, y: 116 });
  // 右の端を押さえて縮めると、その点は左に寄りきれないので、いちばん左までにする。
  expect(keepPoint(natural, box, 1, 0.5, { x: 0, y: 0 }, { x: 400, y: 0 }).x).toBe(0);
});
