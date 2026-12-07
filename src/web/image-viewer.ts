import { type AbsolutePath, fileName, inFolder, parentFolder } from "../protocol/index.ts";
import { FileLoad, type Files, type LoadState } from "./file-load.ts";
import { type Readable, Store } from "./store.ts";

// Herdr アプリの image-view と同じに見せる。収める・1:1・拡大と縮小、同じフォルダの前後の画像。
// 倍率と前後の決め方は、アプリの mod（~/.config/herdr-app/mods/image-view/main.js）に合わせた。

/** アプリが画像として開く拡張子と、そこから決める種類。SVG は、種類がないと描かれない。 */
const TYPES: ReadonlyMap<string, string> = new Map([
  ["svg", "image/svg+xml"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["avif", "image/avif"],
  ["bmp", "image/bmp"],
  ["ico", "image/x-icon"],
  ["tif", "image/tiff"],
  ["tiff", "image/tiff"],
  ["heic", "image/heic"],
  ["heif", "image/heif"],
]);
/** 画像のまわりの余白。 */
export const PAD = 16;
export const ZOOM_STEP = 1.25;
const ZOOM_MIN = 0.05;
const ZOOM_MAX = 16;
const NAMES = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export type Size = { readonly width: number; readonly height: number };
export type Point = { readonly x: number; readonly y: number };

export type ImageState = {
  /** 今見ている画像。前後に移ると、アプリで開いたものと違うことがある。 */
  readonly path: AbsolutePath;
  /** 同じフォルダの画像を、名前の順に。今の画像も入る。まだ読めていなければ、今の画像だけ。 */
  readonly siblings: readonly AbsolutePath[];
  /** 読み終えたら、画像の blob の URL。 */
  readonly load: LoadState<string>;
  /** 描けた画像の大きさ。描く前は null。このブラウザで描けなければ "broken"。 */
  readonly natural: Size | "broken" | null;
  /** 倍率。null は、置く場所に収める（等倍より大きくはしない）。 */
  readonly zoom: number | null;
  /** 画像を置く場所の大きさ。測る前は null。 */
  readonly box: Size | null;
};

/** image-view の場所 1 つ。読むのは、見せ始めてから。 */
export class ImageViewer {
  readonly kind = "image";
  readonly #files: Files;
  readonly #state: Store<ImageState>;
  #load: FileLoad<string>;
  #unwatch: () => void;
  /** 一覧を読んでいるか、読めた。読んでいる間は次を頼まない。読めなければ false に戻し、画像が読めたときか、読み直すときに読む。 */
  #listed = false;

  constructor(files: Files, path: AbsolutePath) {
    this.#files = files;
    this.#load = this.#loadOf(path);
    this.#state = new Store<ImageState>({ path, siblings: [path], load: this.#load.state.get(), natural: null, zoom: null, box: null });
    this.#unwatch = this.#watch(this.#load);
  }

  get state(): Readable<ImageState> {
    return this.#state;
  }

  /** 見せ始めた。何度呼んでもよい。 */
  open(): void {
    this.#load.start();
    this.#listOnce();
  }

  /** 名前の順で前（-1）か次（1）の画像。端まで行ったら、反対の端に回る。 */
  step(delta: number): void {
    const { path, siblings } = this.#state.get();
    const at = siblings.indexOf(path);
    const next = siblings[at < 0 ? 0 : (at + delta + siblings.length) % siblings.length];
    if (!next || next === path) return;
    this.#unwatch();
    this.#load.dispose();
    this.#load = this.#loadOf(next);
    this.#unwatch = this.#watch(this.#load);
    this.#set({ path: next, natural: null, zoom: null });
    this.#load.start();
  }

  /** 今の倍率に `factor` を掛ける。 */
  zoomBy(factor: number): void {
    const scale = scaleOf(this.#state.get());
    if (scale !== null) this.zoomTo(scale * factor);
  }

  /** null なら収める。 */
  zoomTo(scale: number | null): void {
    this.#set({ zoom: scale === null ? null : Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, scale)) });
  }

  /** 画像を置く場所の大きさが決まった。 */
  measure(box: Size): void {
    const before = this.#state.get().box;
    if (before?.width !== box.width || before.height !== box.height) this.#set({ box });
  }

  /** 画像を描けた。 */
  drawn(natural: Size): void {
    this.#set({ natural });
  }

  /** このブラウザでは描けない形だった。 */
  broken(): void {
    this.#set({ natural: "broken" });
  }

  retry(): void {
    this.#load.retry();
    this.#listOnce();
  }

  stop(): void {
    this.#load.stop();
  }

  dispose(): void {
    this.#unwatch();
    this.#load.dispose();
  }

  #loadOf(path: AbsolutePath): FileLoad<string> {
    const type = TYPES.get(extensionOf(fileName(path))) ?? "";
    return new FileLoad(
      this.#files,
      path,
      (bytes) => URL.createObjectURL(new Blob([bytes], { type })),
      (url) => URL.revokeObjectURL(url),
    );
  }

  #watch(load: FileLoad<string>): () => void {
    return load.state.subscribe((state) => {
      this.#set({ load: state });
      // 切れていて一覧を読めなかったものは、つながって画像が読めたときに読む。
      if (state.kind === "read") this.#listOnce();
    });
  }

  #listOnce(): void {
    if (this.#listed) return;
    this.#listed = true;
    void this.#list();
  }

  /** 前後に移るための一覧。読めなければ、今の画像だけのまま。 */
  async #list(): Promise<void> {
    // 末尾が / のパスは、ファイルの名前を持たない（読めば、フォルダかないと出る）。そのフォルダの中を前後にしない。
    if (!fileName(this.#state.get().path)) return;
    const folder = parentFolder(this.#state.get().path);
    const names = await this.#files.list(folder).catch(() => null);
    if (!names) {
      this.#listed = false;
      return;
    }
    const { path } = this.#state.get();
    if (parentFolder(path) !== folder) return;
    const current = fileName(path);
    const images = names.filter((name) => name === current || (!name.startsWith(".") && TYPES.has(extensionOf(name))));
    if (!images.includes(current)) images.push(current);
    const siblings = images.toSorted(NAMES.compare).flatMap((name) => inFolder(folder, name) ?? []);
    this.#set({ siblings });
  }

  #set(change: Partial<ImageState>): void {
    this.#state.set({ ...this.#state.get(), ...change });
  }
}

/** 名前の先頭でない、最後の `.` のあとを、小文字で。なければ空。`.svg` という名前は、拡張子を持たない。 */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** 今の倍率。描く前か、置く場所を測る前なら null。 */
export function scaleOf({ natural, zoom, box }: ImageState): number | null {
  if (zoom !== null) return zoom;
  return natural && natural !== "broken" && box ? fitScale(natural, box) : null;
}

/** 置く場所に、余白を残して収まる倍率。等倍より大きくはしない。 */
export function fitScale(natural: Size, box: Size): number {
  const width = Math.max(40, box.width - PAD * 2);
  const height = Math.max(40, box.height - PAD * 2);
  return Math.min(1, width / natural.width, height / natural.height);
}

/** 画像と余白が入る広さ。置く場所より小さければ、置く場所の広さにして、真ん中に置く。 */
export function canvasOf(image: Size, box: Size): Size {
  return { width: Math.max(image.width + PAD * 2, box.width), height: Math.max(image.height + PAD * 2, box.height) };
}

/**
 * 倍率を `before` から `after` に変えても、置く場所の `at` の下に、画像の同じ点が来るスクロールの位置。
 * `at` は、置く場所の左上から測る。
 */
export function keepPoint(natural: Size, box: Size, before: number, after: number, scroll: Point, at: Point): Point {
  const along = (axis: "width" | "height", from: number, point: number) => {
    const offset = (scale: number) => {
      const image = sized(natural, scale);
      return (canvasOf(image, box)[axis] - image[axis]) / 2;
    };
    const onImage = (from + point - offset(before)) / before;
    return Math.max(0, onImage * after + offset(after) - point);
  };
  return { x: along("width", scroll.x, at.x), y: along("height", scroll.y, at.y) };
}

/** 倍率を掛けた大きさ。 */
export function sized({ width, height }: Size, scale: number): Size {
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}
