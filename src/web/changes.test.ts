import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type AbsolutePath,
  type Change,
  type CommitHash,
  type Diff,
  type DiffAt,
  DisconnectedError,
  type FilePlace,
  GitError,
  MAX_WORK_CHANGES,
  readAbsolutePath,
  type WorkHead,
} from "../protocol/index.ts";
import { Changes, totalsOf } from "./changes.ts";
import { type ChangesSource, REFRESH_MS } from "./git-graph.ts";

const HEAD = "1".padStart(40, "0") as CommitHash;
const folder: FilePlace = { path: readAbsolutePath("/home/me/app/src") as AbsolutePath, on: null };
const root: FilePlace = { path: readAbsolutePath("/home/me/app") as AbsolutePath, on: null };
const change = (path: string, status = "M", added = 1, deleted = 0): Change => ({ status, path, lines: { added, deleted } });

class FakeChangesGit implements ChangesSource {
  readonly calls: string[] = [];
  repo: FilePlace | Error = root;
  workHead: WorkHead | Error = { head: HEAD, status: { count: 0, untracked: [], limited: false } };
  work: readonly Change[] = [];
  workLimited = false;
  holdHead = false;
  heldHead: (() => void)[] = [];
  holdWork = false;
  heldWork: (() => void)[] = [];
  holdDiff = false;
  heldDiff: ((diff: Diff) => void)[] = [];

  async findRepo(asked: FilePlace) {
    this.calls.push(`findRepo ${asked.path}`);
    if (this.repo instanceof Error) throw this.repo;
    return this.repo;
  }

  async readWorkHead() {
    this.calls.push("readWorkHead");
    if (this.holdHead) await new Promise<void>((resolve) => this.heldHead.push(resolve));
    if (this.workHead instanceof Error) throw this.workHead;
    return this.workHead;
  }

  async readWork(_repo: FilePlace, untracked: readonly string[], hasHead = true) {
    this.calls.push(`readWork ${untracked.join(",")} head=${hasHead}`);
    if (this.holdWork) await new Promise<void>((resolve) => this.heldWork.push(resolve));
    return { changes: this.work, limited: this.workLimited };
  }

  async readDiff(_repo: FilePlace, _at: DiffAt, { path }: Change, hasHead = true) {
    this.calls.push(`readDiff ${path} head=${hasHead}`);
    if (this.holdDiff) return await new Promise<Diff>((resolve) => this.heldDiff.push(resolve));
    return { kind: "lines" as const, lines: ["@@ -1 +1 @@", `+${path}`], cut: false };
  }

  releaseHead(): void {
    this.holdHead = false;
    for (const resolve of this.heldHead.splice(0)) resolve();
  }

