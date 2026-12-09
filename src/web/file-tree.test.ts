import { afterEach, describe, expect, test, vi } from "vitest";
import { type AbsolutePath, DisconnectedError, FileError, type FolderEntry, type FolderListing, readAbsolutePath } from "../protocol/index.ts";
import type { Files } from "./file-load.ts";
import { FileTree, MAX_TREE_DEPTH, MAX_TREE_ROWS, rowsOf, type TreeData } from "./file-tree.ts";
import { REFRESH_MS } from "./git-graph.ts";

const path = (value: string) => readAbsolutePath(value) as AbsolutePath;
const ROOT = path("/srv/demo");

const file = (name: string): FolderEntry => ({ name, dir: false });
const dir = (name: string): FolderEntry => ({ name, dir: true });
const listing = (entries: readonly FolderEntry[], limited = false): FolderListing => ({ entries, limited });

/** フォルダごとの中身を、テストが決めるマシン。`Error` を置くと、そのフォルダで投げる。 */
class FakeFiles implements Files {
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

  read(): Promise<Uint8Array<ArrayBuffer> | null> {
    throw new Error("見ない");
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

  whenOnline(then: () => void): () => void {
    this.#online.push(then);
    return () => void (this.#online = this.#online.filter((each) => each !== then));
  }
}

/** 根と、いくつかのフォルダを置いた木。 */
function treeFiles(): FakeFiles {
  const files = new FakeFiles();
  // listEntries が並べ替えたあとの形（フォルダが先、名前の順）を置く。
  files.folders.set(ROOT, listing([dir("docs"), dir("src"), file("README.md")]));
  files.folders.set(path("/srv/demo/src"), listing([dir("ui"), file("app.ts")]));
  files.folders.set(path("/srv/demo/src/ui"), listing([file("App.tsx")]));
  files.folders.set(path("/srv/demo/docs"), listing([file("usage.md")]));
  return files;
}

const opened: AbsolutePath[] = [];
function treeOf(files: Files = treeFiles()): FileTree {
  opened.length = 0;
  return new FileTree(files, { path: ROOT, on: null }, (file) => void opened.push(file));
}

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
    ...change,
  });

  test("閉じたフォルダの中は出さず、開いたフォルダの中は 1 つ深い行として続ける", () => {
    expect(rowsOf(data()).rows.map(({ path }) => path)).toEqual(["src", "a.ts"]);
    const open = rowsOf(data({ open: new Set(["src"]) })).rows;
    expect(open.map(({ path, depth }) => [path, depth])).toEqual([
      ["src", 0],
      ["src/b.ts", 1],
      ["a.ts", 0],
    ]);
    expect(open[0]?.open).toBe(true);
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

describe("files の木", () => {
  test("初めは根だけを読み、フォルダを押すとその中だけを読む", async () => {
    const files = treeFiles();
    const tree = treeOf(files);
    await tree.refresh();
    expect(shown(tree)).toEqual([
      ["docs", 0, "shut"],
      ["src", 0, "shut"],
      ["README.md", 0, "file"],
    ]);
    expect(files.asked).toEqual([ROOT]);

    tree.press("src");
    await vi.waitUntil(() => tree.state.get().rows.length > 3);
    expect(shown(tree)).toEqual([
      ["docs", 0, "shut"],
      ["src", 0, "open"],
      ["src/ui", 1, "shut"],
      ["src/app.ts", 1, "file"],
      ["README.md", 0, "file"],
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
      ["README.md", 0, "file"],
    ]);
    // 開き直すと、中身は読み直す。
    files.asked.length = 0;
    tree.press("src");
    await vi.waitUntil(() => tree.state.get().rows.length > 3);
    expect(files.asked).toEqual([path("/srv/demo/src")]);
    expect(shown(tree).map(([path]) => path)).toEqual(["docs", "src", "src/ui", "src/app.ts", "README.md"]);
    tree.dispose();
  });

  test("ファイルを押すと、そのマシンの絶対パスで開くよう頼む", async () => {
    const tree = treeOf();
    await tree.refresh();
    tree.press("README.md");
    expect(opened).toEqual([path("/srv/demo/README.md")]);
    expect(tree.state.get().picked).toBe("README.md");
    tree.dispose();
  });

  test("名前に空白・改行・日本語・- 始まりがあっても、そのままのパスで開く", async () => {
    const files = new FakeFiles();
    const names = ["-dash.ts", "空白 の 名前.md", "改行\nの名前.md"];
    files.folders.set(ROOT, listing(names.map(file)));
    const tree = treeOf(files);
    await tree.refresh();
    for (const name of names) tree.press(name);
    expect(opened).toEqual(names.map((name) => path(`/srv/demo/${name}`)));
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
    expect(tree.state.get().rows.map(({ path }) => path)).toEqual(["docs", "src", "README.md"]);
    tree.step(-1);
    expect(tree.state.get().picked).toBe("docs");
    tree.dispose();
  });
});
