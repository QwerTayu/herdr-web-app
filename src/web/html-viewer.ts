import type { AbsolutePath } from "../protocol/index.ts";
import { FileLoad, type Files, type LoadState } from "./file-load.ts";
import { type Highlight, MAX_HIGHLIGHT_CHARS, MAX_PREVIEW_BYTES, type Preview, readPreview } from "./file-tree.ts";
import { Generation } from "./git-graph.ts";
import type { StyledSpan } from "./markdown-parse.ts";
import { type Readable, Store } from "./store.ts";

// HTML のファイルを、描いた見た目（Preview）と、色付きの文字（Source）で見せる。アプリには HTML の mod がないので、
// files の木と、端末に出たパスの「View here」から、このブラウザだけで開く。描くときは `html-frame.ts` が
// sandbox の iframe に入れる形にする。

export type HtmlMode = "preview" | "source";

export type HtmlState = {
  readonly path: AbsolutePath;
  readonly load: LoadState<Preview>;
  readonly mode: HtmlMode;
  /** Source の色付きのトークン。Source を初めて見せたときに付ける。付けられなければ null のまま。 */
  readonly lines: readonly (readonly StyledSpan[])[] | null;
};

const shikiHighlight: Highlight = async (code, lang) => (await import("./markdown-parse.ts")).highlightCodeTokens(code, lang);

/** HTML のファイル 1 つ。読むのは、見せ始めてから。 */
export class HtmlViewer {
  readonly kind = "html";
  readonly #load: FileLoad<Preview>;
  readonly #state: Store<HtmlState>;
  readonly #highlight: Highlight;
  readonly #colouring = new Generation();
  readonly #unwatch: () => void;

  constructor(files: Files, path: AbsolutePath, highlight: Highlight = shikiHighlight) {
    this.#highlight = highlight;
    this.#load = new FileLoad(files, path, (bytes) => readPreview(bytes, "html"), () => {}, MAX_PREVIEW_BYTES);
    this.#state = new Store<HtmlState>({ path, load: this.#load.state.get(), mode: "preview", lines: null });
    this.#unwatch = this.#load.state.subscribe((load) => {
      this.#set({ load, lines: null });
      this.#colourIfShown();
    });
  }

  get state(): Readable<HtmlState> {
    return this.#state;
  }

  /** 見せ始めた。何度呼んでもよい。 */
  open(): void {
    this.#load.start();
  }

  /** 描いた見た目か、文字か。 */
  show(mode: HtmlMode): void {
    if (this.#state.get().mode === mode) return;
    this.#set({ mode });
    this.#colourIfShown();
  }

  retry(): void {
    this.#load.retry();
  }

  stop(): void {
    this.#load.stop();
  }

  dispose(): void {
    this.#colouring.cancel();
    this.#unwatch();
    this.#load.dispose();
  }

  /** Source を見せていて、読めていて、まだ色がなければ付ける。長すぎる本文には付けない。 */
  #colourIfShown(): void {
    const { mode, load, lines } = this.#state.get();
    if (mode !== "source" || load.kind !== "read" || lines !== null) return;
    if (load.value.text.length > MAX_HIGHLIGHT_CHARS) return;
    const at = this.#colouring.next();
    void this.#highlight(load.value.text, "html")
      .catch(() => null)
      .then((coloured) => {
        if (!coloured || !this.#colouring.isCurrent(at) || this.#state.get().load !== load) return;
        this.#set({ lines: coloured });
      });
  }

  #set(change: Partial<HtmlState>): void {
    this.#state.set({ ...this.#state.get(), ...change });
  }
}
