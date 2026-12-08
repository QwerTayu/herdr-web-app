import { type AbsolutePath, DisconnectedError, FileError, type HttpUrl } from "../protocol/index.ts";
import { FileLoad, type LoadProblem, type LoadState, type ViewerFiles } from "./file-load.ts";
import { imageBlobOf } from "./image-bytes.ts";
import type { AssetState } from "./markdown-dom.ts";
import { type Readable, Store } from "./store.ts";

// Herdr アプリの md-preview と同じに、Markdown のファイル 1 つを見せる。
// 見えている間だけ 5 秒ごとに大きさと書き換えた時刻を確かめ、変わっていたら今の表示を保ったまま読み直す。
// 相対パスの画像は同じマシンから読み、ネットの画像は人が押したときだけマシンが curl で取る。

export const WATCH_MS = 5_000;
/** 本文として読む大きさの上限。画像や PDF より小さく区切る。描くのは、1 本の本線でまとめて行うため。 */
export const MAX_MARKDOWN_BYTES = 4 * 1024 * 1024;
/** 本文の中のローカルの画像を、一度に読む枚数。残りは順に読む。 */
const MAX_IMAGE_READS = 4;

export type MarpMode = "slides" | "scroll";

export type MarkdownState = {
  readonly path: AbsolutePath;
  /** 読み終えたら、UTF-8 の Markdown 全文。 */
  readonly load: LoadState<string>;
  /** 相対パスの画像の読み込み状態。 */
  readonly localImages: ReadonlyMap<AbsolutePath, AssetState>;
  /** ネットの画像の読み込み状態。人が押したものだけ入る。 */
  readonly remoteImages: ReadonlyMap<HttpUrl, AssetState>;
  /** Marp のスライド枚数。ふつうの Markdown では 0。 */
  readonly slideCount: number;
  /** いま見ている Marp スライド（0 始まり）。 */
  readonly slide: number;
  /** Marp の見せ方。1 枚ずつか、縦に並べてスクロール。 */
  readonly marpMode: MarpMode;
  /** 縦スクロール中に、ボタンやキーで指定したスライドへ移る合図。 */
  readonly slideJump: { readonly slide: number } | null;
};

export class MarkdownViewer {
  readonly kind = "markdown";
  readonly #files: ViewerFiles;
  readonly #path: AbsolutePath;
  readonly #load: FileLoad<string>;
  readonly #state: Store<MarkdownState>;
  readonly #unwatchLoad: () => void;
  #stamp: string | null = null;
  #stampRequested = false;
  /** 読み始めるのを待っているローカルの画像と、いま読んでいる数。 */
  readonly #waiting: AbsolutePath[] = [];
  #reading = 0;
  #checking = false;
  #watchers = 0;
  #timer: ReturnType<typeof setInterval> | null = null;
  #reloadSignal = { aborted: false };
  #localSignal = { aborted: false };
  readonly #onlineStops = new Set<() => void>();
  #disposed = false;

