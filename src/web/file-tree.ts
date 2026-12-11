import {
  type AbsolutePath,
  DisconnectedError,
  FileError,
  type FilePlace,
  type FolderListing,
  inFolder,
  type Mark,
  type Viewer,
} from "../protocol/index.ts";
import { FileLoad, type LoadProblem, type LoadState, type ViewerFiles } from "./file-load.ts";
import { type ChangesSource, Generation, RefreshLoop } from "./git-graph.ts";
import { HtmlViewer } from "./html-viewer.ts";
import { ImageViewer } from "./image-viewer.ts";
import type { StyledSpan } from "./markdown-parse.ts";
import { MarkdownViewer } from "./markdown-viewer.ts";
import { viewerKindForPath } from "./open-choice.ts";
import { PdfViewer } from "./pdf-viewer.ts";
import { type Readable, Store } from "./store.ts";
import type { SharedWorkHead } from "./work-status.ts";

// Herdr アプリの files と同じに、space のフォルダの木を出す。開いたフォルダだけを読み、
// ファイルを押すと、このブラウザだけの小窓（open-choice）で開く。ファイルもフォルダも書き換えない。

/** 木に出す行の数の上限。アプリの files と同じ。 */
export const MAX_TREE_ROWS = 5_000;
/** これより深いフォルダは、開いても中を出さない。アプリの files と同じ。 */
export const MAX_TREE_DEPTH = 40;
/** プレビューで読むファイルの大きさ。アプリの mod の `readTextFile` と同じ。 */
export const MAX_PREVIEW_BYTES = 1024 * 1024;
/** プレビューの本文を切る長さ。アプリの files と同じ。 */
export const MAX_PREVIEW_CHARS = 400_000;
/** これより長い本文は、色を付けない。長いファイルで画面が固まらないようにする。 */
export const MAX_HIGHLIGHT_CHARS = 100_000;

/** 拡張子から色付けの言語を決める、アプリの files と同じ読み替え。 */
const LANGS: Readonly<Record<string, string>> = {
  ts: "js",
  tsx: "js",
  mts: "js",
  cts: "js",
  jsx: "js",
  mjs: "js",
  toml: "yaml",
  jsonc: "json",
  svelte: "html",
  vue: "html",
};

/** ファイルの名前から、色付けの言語を決める。拡張子がなければ `txt`。 */
export function langOf(name: string): string {
  const ext = name.includes(".") ? (name.split(".").pop() ?? "") : "txt";
  return LANGS[ext] ?? ext;
}

/** 読み取りだけのプレビュー。 */
export type Preview = {
  /** `MAX_PREVIEW_CHARS` で切ったあとの本文。 */
  readonly text: string;
  /** 長すぎて切った。 */
  readonly cut: boolean;
  readonly lang: string;
};

/** ブラウザのビューアーで出せるファイル。 */
export type FileViewerModel = ImageViewer | PdfViewer | MarkdownViewer | HtmlViewer;

/** 見ているファイル。種類によって、文字で出すか、そのビューアーで出すかが変わる。 */
export type Previewing =
  /** ふつうのファイル。文字として出す。 */
  | {
      readonly kind: "text";
      /** 木の根からの相対パス。 */
      readonly path: string;
      readonly name: string;
      readonly load: LoadState<Preview>;
      /** 色付きのトークン。まだ色を付けていないか、色を付けられない種類なら null。 */
      readonly lines: readonly (readonly StyledSpan[])[] | null;
    }
  /** 画像・PDF・Markdown。アプリの mod の場所と同じ中身を、木の代わりに出す。 */
  | {
      readonly kind: "viewer";
      readonly path: string;
      readonly name: string;
      /** 見出しの絵と名前に使う。 */
      readonly viewer: Viewer;
      readonly model: FileViewerModel;
    };

/** 本文に色を付ける。Shiki は、プレビューを開いたときに初めて読む。 */
export type Highlight = (code: string, lang: string) => Promise<readonly (readonly StyledSpan[])[] | null>;

const shikiHighlight: Highlight = async (code, lang) => (await import("./markdown-parse.ts")).highlightCodeTokens(code, lang);

