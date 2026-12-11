import type { PDFPageProxy, RenderTask } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import type { Size } from "./image-viewer.ts";

// pdf.js（同梱。版は package.json で固定）で PDF を開き、ページを canvas に描く。pdf.js は、PDF を開くときに初めて読む。
// iPhone の Safari が新しい JavaScript の機能をまだ持っていなくても動くように、足りない機能を補う legacy の版を使う。
// WebAssembly は使わない（PLAN の決めたことの 5）。JPEG 2000 と JBIG2 の画像は、pdf.js が WebAssembly の代わりに
// 用意した JavaScript で描く。CMap・標準のフォント・その JavaScript は、vite.config.ts が `pdfjs/<版>/` に置く。

type Engine = typeof import("pdfjs-dist/legacy/build/pdf.mjs");

/** 1 枚の canvas の画素の数の上限。iPhone の Safari は、これより大きい canvas を描かない。 */
export const MAX_CANVAS_PIXELS = 4096 * 4096;

export type OpenProblem =
  /** PDF として読めない。 */
  | "notPdf"
  | "password"
  /** pdf.js を読み込めなかった。 */
  | "noEngine";

export class PdfOpenError extends Error {
  override readonly name = "PdfOpenError";
  readonly problem: OpenProblem;

  constructor(problem: OpenProblem, message: string = problem) {
    super(message);
    this.problem = problem;
  }
}

/** 描いている途中の 1 ページ。 */
export type Drawing = {
  /** 描き終えた canvas。やめたら null。ページが壊れていて描けなければ、断る。 */
  readonly canvas: Promise<HTMLCanvasElement | null>;
  cancel(): void;
};

/** 描いている途中の、1 ページの文字の層。 */
export type TextDrawing = {
  /** 文字を透明に置いた要素。canvas の上に重ねると、文字を選べる。やめたら null。 */
  readonly layer: Promise<HTMLElement | null>;
  cancel(): void;
};

/** 開いた PDF。 */
export interface PdfDocument {
  /** ページごとの大きさ（pt）。ページの回転を入れたもの。 */
  readonly sizes: readonly Size[];
  /** `index` のページを、CSS の幅 `width` で、画素の細かさ `pixelRatio` で描く。 */
  draw(index: number, width: number, pixelRatio: number): Drawing;
  /** `index` のページの文字を、CSS の幅 `width` で置く。 */
  drawText(index: number, width: number): TextDrawing;
  /** 見えなくなったページの、描くために読んだものを捨てる。 */
  forget(index: number): void;
}

/** 開いている途中の PDF。`close` で、開くのをやめるか、開いたものを捨てる。 */
export type PdfOpening = { readonly document: Promise<PdfDocument>; close(): void };

let engine: Promise<Engine> | null = null;

/** pdf.js を読む。何度呼んでも 1 度だけ読む。読めなければ、次に呼んだときに読み直す。 */
export function loadEngine(): Promise<Engine> {
  engine ??= import("pdfjs-dist/legacy/build/pdf.mjs").then((pdfjs) => {
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    return pdfjs;
  });
  engine.catch(() => (engine = null));
  return engine;
}

/** PDF のバイト列を開く。バイト列は pdf.js の worker に渡すので、このあとは使えない。 */
export function openPdf(bytes: Uint8Array<ArrayBuffer>): PdfOpening {
  let closed = false;
  let close = () => {};
  const document = (async () => {
    const pdfjs = await loadEngine().catch((error: unknown) => {
      throw new PdfOpenError("noEngine", String(error));
    });
    if (closed) throw new PdfOpenError("notPdf", "closed");
    const data = `${import.meta.env.BASE_URL}pdfjs/${pdfjs.version}/`;
    const task = pdfjs.getDocument({
      data: bytes,
      cMapUrl: `${data}cmaps/`,
      standardFontDataUrl: `${data}standard_fonts/`,
      wasmUrl: `${data}wasm/`,
      useWasm: false,
      // PDF に入っていない標準のフォントは、同梱したものを worker が読む。システムのフォントを使うと、pdf.js は
      // 同梱したフォントを url() で読み、CSP の font-src に止められる。入っていない日本語のフォントは、
      // ブラウザの sans-serif などで描く。
      useSystemFonts: false,
      verbosity: pdfjs.VerbosityLevel.ERRORS,
    });
    close = () => void task.destroy();
    const proxy = await task.promise.catch((error: unknown) => {
      throw new PdfOpenError(error instanceof pdfjs.PasswordException ? "password" : "notPdf", String(error));
    });
    const pages = await Promise.all(Array.from({ length: proxy.numPages }, (_, index) => proxy.getPage(index + 1)));
    const sizes = pages.map((page) => {
      const { width, height } = page.getViewport({ scale: 1 });
      return { width, height };
    });
    return {
      sizes,
      draw: (index, width, pixelRatio) => draw(pdfjs, pages[index], width, pixelRatio),
      drawText: (index, width) => drawText(pdfjs, pages[index], width),
      forget: (index) => void pages[index]?.cleanup(),
    } satisfies PdfDocument;
  })();
  return {
    document,
    close() {
      closed = true;
      close();
    },
  };
}

function draw(pdfjs: Engine, page: PDFPageProxy | undefined, width: number, pixelRatio: number): Drawing {
  let task: RenderTask | null = null;
  let cancelled = false;
  const canvas = (async () => {
    if (!page) throw new Error("No such page");
    const viewport = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
    const ratio = Math.min(pixelRatio, Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)));
    const element = document.createElement("canvas");
    element.width = Math.max(1, Math.floor(viewport.width * ratio));
    element.height = Math.max(1, Math.floor(viewport.height * ratio));
    task = page.render({ canvas: element, viewport, transform: [ratio, 0, 0, ratio, 0, 0], background: "#ffffff" });
    await task.promise;
    return element;
  })().catch((error: unknown) => {
    if (cancelled || error instanceof pdfjs.RenderingCancelledException) return null;
    throw error;
  });
  return {
    canvas,
    cancel() {
      cancelled = true;
      task?.cancel();
    },
  };
}

/**
 * ページの文字を、pdf.js の TextLayer で透明な span に置く。pdf.js のビューアーと同じく、大きさは CSS の変数
 * `--total-scale-factor`（pt から CSS の px への倍率）で決まる。選んだ文字の色と置き方は style.css の `.textLayer`。
 */
function drawText(pdfjs: Engine, page: PDFPageProxy | undefined, width: number): TextDrawing {
  let task: InstanceType<Engine["TextLayer"]> | null = null;
  let cancelled = false;
  const layer = (async () => {
    if (!page) throw new Error("No such page");
    const viewport = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
    const element = document.createElement("div");
    element.className = "textLayer";
    element.style.setProperty("--total-scale-factor", String(viewport.scale * viewport.userUnit));
    task = new pdfjs.TextLayer({ textContentSource: page.streamTextContent({ includeMarkedContent: true }), container: element, viewport });
    await task.render();
    // pdf.js のビューアーと同じく、選んでいる間は、文字のない所でも選択が飛ばないように、下に受けを置く。
    const end = document.createElement("div");
    end.className = "endOfContent";
    element.append(end);
    return cancelled ? null : element;
  })().catch((error: unknown) => {
    if (cancelled) return null;
    throw error;
  });
  return {
    layer,
    cancel() {
      cancelled = true;
      task?.cancel();
    },
  };
}