  constructor(files: ViewerFiles, path: AbsolutePath) {
    this.#files = files;
    this.#path = path;
    this.#load = new FileLoad(files, path, decodeUtf8, () => {}, MAX_MARKDOWN_BYTES);
    this.#state = new Store<MarkdownState>({
      path,
      load: this.#load.state.get(),
      localImages: new Map(),
      remoteImages: new Map(),
      slideCount: 0,
      slide: 0,
      marpMode: "slides",
      slideJump: null,
    });
    this.#unwatchLoad = this.#load.state.subscribe((load) => {
      this.#set(load.kind === "read" ? { load, localImages: this.#dropLocalImages() } : { load });
    });
  }

  get state(): Readable<MarkdownState> {
    return this.#state;
  }

  /** 見せ始めた。何度呼んでもよい。 */
  open(): void {
    if (this.#disposed) return;
    if (!this.#stampRequested) {
      this.#stampRequested = true;
      void this.#primeStamp();
    }
    this.#load.start();
  }

  /** 見えている間だけ、5 秒ごとにファイルの更新を確かめる。返した関数で止める。 */
  watch(): () => void {
    if (this.#disposed) return () => {};
    this.#watchers++;
    if (this.#watchers === 1) {
      if (this.#state.get().load.kind === "read") void this.#checkChanged();
      this.#timer = setInterval(() => void this.#checkChanged(), WATCH_MS);
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (--this.#watchers <= 0 && this.#timer !== null) {
        clearInterval(this.#timer);
        this.#timer = null;
      }
    };
  }

  /** 本文に出てきた相対パスの画像を、同じマシンから読む。一度に読むのは MAX_IMAGE_READS 枚までで、残りは順に。 */
  requestLocalImage(imagePath: AbsolutePath): void {
    if (this.#disposed || this.#state.get().localImages.has(imagePath)) return;
    this.#setLocalImage(imagePath, { kind: "reading" });
    this.#waiting.push(imagePath);
    this.#pump();
  }

  /** 空いている分だけ、順番を待っている画像を読み始める。 */
  #pump(): void {
    while (this.#reading < MAX_IMAGE_READS) {
      const next = this.#waiting.shift();
      if (next === undefined) return;
      this.#reading++;
      void this.#readLocalImage(next).finally(() => {
        this.#reading--;
        this.#pump();
      });
    }
  }

  #readLocalImage(imagePath: AbsolutePath): Promise<void> {
    const signal = this.#localSignal;
    return this.#files
      .read(imagePath, signal, () => {})
      .then(async (bytes) => {
        if (this.#disposed || signal.aborted || !bytes) return;
        const url = URL.createObjectURL(await imageBlobOf(bytes));
        if (this.#disposed || signal.aborted) {
          URL.revokeObjectURL(url);
          return;
        }
        this.#setLocalImage(imagePath, { kind: "read", url });
      })
      .catch((error: unknown) => {
        if (this.#disposed || signal.aborted) return;
        const problem = toLoadProblem(error);
        this.#setLocalImage(imagePath, { kind: "failed", problem });
        if (problem === "offline") {
          const stop = this.#files.whenOnline(() => {
            this.#onlineStops.delete(stop);
            if (this.#disposed || signal.aborted) return;
            const next = new Map(this.#state.get().localImages);
            next.delete(imagePath);
            this.#set({ localImages: next });
            this.requestLocalImage(imagePath);
          });
          this.#onlineStops.add(stop);
        }
      });
  }

  /** 人がネットの画像の枠を押した。マシンが `curl` で取って blob にする。 */
  loadRemoteImage(remoteUrl: HttpUrl): void {
    if (this.#disposed) return;
    const current = this.#state.get().remoteImages.get(remoteUrl);
    if (current?.kind === "reading" || current?.kind === "read") return;
    this.#setRemoteImage(remoteUrl, { kind: "reading" });
    void this.#files
      .fetchRemote(remoteUrl)
      .then(async (bytes) => {
        const url = URL.createObjectURL(await imageBlobOf(bytes));
        if (this.#disposed) {
          URL.revokeObjectURL(url);
          return;
        }
        this.#setRemoteImage(remoteUrl, { kind: "read", url });
      })
      .catch((error: unknown) => {
        if (this.#disposed) return;
        this.#setRemoteImage(remoteUrl, { kind: "failed", problem: toLoadProblem(error) });
      });
  }

  /** Marp のスライド枚数を反映する。ふつうの Markdown のときは 0。 */
  setSlides(count: number): void {
    if (this.#disposed) return;
    const safeCount = Math.max(0, Math.floor(count));
    const current = this.#state.get();
    const nextSlide = safeCount === 0 ? 0 : Math.min(current.slide, safeCount - 1);
    if (current.slideCount === safeCount && current.slide === nextSlide) return;
    this.#set({ slideCount: safeCount, slide: nextSlide });
  }

  /** 前後のスライドへ移る。 */
  stepSlide(delta: number): void {
    this.goSlide(this.#state.get().slide + delta);
  }

  /** 指定したスライド（0 始まり）へ移る。 */
  goSlide(index: number): void {
    if (this.#disposed) return;
    const current = this.#state.get();
    if (current.slideCount <= 0) return;
    const next = Math.max(0, Math.min(current.slideCount - 1, Math.floor(index)));
    this.#set({
      slide: next,
      slideJump: current.marpMode === "scroll" ? { slide: next } : current.slideJump,
    });
  }

  /** 縦スクロールで見えているスライドを現在地にする（スクロールし直さない）。 */
  atSlide(index: number): void {
    if (this.#disposed) return;
    const current = this.#state.get();
    if (current.slideCount <= 0) return;
    const next = Math.max(0, Math.min(current.slideCount - 1, Math.floor(index)));
    if (next === current.slide) return;
    this.#set({ slide: next });
  }

  /** Marp の見せ方を、1 枚ずつ（slides）と縦に並べる（scroll）で切り替える。 */
  setMarpMode(mode: MarpMode): void {
    if (this.#disposed) return;
    const current = this.#state.get();
    if (current.marpMode === mode) return;
    this.#set({
      marpMode: mode,
      slideJump: mode === "scroll" ? { slide: current.slide } : null,
    });
  }

  retry(): void {
    if (this.#disposed) return;
    this.#reloadSignal.aborted = true;
    this.#stamp = null;
    this.#stampRequested = true;
    void this.#primeStamp();
    this.#load.retry();
  }

  stop(): void {
    this.#reloadSignal.aborted = true;
    this.#load.stop();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    this.#reloadSignal.aborted = true;
    this.#unwatchLoad();
    this.#load.dispose();
    this.#dropLocalImages();
    for (const asset of this.#state.get().remoteImages.values()) {
      if (asset.kind === "read") URL.revokeObjectURL(asset.url);
    }
  }

  async #primeStamp(): Promise<void> {
    const stamp = await this.#files.stamp(this.#path).catch(() => null);
    if (!this.#disposed && stamp !== null && this.#stamp === null) {
      this.#stamp = stamp;
    }
  }

  async #checkChanged(): Promise<void> {
    if (this.#disposed || this.#checking) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const current = this.#state.get();
    if (current.load.kind !== "read") return;
    this.#checking = true;
    try {
      const nextStamp = await this.#files.stamp(this.#path);
      if (this.#disposed) return;
      if (this.#stamp === null) {
        this.#stamp = nextStamp;
        // 指紋は、STAT が出す「大きさ inode 時刻」を空白で区切ったもの。
        const sizePart = Number(nextStamp.split(/\s+/, 1)[0]);
        if (Number.isSafeInteger(sizePart) && sizePart === current.load.bytes) return;
      } else if (nextStamp === this.#stamp) {
        return;
      }

      this.#reloadSignal.aborted = true;
      const signal = { aborted: false };
      this.#reloadSignal = signal;
      const bytes = await this.#files.read(this.#path, signal, () => {}, MAX_MARKDOWN_BYTES);
      if (this.#disposed || signal.aborted || !bytes) return;
      const text = decodeUtf8(bytes);
      this.#stamp = nextStamp;
      // touch や同じ中身での上書き保存では、指紋だけが変わる。本文が同じなら、画面は作り直されないので、
      // ここで画像を捨てると「画像を読んでいます」のまま戻らなくなる。何も変えずに終える。
      const shown = this.#state.get().load;
      if (shown.kind === "read" && shown.value === text) return;
      this.#set({
        load: { kind: "read", value: text, bytes: bytes.length },
        localImages: this.#dropLocalImages(),
      });
    } catch {
      // 保存の途中や一時的な切断では、今見えている本文を消さず、次の見直しで確かめる。
    } finally {
      this.#checking = false;
    }
  }

  /**
   * 読み込み済みのローカルの画像を捨て、入れ替える空の Map を返す。解放した blob の URL が state に
   * 残らないように、捨てることと入れ替えることを 1 つにしている。
   */
  #dropLocalImages(): Map<AbsolutePath, AssetState> {
    this.#waiting.length = 0;
    this.#localSignal.aborted = true;
    this.#localSignal = { aborted: false };
    for (const stop of this.#onlineStops) stop();
    this.#onlineStops.clear();
    for (const asset of this.#state.get().localImages.values()) {
      if (asset.kind === "read") URL.revokeObjectURL(asset.url);
    }
    return new Map();
  }

  #setLocalImage(path: AbsolutePath, state: AssetState): void {
    const next = new Map(this.#state.get().localImages);
    const before = next.get(path);
    if (before?.kind === "read" && (state.kind !== "read" || before.url !== state.url)) {
      URL.revokeObjectURL(before.url);
    }
    next.set(path, state);
    this.#set({ localImages: next });
  }

  #setRemoteImage(url: HttpUrl, state: AssetState): void {
    const next = new Map(this.#state.get().remoteImages);
    const before = next.get(url);
    if (before?.kind === "read" && (state.kind !== "read" || before.url !== state.url)) {
      URL.revokeObjectURL(before.url);
    }
    next.set(url, state);
    this.#set({ remoteImages: next });
  }

  #set(change: Partial<MarkdownState>): void {
    this.#state.set({ ...this.#state.get(), ...change });
  }
}

function decodeUtf8(bytes: Uint8Array<ArrayBuffer>): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new FileError("notText");
  }
}

function toLoadProblem(error: unknown): LoadProblem {
  return error instanceof FileError ? error.problem : error instanceof DisconnectedError ? "offline" : "failed";
}
