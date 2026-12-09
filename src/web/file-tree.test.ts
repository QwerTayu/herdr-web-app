import { afterEach, describe, expect, test, vi } from "vitest";
import {
  type AbsolutePath,
  type Diff,
  DisconnectedError,
  FileError,
  type FilePlace,
  GitError,
  type FolderEntry,
  type FolderListing,
  type Mark,
  readAbsolutePath,
  type Work,
  type WorkHead,
} from "../protocol/index.ts";
import type { ViewerFiles } from "./file-load.ts";
import {
  FileTree,
  MAX_PREVIEW_CHARS,
  MAX_TREE_DEPTH,
  MAX_TREE_ROWS,
  placeOf,
  rowsOf,
  type TreeData,
  treeMarks,
} from "./file-tree.ts";
import { type ChangesSource, REFRESH_MS } from "./git-graph.ts";
import { SharedWorkHead } from "./work-status.ts";

const path = (value: string) => readAbsolutePath(value) as AbsolutePath;
const ROOT = path("/srv/demo");

const file = (name: string): FolderEntry => ({ name, dir: false });
const dir = (name: string): FolderEntry => ({ name, dir: true });
const listing = (entries: readonly FolderEntry[], limited = false): FolderListing => ({ entries, limited });

/** フォルダごとの中身を、テストが決めるマシン。`Error` を置くと、そのフォルダで投げる。 */
class FakeFiles implements ViewerFiles {
  readonly asked: AbsolutePath[] = [];
  readonly folders = new Map<AbsolutePath, FolderListing | Error>();
  /** このフォルダは、`release` を呼ぶまで答えない。 */
  hold: AbsolutePath | null = null;
  #held: (() => void)[] = [];
  #online: (() => void)[] = [];