/** 読んだバイト列を、プレビューにする。テキストでなければ FileError。 */
export function readPreview(bytes: Uint8Array<ArrayBuffer>, lang: string): Preview {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new FileError("notText");
  }
  // アプリの files と同じに、NUL があればバイナリとみなす。
  if (text.includes("\0")) throw new FileError("notText");
  const cut = text.length > MAX_PREVIEW_CHARS;
  return { text: cut ? text.slice(0, MAX_PREVIEW_CHARS) : text, cut, lang };
}

/** 木の 1 行。`path` は、木の根からの相対パス。 */
export type TreeRow = {
  readonly path: string;
  readonly name: string;
  readonly dir: boolean;
  readonly depth: number;
  /** 開いているフォルダ。 */
  readonly open: boolean;
  /** 開いて、まだ中が届いていないフォルダ。 */
  readonly reading: boolean;
  /** 中を読めなかったフォルダのわけ。 */
  readonly problem: LoadProblem | null;
  /** git の変更の印。リポジトリの外と、変えていないものは null。アプリと同じく、フォルダには付けない。 */
  readonly mark: Mark | null;
};

/** 木の形を決めるもの。行を作る `rowsOf` は、これだけを見る。 */
export type TreeData = {
  /** フォルダの相対パスごとの中身。根は空文字。 */
  readonly folders: ReadonlyMap<string, FolderListing>;
  readonly open: ReadonlySet<string>;
  readonly reading: ReadonlySet<string>;
  readonly failed: ReadonlyMap<string, LoadProblem>;
  /** 木の根から見たパスごとの、git の変更の印。 */
  readonly marks: ReadonlyMap<string, Mark>;
};

/** 開いているフォルダだけをたどって、上から順に行を作る。`limited` は、どこかで切れた一覧があること。 */
export function rowsOf({ folders, open, reading, failed, marks }: TreeData): { readonly rows: readonly TreeRow[]; readonly limited: boolean } {
  const rows: TreeRow[] = [];
  let limited = false;
  const walk = (prefix: string, depth: number): void => {
    const listing = folders.get(prefix);
    if (!listing) return;
    if (listing.limited) limited = true;
    for (const entry of listing.entries) {
      if (rows.length >= MAX_TREE_ROWS) {
        limited = true;
        return;
      }
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const isOpen = entry.dir && open.has(path);
      rows.push({
        path,
        name: entry.name,
        dir: entry.dir,
        depth,
        open: isOpen,
        reading: entry.dir && reading.has(path),
        problem: entry.dir ? (failed.get(path) ?? null) : null,
        mark: entry.dir ? null : (marks.get(path) ?? null),
      });
      if (isOpen && depth < MAX_TREE_DEPTH) walk(path, depth + 1);
    }
  };
  walk("", 0);
  return { rows, limited };
}

export type FileTreeState = {
  /** 木の根。 */
  readonly folder: FilePlace;
  readonly root: { readonly kind: "reading" } | { readonly kind: "read" } | { readonly kind: "failed"; readonly problem: LoadProblem };
  readonly rows: readonly TreeRow[];
  /** どこかの一覧が、件数か答えの大きさの上限で切れている。 */
  readonly limited: boolean;
  /** 最後の読み直しで、マシンにつながっていなかった。前に読んだものを出したまま。 */
  readonly offline: boolean;
  /** 人が最後に押した行。キーで動かす先でもある。 */
  readonly picked: string | null;
  /** 見ているファイル。木に戻っていれば null。 */
  readonly preview: Previewing | null;
};

/** 木の根が、リポジトリのどこにあるか。印のパスを木のパスに直すのに使う。 */
export type RepoPlace = { readonly repo: FilePlace; /** 根からの、リポジトリのいちばん上までの相対パス。 */ readonly under: string };