  releaseWork(): void {
    this.holdWork = false;
    for (const resolve of this.heldWork.splice(0)) resolve();
  }
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("changes", () => {
  let git: FakeChangesGit;
  let changes: Changes;
  let stop: () => void;
  let seen: number;
  const asked = () => {
    const fresh = git.calls.slice(seen);
    seen = git.calls.length;
    return fresh;
  };
  const files = () => {
    const list = changes.state.get().list;
    return list.kind === "read" ? list.files : [];
  };
  const open = async () => {
    stop = changes.open();
    await settle();
  };

  beforeEach(() => {
    git = new FakeChangesGit();
    changes = new Changes(git, folder);
    seen = 0;
    stop = () => {};
  });

  afterEach(() => {
    stop();
    changes.dispose();
    vi.useRealTimers();
  });

  test("変更がないときは readWork を呼ばず、空の一覧になる", async () => {
    await open();
    expect(asked()).toEqual(["findRepo /home/me/app/src", "readWorkHead"]);
    expect(changes.state.get()).toMatchObject({
      root: "/home/me/app",
      list: { kind: "read", files: [], limited: false },
      picked: null,
    });
  });

  test("変更ファイルをパス順に並べ、最初のファイルを自動で開いて差分を読む", async () => {
    git.workHead = { head: HEAD, status: { count: 3, untracked: ["a.txt"], limited: false } };
    git.work = [change("z.txt", "M", 3, 1), change("m.txt", "D", 0, 2), { status: "?", path: "a.txt", lines: null }];
    await open();
    expect(asked()).toEqual(["findRepo /home/me/app/src", "readWorkHead", "readWork a.txt head=true", "readDiff a.txt head=true"]);
    expect(files().map(({ path }) => path)).toEqual(["a.txt", "m.txt", "z.txt"]);
    expect(totalsOf(files())).toEqual({ added: 3, deleted: 3 });
    expect(changes.state.get().picked).toEqual({
      change: { status: "?", path: "a.txt", lines: null },
      diff: { kind: "read", value: { kind: "lines", lines: ["@@ -1 +1 @@", "+a.txt"], cut: false } },
    });
  });

  test("未追跡ファイルだけのときは readWork を呼ばずに一覧と差分を出す", async () => {
    git.workHead = { head: HEAD, status: { count: 2, untracked: ["b.txt", "a.txt"], limited: false } };
    await open();
    expect(asked()).toEqual(["findRepo /home/me/app/src", "readWorkHead", "readDiff a.txt head=true"]);
    expect(files().map(({ path, status }) => [path, status])).toEqual([
      ["a.txt", "?"],
      ["b.txt", "?"],
    ]);
  });

  test("別のファイルを押すと切り替わり、開いているファイルをもう一度押すと閉じる。閉じたあとは読み直しで勝手に開き直さない", async () => {
    git.workHead = { head: HEAD, status: { count: 2, untracked: [], limited: false } };
    git.work = [change("a.txt"), change("b.txt")];
    await open();
    asked();
    changes.pick("b.txt");
    await settle();
    expect(changes.state.get().picked?.change.path).toBe("b.txt");
    expect(asked()).toEqual(["readDiff b.txt head=true"]);

    changes.pick("b.txt");
    expect(changes.state.get().picked).toBeNull();
    await changes.refresh();
    await settle();
    expect(changes.state.get().picked).toBeNull();
    expect(asked()).toEqual(["readWorkHead", "readWork  head=true"]);
  });

  test("読み直しで開いているファイルが残っていれば差分も読み直し、消えたら次の先頭ファイルを開く", async () => {
    git.workHead = { head: HEAD, status: { count: 2, untracked: [], limited: false } };
    git.work = [change("a.txt", "M", 1, 0), change("b.txt", "M", 2, 0)];
    await open();
    changes.pick("b.txt");
    await settle();
    asked();

    git.work = [change("a.txt", "M", 1, 0), change("b.txt", "M", 5, 1)];
    await changes.refresh();
    await settle();
    expect(asked()).toEqual(["readWorkHead", "readWork  head=true", "readDiff b.txt head=true"]);
    expect(changes.state.get().picked?.change.lines).toEqual({ added: 5, deleted: 1 });

    // 開いていた b.txt が戻って一覧から消えたら、先頭の a.txt に移る。
    git.workHead = { head: HEAD, status: { count: 1, untracked: [], limited: false } };
    git.work = [change("a.txt", "M", 1, 0)];
    await changes.refresh();
    await settle();
    expect(changes.state.get().picked?.change.path).toBe("a.txt");
  });

  test("step で前後のファイルを選び、端で止まる。閉じた状態からなら上か下の端を選ぶ", async () => {
    git.workHead = { head: HEAD, status: { count: 2, untracked: [], limited: false } };
    git.work = [change("a.txt"), change("b.txt")];
    await open();
    expect(changes.state.get().picked?.change.path).toBe("a.txt");
    changes.step(-1);
    expect(changes.state.get().picked?.change.path).toBe("a.txt");
    changes.step(1);
    expect(changes.state.get().picked?.change.path).toBe("b.txt");
    changes.step(1);
    expect(changes.state.get().picked?.change.path).toBe("b.txt");
    changes.close();
    expect(changes.state.get().picked).toBeNull();
    changes.step(-1);
    expect(changes.state.get().picked?.change.path).toBe("b.txt");
  });

  test("1,000 件を超えるときは切り詰めて limited を立てる", async () => {
    const many = Array.from({ length: MAX_WORK_CHANGES + 5 }, (_, i) => change(`f${String(i).padStart(4, "0")}.txt`));
    git.workHead = { head: HEAD, status: { count: many.length, untracked: [], limited: false } };
    git.work = many;
    await open();
    const list = changes.state.get().list;
    expect(list.kind === "read" && [list.files.length, list.limited]).toEqual([MAX_WORK_CHANGES, true]);
  });

  test("git の出力が多すぎて切れたときは、1,000 件以下でも limited を立てて failed にしない", async () => {
    git.workHead = { head: HEAD, status: { count: 3, untracked: ["new.txt"], limited: true } };
    git.work = [change("a.txt"), change("b.txt")];
    git.workLimited = true;
    await open();
    const list = changes.state.get().list;
    expect(list.kind === "read" && [list.files.map(({ path }) => path), list.limited]).toEqual([["a.txt", "b.txt"], true]);
  });

  test("HEAD のないリポジトリでは hasHead=false で一覧と差分を読む", async () => {
    git.workHead = { head: null, status: { count: 1, untracked: [], limited: false } };
    git.work = [change("init.txt", "A", 2, 0)];
    await open();
    expect(asked()).toEqual(["findRepo /home/me/app/src", "readWorkHead", "readWork  head=false", "readDiff init.txt head=false"]);
  });

  test("切断したら前の表示を保ったまま offline にし、リポジトリでないときは failed にして次でまた探す", async () => {
    git.workHead = { head: HEAD, status: { count: 1, untracked: [], limited: false } };
    git.work = [change("a.txt")];
    await open();

    git.workHead = new DisconnectedError("切れた");
    await changes.refresh();
    expect(changes.state.get()).toMatchObject({ offline: true, list: { kind: "read" } });
    expect(files()).toHaveLength(1);

    git.workHead = new GitError("noRepo", "fatal: not a git repository");
    await changes.refresh();
    expect(changes.state.get().list).toEqual({ kind: "failed", problem: "noRepo", message: "fatal: not a git repository" });

    git.workHead = { head: HEAD, status: { count: 0, untracked: [], limited: false } };
    asked();
    await changes.refresh();
    expect(asked()).toEqual(["findRepo /home/me/app/src", "readWorkHead"]);
    expect(changes.state.get().list).toEqual({ kind: "read", files: [], limited: false });
  });

  test("見せている間だけ 5 秒ごとに読み直し、前の回が終わっていなければ飛ばす", async () => {
    vi.useFakeTimers();
    stop = changes.open();
    await vi.advanceTimersByTimeAsync(0);
    asked();
    git.holdHead = true;
    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    expect(asked()).toEqual(["readWorkHead"]);
    await vi.advanceTimersByTimeAsync(REFRESH_MS * 2);
    expect(asked()).toEqual([]);
    void changes.refresh();
    git.releaseHead();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked()).toEqual(["readWorkHead"]);
    stop();
    await vi.advanceTimersByTimeAsync(REFRESH_MS * 2);
    expect(asked()).toEqual([]);
  });

  test("重なった差分の読みはいちばん新しい答えだけを出し、破棄したあとは反映しない", async () => {
    git.workHead = { head: HEAD, status: { count: 1, untracked: [], limited: false } };
    git.work = [change("a.txt")];
    await open();
    git.holdDiff = true;
    await changes.refresh();
    await settle();
    await changes.refresh();
    await settle();
    expect(git.heldDiff).toHaveLength(2);
    git.heldDiff[1]?.({ kind: "lines", lines: ["@@ -1 +1 @@", "+new"], cut: false });
    await settle();
    git.heldDiff[0]?.({ kind: "lines", lines: ["@@ -1 +1 @@", "+old"], cut: false });
    await settle();
    expect(changes.state.get().picked?.diff).toEqual({
      kind: "read",
      value: { kind: "lines", lines: ["@@ -1 +1 @@", "+new"], cut: false },
    });

    git.holdWork = true;
    void changes.refresh();
    await settle();
    changes.dispose();
    const before = git.calls.length;
    git.releaseWork();
    await settle();
    expect(git.calls.length).toBe(before);
  });
});