  async entries(folder: AbsolutePath): Promise<FolderListing> {
    this.asked.push(folder);
    if (this.hold === folder) await new Promise<void>((resolve) => this.#held.push(resolve));
    const found = this.folders.get(folder);
    if (found instanceof Error) throw found;
    if (!found) throw new FileError("missing", folder);
    return found;
  }

  /** パスごとの中身。置いていなければ missing。 */
  readonly bytes = new Map<AbsolutePath, Uint8Array<ArrayBuffer> | Error>();
  readonly reads: AbsolutePath[] = [];

  async read(file: AbsolutePath): Promise<Uint8Array<ArrayBuffer> | null> {
    this.reads.push(file);
    const found = this.bytes.get(file);
    if (found instanceof Error) throw found;
    if (!found) throw new FileError("missing", file);
    return found;
  }

  /** テキストを置く。 */
  write(file: AbsolutePath, text: string): void {
    const raw = new TextEncoder().encode(text);
    const copy = new Uint8Array(new ArrayBuffer(raw.length));
    copy.set(raw);
    this.bytes.set(file, copy);
  }

  async list(): Promise<readonly string[]> {
    return [];
  }

  async stamp(): Promise<string> {
    throw new Error("見ない");
  }

  /** 待たせていた答えを返す。 */
  release(): void {
    const waiting = this.#held;
    this.#held = [];
    for (const go of waiting) go();
  }

  async fetchRemote(): Promise<Uint8Array<ArrayBuffer>> {
    throw new Error("見ない");
  }

  whenOnline(then: () => void): () => void {
    this.#online.push(then);
    return () => void (this.#online = this.#online.filter((each) => each !== then));
  }
}

/** 根と、いくつかのフォルダを置いた木。 */
function treeFiles(): FakeFiles {
  const files = new FakeFiles();
  // listEntries が並べ替えたあとの形（フォルダが先、名前の順）を置く。
  files.folders.set(ROOT, listing([dir("docs"), dir("src"), file("notes.txt")]));
  files.folders.set(path("/srv/demo/src"), listing([dir("ui"), file("app.ts")]));
  files.folders.set(path("/srv/demo/src/ui"), listing([file("App.tsx")]));
  files.folders.set(path("/srv/demo/docs"), listing([file("usage.md")]));
  return files;
}

/** 決めた答えを返す git。`repo` に Error を置くと、リポジトリでないことになる。 */
class FakeGit implements ChangesSource {
  readonly calls: string[] = [];
  repo: FilePlace | Error = new GitError("failed", "not a git repository");
  marks: ReadonlyMap<string, Mark> = new Map();

  async findRepo(): Promise<FilePlace> {
    this.calls.push("findRepo");
    if (this.repo instanceof Error) throw this.repo;
    return this.repo;
  }

  async readWorkHead(): Promise<WorkHead> {
    this.calls.push("readWorkHead");
    return { head: null, status: { count: this.marks.size, untracked: [], marks: this.marks, limited: false } };
  }

  async readWork(): Promise<Work> {
    throw new Error("見ない");
  }

  async readDiff(): Promise<Diff> {
    throw new Error("見ない");
  }
}

/** 色付けを頼まれた本文と言語。本物の Shiki は読み込まない。 */
const coloured: [string, string][] = [];
const fakeHighlight = async (code: string, lang: string) => {
  coloured.push([code, lang]);
  return [[{ content: code, color: "#ff0000", italic: false, bold: false, underline: false, strike: false }]];
};

function treeOf(files: ViewerFiles = treeFiles(), git: ChangesSource = new FakeGit(), work = new SharedWorkHead()): FileTree {
  coloured.length = 0;
  return new FileTree(files, git, work, { path: ROOT, on: null }, fakeHighlight);
}

/** 文字のプレビュー。ビューアーで開いているときは undefined。 */
const textOf = (tree: FileTree) => {
  const preview = tree.state.get().preview;
  return preview?.kind === "text" ? preview : undefined;
};
/** プレビューが読み終わるまで待つ。 */
const untilRead = (tree: FileTree) => vi.waitUntil(() => textOf(tree)?.load.kind === "read");

const shown = (tree: FileTree) => tree.state.get().rows.map(({ path, depth, dir, open }) => [path, depth, dir ? (open ? "open" : "shut") : "file"]);

afterEach(() => {
  vi.useRealTimers();
});

describe("木の行を作る", () => {
  const data = (change: Partial<TreeData> = {}): TreeData => ({
    folders: new Map([
      ["", listing([dir("src"), file("a.ts")])],
      ["src", listing([file("b.ts")])],
    ]),
    open: new Set<string>(),
    reading: new Set<string>(),
    failed: new Map(),
    marks: new Map(),
    ...change,
  });

  test("閉じたフォルダの中は出さず、開いたフォルダの中は 1 つ深い行として続ける", () => {
    expect(rowsOf(data()).rows.map(({ path }) => path)).toEqual(["src", "a.ts"]);
    const open = rowsOf(data({ open: new Set(["src"]), marks: new Map([["src/b.ts", "M" as const]]) })).rows;
    expect(open.map(({ path, depth }) => [path, depth])).toEqual([
      ["src", 0],
      ["src/b.ts", 1],
      ["a.ts", 0],
    ]);
    expect(open[0]?.open).toBe(true);
    // 印はファイルの行だけに付く。
    expect(open.map(({ mark }) => mark)).toEqual([null, "M", null]);
  });

  test("読んでいる途中と、読めなかったフォルダの印は、そのフォルダの行に付く", () => {
    const reading = rowsOf(data({ open: new Set(["src"]), reading: new Set(["src"]) })).rows;
    expect([reading[0]?.reading, reading[1]?.reading]).toEqual([true, false]);
    // 読めなかったフォルダの中身は、モデルが捨てるので、行も出ない。
    const failed = rowsOf(
      data({ folders: new Map([["", listing([dir("src"), file("a.ts")])]]), open: new Set(["src"]), failed: new Map([["src", "denied" as const]]) }),
    ).rows;
    expect([failed[0]?.problem, failed.length]).toEqual(["denied", 2]);
  });

  test("一覧が切れていたら limited。切れていなければ false", () => {
    expect(rowsOf(data()).limited).toBe(false);
    expect(rowsOf(data({ folders: new Map([["", listing([file("a.ts")], true)]]) })).limited).toBe(true);
  });

  test(`行は ${MAX_TREE_ROWS} で打ち切り、limited にする`, () => {
    const names = Array.from({ length: MAX_TREE_ROWS + 10 }, (_, i) => file(`f${i}`));
    const { rows, limited } = rowsOf(data({ folders: new Map([["", listing(names)]]) }));
    expect([rows.length, limited]).toEqual([MAX_TREE_ROWS, true]);
  });

  test(`${MAX_TREE_DEPTH} より深いフォルダの中は出さない`, () => {
    const folders = new Map<string, FolderListing>();
    const open = new Set<string>();
    let at = "";
    for (let depth = 0; depth <= MAX_TREE_DEPTH + 2; depth++) {
      folders.set(at, listing([dir("d")]));
      at = at ? `${at}/d` : "d";
      open.add(at);
    }
    expect(rowsOf(data({ folders, open })).rows.at(-1)?.depth).toBe(MAX_TREE_DEPTH);
  });
});

describe("git の変更の印", () => {
  test("木の根がリポジトリのどこにあるかを決める。外なら null", () => {
    const repo = { path: path("/srv/demo"), on: null };
    expect(placeOf({ path: path("/srv/demo"), on: null }, repo)).toEqual({ repo, under: "" });
    expect(placeOf({ path: path("/srv/demo/src/ui"), on: null }, repo)).toEqual({ repo, under: "src/ui" });
    // 名前が途中まで同じだけのフォルダは、中ではない。
    expect(placeOf({ path: path("/srv/demo-other"), on: null }, repo)).toBeNull();
    expect(placeOf({ path: path("/srv"), on: null }, repo)).toBeNull();
  });

  test("リポジトリから見た印を、木の根から見た印に直す。木の外のものは落とす", () => {
    const marks = new Map<string, Mark>([
      ["src/ui/App.tsx", "M"],
      ["src/app.ts", "A"],
      ["README.md", "D"],
    ]);
    expect(treeMarks(marks, "")).toBe(marks);
    expect([...treeMarks(marks, "src")]).toEqual([
      ["ui/App.tsx", "M"],
      ["app.ts", "A"],
    ]);
    expect([...treeMarks(marks, "src/ui")]).toEqual([["App.tsx", "M"]]);
  });

  test("印はファイルの行に付き、フォルダには付かない", async () => {
    const git = new FakeGit();
    git.repo = { path: ROOT, on: null };
    git.marks = new Map<string, Mark>([
      ["notes.txt", "M"],
      ["src/app.ts", "A"],
      ["src", "D"],
    ]);
    const tree = treeOf(treeFiles(), git);
    await tree.refresh();
    tree.toggle("src");
    await vi.waitUntil(() => tree.state.get().rows.length > 3);
    expect(tree.state.get().rows.map(({ path, mark }) => [path, mark])).toEqual([
      ["docs", null],
      ["src", null],
      ["src/ui", null],
      ["src/app.ts", "A"],
      ["notes.txt", "M"],
    ]);
    tree.dispose();
  });

  test("リポジトリでなければ、印なしで木を出し、読み直しでは探し直さない", async () => {
    const git = new FakeGit();
    const tree = treeOf(treeFiles(), git);
    await tree.refresh();
    expect(tree.state.get().root.kind).toBe("read");
    expect(tree.state.get().rows.every(({ mark }) => mark === null)).toBe(true);
    expect(git.calls).toEqual(["findRepo"]);
    // 5 秒ごとの読み直しでは、もう探さない。
    await tree.refresh();
    expect(git.calls).toEqual(["findRepo", "findRepo"]);
    tree.dispose();
  });

  test("5 秒ごとの読み直しでは、同じリポジトリの status を分け合う", async () => {
    const git = new FakeGit();
    git.repo = { path: ROOT, on: null };
    const work = new SharedWorkHead();
    const first = treeOf(treeFiles(), git, work);
    const second = treeOf(treeFiles(), git, work);
    vi.useFakeTimers();
    const stops = [first.open(), second.open()];
    await vi.advanceTimersByTimeAsync(0);
    expect(git.calls.filter((call) => call === "readWorkHead")).toHaveLength(1);
    for (const stop of stops) stop();
    first.dispose();
    second.dispose();
  });

  test("人が頼んだ読み直しは、ほかの mod がさっき読んだ答えで済ませない", async () => {
    const git = new FakeGit();
    git.repo = { path: ROOT, on: null };
    const work = new SharedWorkHead();
    // ほかの mod が、さっき読んだばかり。
    await work.read(git, { path: ROOT, on: null });
    const tree = treeOf(treeFiles(), git, work);
    await tree.refresh();
    expect(git.calls.filter((call) => call === "readWorkHead")).toHaveLength(2);
    tree.dispose();
  });
});

describe("files の木", () => {
  test("初めは根だけを読み、フォルダを押すとその中だけを読む", async () => {
    const files = treeFiles();
    const tree = treeOf(files);
    await tree.refresh();
    expect(shown(tree)).toEqual([
      ["docs", 0, "shut"],
      ["src", 0, "shut"],
      ["notes.txt", 0, "file"],
    ]);
    expect(files.asked).toEqual([ROOT]);

    tree.press("src");
    await vi.waitUntil(() => tree.state.get().rows.length > 3);
    expect(shown(tree)).toEqual([
      ["docs", 0, "shut"],
      ["src", 0, "open"],
      ["src/ui", 1, "shut"],
      ["src/app.ts", 1, "file"],
      ["notes.txt", 0, "file"],
    ]);
    // docs は閉じたままなので、読んでいない。
    expect(files.asked).toEqual([ROOT, path("/srv/demo/src")]);
    tree.dispose();
  });

  test("閉じると、その下で開いていたフォルダも畳み、読んだ中身も捨てる", async () => {
    const files = treeFiles();
    const tree = treeOf(files);
    await tree.refresh();
    tree.press("src");
    await vi.waitUntil(() => tree.state.get().rows.length > 3);
    tree.press("src/ui");
    await vi.waitUntil(() => tree.state.get().rows.some(({ path }) => path === "src/ui/App.tsx"));

    tree.press("src");
    expect(shown(tree)).toEqual([
      ["docs", 0, "shut"],
      ["src", 0, "shut"],
      ["notes.txt", 0, "file"],
    ]);
    // 開き直すと、中身は読み直す。
    files.asked.length = 0;
    tree.press("src");
    await vi.waitUntil(() => tree.state.get().rows.length > 3);
    expect(files.asked).toEqual([path("/srv/demo/src")]);
    expect(shown(tree).map(([path]) => path)).toEqual(["docs", "src", "src/ui", "src/app.ts", "notes.txt"]);
    tree.dispose();
  });

  test("ファイルを押すと、同じ場所に中身を出し、色も付ける。← で木に戻る", async () => {
    const files = treeFiles();
    files.write(path("/srv/demo/notes.txt"), "# Demo\n");
    const tree = treeOf(files);
    await tree.refresh();
    tree.press("notes.txt");
    expect(tree.state.get().picked).toBe("notes.txt");
    await untilRead(tree);
    expect(files.reads).toEqual([path("/srv/demo/notes.txt")]);
    const preview = textOf(tree);
    expect([preview?.path, preview?.name]).toEqual(["notes.txt", "notes.txt"]);
    expect(preview?.load).toEqual({ kind: "read", value: { text: "# Demo\n", cut: false, lang: "txt" }, bytes: 7 });

    await vi.waitUntil(() => textOf(tree)?.lines !== null);
    expect(coloured).toEqual([["# Demo\n", "txt"]]);

    tree.back();
    expect(tree.state.get().preview).toBeNull();
    expect(tree.state.get().rows.length).toBe(3);
    tree.dispose();
  });

  test("画像・PDF・Markdown は、文字ではなく、その種類のビューアーで開く", async () => {
    const files = new FakeFiles();
    const names = ["shot.png", "paper.pdf", "notes.md", "plain.txt"];
    files.folders.set(ROOT, listing(names.map(file)));
    for (const name of names) files.write(path(`/srv/demo/${name}`), "x\n");
    const tree = treeOf(files);
    await tree.refresh();

    const kinds: (string | undefined)[] = [];
    for (const name of names) {
      tree.press(name);
      const preview = tree.state.get().preview;
      kinds.push(preview?.kind === "viewer" ? preview.model.kind : preview?.kind);
    }
    expect(kinds).toEqual(["image", "pdf", "markdown", "text"]);
    tree.dispose();
  });

  test("ビューアーで開いたファイルは、見出しの名前と絵の種類を持ち、← で木に戻って捨てる", async () => {
    const files = new FakeFiles();
    files.folders.set(ROOT, listing([dir("pics"), file("shot.png")]));
    files.folders.set(path("/srv/demo/pics"), listing([file("inner.png")]));
    files.write(path("/srv/demo/shot.png"), "x\n");
    const tree = treeOf(files);
    await tree.refresh();

    tree.press("shot.png");
    const preview = tree.state.get().preview;
    expect(preview?.kind).toBe("viewer");
    if (preview?.kind !== "viewer") throw new Error("ビューアーで開いていない");
    expect([preview.path, preview.name, preview.viewer]).toEqual(["shot.png", "shot.png", { kind: "image", file: path("/srv/demo/shot.png") }]);
    const opened = preview.model;
    const thrown = vi.spyOn(opened, "dispose");

    tree.back();
    expect(tree.state.get().preview).toBeNull();
    expect(thrown).toHaveBeenCalledTimes(1);
    expect(tree.state.get().rows.map(({ path }) => path)).toEqual(["pics", "shot.png"]);
    tree.dispose();
  });

  test("別のファイルを開くと、前に開いていたビューアーを捨てる", async () => {
    const files = new FakeFiles();
    files.folders.set(ROOT, listing([file("a.png"), file("b.png")]));
    for (const name of ["a.png", "b.png"]) files.write(path(`/srv/demo/${name}`), "x\n");
    const tree = treeOf(files);
    await tree.refresh();

    tree.press("a.png");
    const first = tree.state.get().preview;
    if (first?.kind !== "viewer") throw new Error("ビューアーで開いていない");
    const thrown = vi.spyOn(first.model, "dispose");
    tree.press("b.png");
    expect(thrown).toHaveBeenCalledTimes(1);
    const second = tree.state.get().preview;
    expect(second?.kind === "viewer" && second.name).toBe("b.png");
    tree.dispose();
  });

  test("拡張子から言語を決める。アプリと同じ読み替えをし、拡張子がなければ txt", async () => {
    const files = new FakeFiles();
    const names = ["a.tsx", "b.toml", "c.jsonc", "d.vue", "e.py", "Makefile"];
    files.folders.set(ROOT, listing(names.map(file)));
    for (const name of names) files.write(path(`/srv/demo/${name}`), "x\n");
    const tree = treeOf(files);
    await tree.refresh();
    const langs: (string | undefined)[] = [];
    for (const name of names) {
      tree.press(name);
      await untilRead(tree);
      const load = textOf(tree)?.load;
      langs.push(load?.kind === "read" ? load.value.lang : undefined);
    }
    expect(langs).toEqual(["js", "yaml", "json", "html", "py", "txt"]);
    tree.dispose();
  });

  test("名前に空白・改行・日本語・- 始まりがあっても、そのままのパスで読む", async () => {
    const files = new FakeFiles();
    const names = ["-dash.ts", "空白 の 名前.txt", "改行\nの名前.txt"];
    files.folders.set(ROOT, listing(names.map(file)));
    for (const name of names) files.write(path(`/srv/demo/${name}`), name);
    const tree = treeOf(files);
    await tree.refresh();
    for (const name of names) {
      tree.press(name);
      await untilRead(tree);
    }
    expect(files.reads).toEqual(names.map((name) => path(`/srv/demo/${name}`)));
    tree.dispose();
  });

  test("テキストでなければ、アプリと同じく「バイナリ」として断る", async () => {
    const files = treeFiles();
    // UTF-8 として読めないバイト列と、NUL を含む「読めるが文字でない」中身。
    files.bytes.set(path("/srv/demo/notes.txt"), Uint8Array.from([0xff, 0xfe, 0x41]) as Uint8Array<ArrayBuffer>);
    const tree = treeOf(files);
    await tree.refresh();
    tree.press("notes.txt");
    await vi.waitUntil(() => textOf(tree)?.load.kind === "failed");
    expect(textOf(tree)?.load).toEqual({ kind: "failed", problem: "notText" });

    files.write(path("/srv/demo/notes.txt"), "ok\0still\n");
    tree.press("docs");
    tree.press("notes.txt");
    await vi.waitUntil(() => textOf(tree)?.load.kind === "failed");
    expect(textOf(tree)?.load).toEqual({ kind: "failed", problem: "notText" });
    tree.dispose();
  });

  test("長すぎる本文は切って、切ったことを伝える。色は付けない", async () => {
    const files = treeFiles();
    files.write(path("/srv/demo/notes.txt"), "a".repeat(MAX_PREVIEW_CHARS + 10));
    const tree = treeOf(files);
    await tree.refresh();
    tree.press("notes.txt");
    await untilRead(tree);
    const load = textOf(tree)?.load;
    expect(load?.kind === "read" && [load.value.text.length, load.value.cut]).toEqual([MAX_PREVIEW_CHARS, true]);
    expect(coloured).toEqual([]);
    tree.dispose();
  });

  test("読めないフォルダは、そのフォルダの行にわけが付き、ほかの行は出たまま", async () => {
    const files = treeFiles();
    files.folders.set(path("/srv/demo/docs"), new FileError("denied"));
    const tree = treeOf(files);
    await tree.refresh();
    tree.press("docs");
    await vi.waitUntil(() => tree.state.get().rows[0]?.problem !== null);
    const rows = tree.state.get().rows;
    expect([rows[0]?.path, rows[0]?.problem, rows.length]).toEqual(["docs", "denied", 3]);
    expect(tree.state.get().root.kind).toBe("read");
    tree.dispose();
  });

  test("根が読めなければ、わけを出す", async () => {
    const files = new FakeFiles();
    files.folders.set(ROOT, new FileError("missing"));
    const tree = treeOf(files);
    await tree.refresh();
    expect(tree.state.get().root).toEqual({ kind: "failed", problem: "missing" });
    expect(tree.state.get().rows).toEqual([]);
    tree.dispose();
  });

  test("切れたら、前に読んだ木を出したまま offline にする。1 度も読めていなければ、それもわけに出す", async () => {
    const files = treeFiles();
    const tree = treeOf(files);
    await tree.refresh();
    files.folders.set(ROOT, new DisconnectedError("切れた"));
    await tree.refresh();
    expect([tree.state.get().offline, tree.state.get().root.kind, tree.state.get().rows.length]).toEqual([true, "read", 3]);

    const fresh = treeOf(files);
    await fresh.refresh();
    expect(fresh.state.get().root).toEqual({ kind: "failed", problem: "offline" });
    fresh.dispose();
    tree.dispose();
  });

  test("一覧が切れていたら limited を立てる", async () => {
    const files = new FakeFiles();
    files.folders.set(ROOT, listing([file("a.ts")], true));
    const tree = treeOf(files);
    await tree.refresh();
    expect(tree.state.get().limited).toBe(true);
    tree.dispose();
  });

  test("見せている間は、根と開いたフォルダだけを 5 秒ごとに読み直す", async () => {
    const files = treeFiles();
    const tree = treeOf(files);
    vi.useFakeTimers();
    const stop = tree.open();
    await vi.advanceTimersByTimeAsync(0);
    tree.toggle("src");
    await vi.advanceTimersByTimeAsync(0);
    files.asked.length = 0;

    files.folders.set(path("/srv/demo/src"), listing([dir("ui"), file("app.ts"), file("extra.ts")]));
    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    expect(files.asked).toEqual([ROOT, path("/srv/demo/src")]);
    expect(tree.state.get().rows.map(({ path }) => path)).toContain("src/extra.ts");

    stop();
    files.asked.length = 0;
    await vi.advanceTimersByTimeAsync(REFRESH_MS * 2);
    expect(files.asked).toEqual([]);
    tree.dispose();
  });

  test("人が開いて読んでいる最中のフォルダは、5 秒ごとの読み直しで頼み直さない", async () => {
    const files = treeFiles();
    const tree = treeOf(files);
    vi.useFakeTimers();
    const stop = tree.open();
    await vi.advanceTimersByTimeAsync(0);

    files.hold = path("/srv/demo/src");
    tree.toggle("src");
    await vi.advanceTimersByTimeAsync(0);
    expect(files.asked.at(-1)).toBe(path("/srv/demo/src"));
    files.asked.length = 0;

    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    expect(files.asked).toEqual([ROOT]);

    files.hold = null;
    files.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(tree.state.get().rows.map(({ path }) => path)).toContain("src/app.ts");
    stop();
    tree.dispose();
  });

  test("↑ ↓ で行を選び、→ ← でフォルダを開け閉めする", async () => {
    const tree = treeOf();
    await tree.refresh();
    tree.step(1);
    expect(tree.state.get().picked).toBe("docs");
    tree.step(1);
    expect(tree.state.get().picked).toBe("src");
    tree.expand();
    await vi.waitUntil(() => tree.state.get().rows.length > 3);
    expect(tree.state.get().rows[1]?.open).toBe(true);
    // 開いたフォルダで → を押すと、最初の子へ移る。
    tree.expand();
    expect(tree.state.get().picked).toBe("src/ui");
    // 閉じている子で ← を押すと、親へ戻る。
    tree.collapse();
    expect(tree.state.get().picked).toBe("src");
    tree.collapse();
    expect(tree.state.get().rows.map(({ path }) => path)).toEqual(["docs", "src", "notes.txt"]);
    tree.step(-1);
    expect(tree.state.get().picked).toBe("docs");
    tree.dispose();
  });
});