/** files の場所 1 つ。読むのは、見せている間だけ。 */
export class FileTree {
  readonly kind = "files";
  readonly #files: ViewerFiles;
  readonly #git: ChangesSource;
  readonly #work: SharedWorkHead;
  readonly #highlight: Highlight;
  readonly #colouring = new Generation();
  readonly #state: Store<FileTreeState>;
  readonly #loop: RefreshLoop;
  readonly #folders = new Map<string, FolderListing>();
  readonly #open = new Set<string>();
  readonly #reading = new Set<string>();
  readonly #failed = new Map<string, LoadProblem>();
  #marks: ReadonlyMap<string, Mark> = new Map();
  /** 木の根があるリポジトリ。まだ探していなければ null。 */
  #place: RepoPlace | null = null;
  /** リポジトリの中ではなかった。人が読み直しを頼むまで、もう探さない。 */
  #outside = false;
  /** 人が読み直しを頼んだ。印は、ほかの mod の答えを使い回さずに読み直す。 */
  #asked = false;
  /** 文字として見ているファイルの読み込み。 */
  #reader: { readonly path: string; readonly load: FileLoad<Preview>; readonly stop: () => void } | null = null;
  /** ビューアーで見ているファイル。 */
  #opened: FileViewerModel | null = null;

  constructor(files: ViewerFiles, git: ChangesSource, work: SharedWorkHead, folder: FilePlace, highlight: Highlight = shikiHighlight) {
    this.#files = files;
    this.#git = git;
    this.#work = work;
    this.#highlight = highlight;
    this.#loop = new RefreshLoop(() => this.#read());
    this.#state = new Store<FileTreeState>({
      folder,
      root: { kind: "reading" },
      rows: [],
      limited: false,
      offline: false,
      picked: null,
      preview: null,
    });
  }

  get state(): Readable<FileTreeState> {
    return this.#state;
  }

  /** 見せ始めた。すぐ読み、見せている間は 5 秒ごとに読み直す。返した関数で、見せるのをやめる。 */
  open(): () => void {
    return this.#loop.open();
  }

  /** 人が頼んだ。読んでいる途中なら、読み終えてからもう一度読む。リポジトリも探し直し、見ているファイルも読み直す。 */
  refresh(): Promise<void> {
    this.#outside = false;
    this.#asked = true;
    this.#reader?.load.retry();
    return this.#loop.run(true);
  }

  /** 木の相対パスを、マシンの絶対パスに直す。名前として通らないものがあれば null。 */
  fileAt(path: string): AbsolutePath | null {
    let at: AbsolutePath = this.#state.get().folder.path;
    for (const name of path.split("/")) {
      const next = inFolder(at, name);
      if (!next) return null;
      at = next;
    }
    return at;
  }

  /** 人が行を押した。フォルダは開け閉め、ファイルは同じ場所のプレビュー。 */
  press(path: string): void {
    const row = this.#state.get().rows.find((row) => row.path === path);
    if (!row) return;
    this.#pick(path);
    if (row.dir) this.toggle(path);
    else this.show(path);
  }

  /**
   * ファイルを開く。画像・PDF・Markdown は、アプリの mod の場所と同じビューアーで出す。HTML は、このブラウザだけのビューアーで出す。
   * ほかは文字として出し、読めるのは `MAX_PREVIEW_BYTES` まで。
   */
  show(path: string): void {
    const file = this.fileAt(path);
    if (!file) return;
    this.back();
    const name = path.slice(path.lastIndexOf("/") + 1);
    const kind = viewerKindForPath(file)?.kind;
    if (kind) {
      const model =
        kind === "image"
          ? new ImageViewer(this.#files, file)
          : kind === "pdf"
            ? new PdfViewer(this.#files, file)
            : kind === "html"
              ? new HtmlViewer(this.#files, file, this.#highlight)
              : new MarkdownViewer(this.#files, file);
      this.#opened = model;
      this.#publish({ preview: { kind: "viewer", path, name, viewer: { kind, file }, model } });
      return;
    }
    const lang = langOf(name);
    const load = new FileLoad<Preview>(
      this.#files,
      file,
      (bytes) => readPreview(bytes, lang),
      () => {},
      MAX_PREVIEW_BYTES,
    );
    const stop = load.state.subscribe((state) => this.#showing(path, name, state));
    this.#reader = { path, load, stop };
    this.#showing(path, name, load.state.get());
    load.start();
  }

  /** 開いていたファイルを閉じて、木に戻る。 */
  back(): void {
    const reader = this.#reader;
    const opened = this.#opened;
    if (!reader && !opened) return;
    this.#reader = null;
    this.#opened = null;
    this.#colouring.cancel();
    reader?.stop();
    reader?.load.dispose();
    opened?.dispose();
    this.#publish({ preview: null });
  }

  /** フォルダを開け閉めする。閉じると、その下で開いていたフォルダも畳み、読んだ中身も捨てる。 */
  toggle(path: string): void {
    if (this.#open.has(path)) {
      for (const each of [...this.#open]) {
        if (each !== path && !each.startsWith(`${path}/`)) continue;
        this.#open.delete(each);
        this.#folders.delete(each);
        this.#failed.delete(each);
      }
      this.#publish();
      return;
    }
    this.#open.add(path);
    if (!this.#folders.has(path) && !this.#reading.has(path)) void this.#readOne(path);
    this.#publish();
  }

  /** 行を選ぶだけ。押したことにはしない。 */
  pick(path: string): void {
    if (this.#state.get().rows.some((row) => row.path === path)) this.#pick(path);
  }

  /** 選んでいる行の、次（1）か前（-1）へ移る。選んでいなければ、上か下の端から。 */
  step(delta: 1 | -1): void {
    const { rows, picked } = this.#state.get();
    if (rows.length === 0) return;
    const at = picked === null ? -1 : rows.findIndex(({ path }) => path === picked);
    const next = at < 0 ? (delta > 0 ? 0 : rows.length - 1) : at + delta;
    const target = rows[next];
    if (target) this.#pick(target.path);
  }

  /** 選んでいるフォルダを開く。開いていれば、最初の子へ移る。 */
  expand(): void {
    const row = this.#pickedRow();
    if (!row?.dir) return;
    if (row.open) this.step(1);
    else this.toggle(row.path);
  }

  /** 選んでいるフォルダを閉じる。閉じていれば、親のフォルダへ移る。 */
  collapse(): void {
    const row = this.#pickedRow();
    if (!row) return;
    if (row.dir && row.open) {
      this.toggle(row.path);
      return;
    }
    const slash = row.path.lastIndexOf("/");
    if (slash > 0) this.#pick(row.path.slice(0, slash));
  }

  dispose(): void {
    this.back();
    this.#loop.dispose();
  }

  /** 読み込みの様子が変わった。読めたら、そこで初めて色を付ける。 */
  #showing(path: string, name: string, load: LoadState<Preview>): void {
    if (this.#reader?.path !== path) return;
    const before = this.#state.get().preview;
    const lines = before?.kind === "text" && before.path === path && before.load.kind === "read" && load.kind === "read" ? before.lines : null;
    this.#publish({ preview: { kind: "text", path, name, load, lines } });
    if (load.kind !== "read" || lines !== null) return;
    const at = this.#colouring.next();
    void this.#colour(path, load.value, at);
  }

  async #colour(path: string, preview: Preview, at: number): Promise<void> {
    if (!preview.lang || preview.text.length > MAX_HIGHLIGHT_CHARS) return;
    const lines = await this.#highlight(preview.text, preview.lang).catch(() => null);
    if (!lines || !this.#colouring.isCurrent(at) || this.#reader?.path !== path) return;
    const now = this.#state.get().preview;
    if (now?.kind !== "text" || now.path !== path || now.load.kind !== "read") return;
    this.#publish({ preview: { ...now, lines } });
  }

  #pickedRow(): TreeRow | null {
    const { rows, picked } = this.#state.get();
    return rows.find(({ path }) => path === picked) ?? null;
  }

  #pick(path: string): void {
    this.#state.set({ ...this.#state.get(), picked: path });
  }

  /** 根と、開いているフォルダを、上から順に読み直す。 */
  async #read(): Promise<void> {
    try {
      for (const path of ["", ...this.#open]) {
        if (this.#loop.disposed) return;
        // 読んでいる間に畳まれたフォルダは、もう要らない。人が開いて読んでいる最中のものも、頼み直さない。
        if (path !== "" && (!this.#open.has(path) || this.#reading.has(path))) continue;
        try {
          await this.#load(path);
        } catch (error) {
          if (path === "" || error instanceof DisconnectedError) throw error;
          this.#fail(path, problemOf(error));
        }
      }
      if (this.#loop.disposed) return;
      await this.#readMarks();
      if (this.#loop.disposed) return;
      this.#publish({ root: { kind: "read" }, offline: false });
    } catch (error) {
      if (this.#loop.disposed) return;
      if (error instanceof DisconnectedError) {
        // 前に読んだ木は出したままにする。1 度も読めていなければ、つながっていないことを出す。
        const read = this.#folders.has("");
        this.#publish(read ? { offline: true } : { offline: true, root: { kind: "failed", problem: "offline" } });
        return;
      }
      this.#folders.clear();
      this.#failed.clear();
      this.#publish({ offline: false, root: { kind: "failed", problem: problemOf(error) } });
    }
  }

  /** 人が開いたフォルダ 1 つを読む。5 秒ごとの読み直しを待たせない。 */
  async #readOne(path: string): Promise<void> {
    this.#reading.add(path);
    try {
      await this.#load(path);
    } catch (error) {
      if (this.#open.has(path)) this.#fail(path, problemOf(error));
    } finally {
      this.#reading.delete(path);
      if (!this.#loop.disposed) this.#publish();
    }
  }

  async #load(path: string): Promise<void> {
    const { folder } = this.#state.get();
    const at = path === "" ? folder.path : this.fileAt(path);
    if (!at) throw new FileError("missing", path);
    const listing = await this.#files.entries(at);
    // 読んでいる間に畳まれていたら、捨てる。
    if (path !== "" && !this.#open.has(path)) return;
    this.#folders.set(path, listing);
    this.#failed.delete(path);
  }

  #fail(path: string, problem: LoadProblem): void {
    this.#failed.set(path, problem);
    this.#folders.delete(path);
  }

  /**
   * git の変更の印を読む。リポジトリの中でなければ、何もしない。
   * 同じリポジトリを changes も見ていれば、`SharedWorkHead` が答えを分け合う。
   */
  async #readMarks(): Promise<void> {
    if (this.#outside) return;
    const { folder } = this.#state.get();
    try {
      this.#place ??= placeOf(folder, await this.#git.findRepo(folder));
      const place = this.#place;
      if (!place) {
        this.#outside = true;
        return;
      }
      // 人が頼んだ読み直しは、ほかの mod がさっき読んだ答えでは済ませない。
      const asked = this.#asked;
      this.#asked = false;
      const { status } = await (asked ? this.#work.reread(this.#git, place.repo) : this.#work.read(this.#git, place.repo));
      this.#marks = treeMarks(status.marks, place.under);
    } catch (error) {
      if (error instanceof DisconnectedError) throw error;
      // リポジトリでなければ、ここで止まる。木そのものは出せるので、印だけをあきらめる。
      this.#place = null;
      this.#outside = true;
      this.#marks = new Map();
    }
  }

  #publish(change: Partial<FileTreeState> = {}): void {
    const { rows, limited } = rowsOf({
      folders: this.#folders,
      open: this.#open,
      reading: this.#reading,
      failed: this.#failed,
      marks: this.#marks,
    });
    this.#state.set({ ...this.#state.get(), ...change, rows, limited });
  }
}

/** 木の根が、リポジトリのどこにあるか。木の根がリポジトリの外（リンクなどで食い違う）なら null。 */
export function placeOf(folder: FilePlace, repo: FilePlace): RepoPlace | null {
  if (folder.path === repo.path) return { repo, under: "" };
  const inside = repo.path.endsWith("/") ? repo.path : `${repo.path}/`;
  if (!folder.path.startsWith(inside)) return null;
  return { repo, under: folder.path.slice(inside.length) };
}

/** リポジトリのいちばん上から見た印を、木の根から見た印に直す。木の外のものは落とす。 */
export function treeMarks(marks: ReadonlyMap<string, Mark>, under: string): ReadonlyMap<string, Mark> {
  if (under === "") return marks;
  const prefix = `${under}/`;
  const inTree = new Map<string, Mark>();
  for (const [path, mark] of marks) if (path.startsWith(prefix)) inTree.set(path.slice(prefix.length), mark);
  return inTree;
}

function problemOf(error: unknown): LoadProblem {
  if (error instanceof DisconnectedError) return "offline";
  return error instanceof FileError ? error.problem : "failed";
}
