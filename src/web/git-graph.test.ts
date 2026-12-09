import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type AbsolutePath,
  type Change,
  type Commit,
  type CommitHash,
  type Diff,
  type DiffAt,
  DisconnectedError,
  type FilePlace,
  GitError,
  type RefName,
  readAbsolutePath,
  type Tips,
  type WorkStatus,
} from "../protocol/index.ts";
import { chipsOf, GitGraph, type GitSource, REFRESH_MS, WORK } from "./git-graph.ts";

const hash = (n: number) => n.toString(16).padStart(40, "0") as CommitHash;
const ref = (name: string) => name as RefName;
const folder: FilePlace = { path: readAbsolutePath("/home/me/app/src") as AbsolutePath, on: null };
const root: FilePlace = { path: readAbsolutePath("/home/me/app") as AbsolutePath, on: null };
const commit = (n: number, parents: number[], subject: string, refs: string[] = []): Commit => ({
  hash: hash(n),
  parents: parents.map(hash),
  short: hash(n).slice(-7),
  refs,
  subject,
  author: n % 2 ? "Aoi" : "Ren",
  date: `2026-01-0${n} 10:00`,
});
const change = (path: string): Change => ({ status: "M", path, lines: { added: 1, deleted: 0 } });

/** main（3 → 2 → 1）と、1 から分かれた side（4）。 */
const HISTORY = [commit(4, [1], "枝の作業", ["side", "origin/side"]), commit(3, [2], "直す", ["HEAD -> main", "origin/main"]), commit(2, [1], "足す"), commit(1, [], "初め", ["tag: v1"])];
const REFS = [
  { name: ref("refs/heads/main"), target: hash(3) },
  { name: ref("refs/heads/side"), target: hash(4) },
  { name: ref("refs/remotes/origin/HEAD"), target: hash(3) },
  { name: ref("refs/remotes/origin/main"), target: hash(3) },
  { name: ref("refs/remotes/origin/side"), target: hash(4) },
  { name: ref("refs/tags/v1"), target: hash(1) },
];

/** テストが置く作業ツリーの状態。パスごとの印は git-graph では使わないので、空にする。 */
const statusOf = (count: number, untracked: readonly string[] = [], limited = false): WorkStatus => ({ count, untracked, marks: new Map(), limited });

/** 頼まれたことを覚えて、決めた答えを返す git。`hold` の間は、readTips の答えを止める。 */
class FakeGit implements GitSource {
  readonly calls: string[] = [];
  repo: FilePlace | Error = root;
  tips: Tips | Error = { head: hash(3), current: ref("refs/heads/main"), refs: REFS, status: statusOf(0, []) };
  history: readonly Commit[] = HISTORY;
  work: readonly Change[] = [change("a.txt")];
  held: (() => void)[] = [];
  hold = false;
  /** `readWork` と `readDiff` も、テストが答えるまで待たせる。 */
  heldWork: (() => void)[] = [];
  holdWork = false;
  heldDiff: ((diff: Diff) => void)[] = [];
  holdDiff = false;

  async findRepo(asked: FilePlace) {
    this.calls.push(`findRepo ${asked.path}`);
    if (this.repo instanceof Error) throw this.repo;
    return this.repo;
  }

  async readTips() {
    this.calls.push("readTips");
    if (this.hold) await new Promise<void>((resolve) => this.held.push(resolve));
    if (this.tips instanceof Error) throw this.tips;
    return this.tips;
  }

  async readLog(_repo: FilePlace, branch: RefName | null) {
    this.calls.push(`readLog ${branch ?? "all"}`);
    return branch === "refs/heads/side" ? this.history.filter(({ subject }) => subject !== "直す" && subject !== "足す") : this.history;
  }

  async readCommit(_repo: FilePlace, at: CommitHash) {
    this.calls.push(`readCommit ${at.slice(-1)}`);
    const info = { hash: at, author: "Aoi <aoi@example.com>", date: "2026-01-03 10:00", message: "直す" };
    return { info, changes: [change("a.txt"), change("b.txt")] };
  }

  async readWork(_repo: FilePlace, untracked: readonly string[]) {
    this.calls.push(`readWork ${untracked.join(",")}`);
    if (this.holdWork) await new Promise<void>((resolve) => this.heldWork.push(resolve));
    return { changes: this.work, limited: false };
  }

  async readDiff(_repo: FilePlace, at: DiffAt, { path }: Change) {
    this.calls.push(`readDiff ${at === WORK ? WORK : at.slice(-1)} ${path}`);
    if (this.holdDiff) return await new Promise<Diff>((resolve) => this.heldDiff.push(resolve));
    return { kind: "lines" as const, lines: ["@@ -1 +1 @@", `+${path}`], cut: false };
  }

  setTips(change: Partial<Tips>): void {
    if (!(this.tips instanceof Error)) this.tips = { ...this.tips, ...change };
  }

  release(): void {
    this.hold = false;
    for (const resolve of this.held.splice(0)) resolve();
  }

  releaseWork(): void {
    this.holdWork = false;
    for (const resolve of this.heldWork.splice(0)) resolve();
  }
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("git-graph", () => {
  let git: FakeGit;
  let graph: GitGraph;
  let stop: () => void;
  const rows = () => {
    const shown = graph.state.get().graph;
    return shown.kind === "read" ? shown.rows : [];
  };
  const subjects = () => rows().map(({ subject }) => subject);
  /** 前に見てから、頼まれたこと。 */
  let seen = 0;
  const asked = () => {
    const fresh = git.calls.slice(seen);
    seen = git.calls.length;
    return fresh;
  };
  const open = async () => {
    stop = graph.open();
    await settle();
  };

  beforeEach(() => {
    git = new FakeGit();
    graph = new GitGraph(git, folder);
    seen = 0;
    stop = () => {};
  });

  afterEach(() => {
    stop();
    graph.dispose();
    vi.useRealTimers();
  });

  test("見せ始めると、リポジトリを探して、HEAD・ref・変わったファイルを見て、log を読む。行に枝の線と印が付く", async () => {
    await open();
    expect(asked()).toEqual(["findRepo /home/me/app/src", "readTips", "readLog all"]);
    const state = graph.state.get();
    expect(state.root).toBe("/home/me/app");
    expect(state.branches.map(({ name, remote }) => [name, remote])).toEqual([
      ["main", false],
      ["side", false],
      ["origin/main", true],
      ["origin/side", true],
    ]);
    expect(rows().map(({ subject, lane, kind }) => [subject, lane, kind])).toEqual([
      ["枝の作業", 0, "commit"],
      ["直す", 1, "commit"],
      ["足す", 1, "commit"],
      ["初め", 0, "commit"],
    ]);
    expect(rows()[1]?.chips).toEqual([{ kind: "branch", text: "main", head: true, remotes: ["origin"] }]);
    expect(rows()[3]?.chips).toEqual([{ kind: "tag", text: "v1" }]);
  });

  test("読み直しで HEAD も ref も変わっていなければ、log を読まない。ref が動いたら読む", async () => {
    await open();
    asked();
    await graph.refresh();
    expect(asked()).toEqual(["readTips"]);
    const before = graph.state.get().graph;
    git.setTips({ refs: REFS.map((each) => (each.name === "refs/heads/side" ? { ...each, target: hash(5) } : each)) });
    git.history = [commit(5, [4], "枝の続き", ["side"]), ...HISTORY];
    await graph.refresh();
    expect(asked()).toEqual(["readTips", "readLog all"]);
    expect(subjects()[0]).toBe("枝の続き");
    expect(graph.state.get().graph).not.toBe(before);
  });

  test("変わったファイルの数だけが変わったら、log を読まずに、まだコミットしていない変更の行を、HEAD の上に出す", async () => {
    await open();
    asked();
    git.setTips({ status: statusOf(2, ["new.txt"]) });
    await graph.refresh();
    expect(asked()).toEqual(["readTips"]);
    const [work, side, head] = rows();
    expect(work).toMatchObject({ id: WORK, kind: "work", subject: "Uncommitted changes (2)", lane: 0, bottom: [{ from: 0, to: 0, color: 0 }] });
    // 新しいほかの枝は、隣の列に出て、HEAD は変更の行と同じ列に続く。
    expect([side?.lane, head?.lane]).toEqual([1, 0]);
    git.setTips({ status: statusOf(0, []) });
    await graph.refresh();
    expect(subjects()[0]).toBe("枝の作業");
    expect(asked()).toEqual(["readTips"]);
  });

  test("ブランチで絞ると、その ref で log を読む。今のブランチでなければ、まだコミットしていない変更の行は出さない。消えたら、すべてに戻す", async () => {
    git.setTips({ status: statusOf(1, []) });
    await open();
    expect(subjects()[0]).toBe("Uncommitted changes (1)");
    asked();
    graph.chooseBranch(ref("refs/heads/side"));
    await settle();
    expect(asked()).toEqual(["readTips", "readLog refs/heads/side"]);
    expect(subjects()).toEqual(["枝の作業", "初め"]);

    git.setTips({ refs: REFS.filter(({ name }) => name !== "refs/heads/side") });
    await graph.refresh();
    await settle();
    expect(graph.state.get().branch).toBeNull();
    expect(asked()).toEqual(["readTips", "readTips", "readLog all"]);
    expect(subjects()[0]).toBe("Uncommitted changes (1)");
  });

  test("行を押すと中身を読み、ファイルを押すと差分を読む。戻ると一覧、もう一度戻ると閉じる。同じ行を押しても閉じる", async () => {
    await open();
    asked();
    graph.pick(hash(3));
    expect(graph.state.get().picked?.detail).toEqual({ kind: "reading" });
    await settle();
    const picked = graph.state.get().picked;
    expect(picked?.detail.kind === "read" && picked.detail.value.changes.map(({ path }) => path)).toEqual(["a.txt", "b.txt"]);
    graph.openFile(change("b.txt"));
    await settle();
    expect(graph.state.get().picked?.file?.diff).toEqual({ kind: "read", value: { kind: "lines", lines: ["@@ -1 +1 @@", "+b.txt"], cut: false } });
    expect(asked()).toEqual(["readCommit 3", "readDiff 3 b.txt"]);
    graph.back();
    expect(graph.state.get().picked).toMatchObject({ id: hash(3), file: null });
    graph.back();
    expect(graph.state.get().picked).toBeNull();
    graph.pick(hash(2));
    graph.pick(hash(2));
    expect(graph.state.get().picked).toBeNull();
  });

  test("まだコミットしていない変更を選んでいる間は、読み直すたびに中身と差分も読み直す。一覧から消えたファイルの差分は閉じる", async () => {
    git.setTips({ status: statusOf(2, ["new.txt"]) });
    git.work = [change("a.txt"), { status: "?", path: "new.txt", lines: null }];
    await open();
    graph.pick(WORK);
    await settle();
    graph.openFile(change("a.txt"));
    await settle();
    asked();
    await graph.refresh();
    await settle();
    expect(asked()).toEqual(["readTips", "readWork new.txt", `readDiff ${WORK} a.txt`]);
    git.work = [{ status: "?", path: "new.txt", lines: null }];
    await graph.refresh();
    await settle();
    expect(graph.state.get().picked).toMatchObject({ id: WORK, file: null });
  });

  test("選んでいたコミットが、履歴からなくなったら閉じる", async () => {
    await open();
    graph.pick(hash(4));
    await settle();
    git.setTips({ refs: REFS.filter(({ name }) => !name.endsWith("side")) });
    git.history = HISTORY.slice(1);
    await graph.refresh();
    expect(graph.state.get().picked).toBeNull();
  });

  test("マシンにつながっていなければ、前の履歴を出したまま、つながっていないと出す。次に読めたら消す", async () => {
    await open();
    git.tips = new DisconnectedError("切れた");
    await graph.refresh();
    expect(graph.state.get()).toMatchObject({ offline: true, graph: { kind: "read" } });
    expect(subjects()).toHaveLength(4);
    git.tips = new FakeGit().tips;
    await graph.refresh();
    expect(graph.state.get().offline).toBe(false);
  });

  test("初めからつながっていなければ、そう出す", async () => {
    git.repo = new DisconnectedError("切れた");
    await open();
    expect(graph.state.get().graph).toEqual({ kind: "failed", problem: "offline", message: "" });
  });

  test("リポジトリでなければ noRepo と git のわけを出し、次の読み直しで、また探す", async () => {
    git.repo = new GitError("noRepo", "fatal: not a git repository");
    await open();
    expect(graph.state.get().graph).toEqual({ kind: "failed", problem: "noRepo", message: "fatal: not a git repository" });
    git.repo = root;
    asked();
    await graph.refresh();
    expect(asked()).toEqual(["findRepo /home/me/app/src", "readTips", "readLog all"]);
    expect(subjects()).toHaveLength(4);
  });

  test("次と前で、上下の行を順に選ぶ。検索しているときは合う行だけを選び、端で反対の端に回る", async () => {
    await open();
    const picked = () => graph.state.get().picked?.id;
    graph.step(1);
    expect(picked()).toBe(hash(4));
    graph.step(1);
    expect(picked()).toBe(hash(3));
    graph.step(-1);
    graph.step(-1);
    // 検索していなければ、端で止まる。
    expect(picked()).toBe(hash(4));
    // Ren が作ったのは、4 と 2。
    graph.search("REN");
    graph.step(1);
    expect(picked()).toBe(hash(2));
    graph.step(1);
    expect(picked()).toBe(hash(4));
    graph.search("v1");
    graph.step(-1);
    expect(picked()).toBe(hash(1));
  });

  test("5 秒ごとの読み直しは、前の回が終わっていなければ飛ばす。人が頼んだ読み直しは、終わってからする", async () => {
    vi.useFakeTimers();
    stop = graph.open();
    await vi.advanceTimersByTimeAsync(0);
    asked();
    git.hold = true;
    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    expect(asked()).toEqual(["readTips"]);
    await vi.advanceTimersByTimeAsync(REFRESH_MS * 2);
    expect(asked()).toEqual([]);
    graph.chooseBranch(ref("refs/heads/side"));
    git.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked()).toEqual(["readTips", "readLog refs/heads/side"]);
  });

  test("見せている間だけ、5 秒ごとに読み直す", async () => {
    vi.useFakeTimers();
    stop = graph.open();
    await vi.advanceTimersByTimeAsync(0);
    asked();
    await vi.advanceTimersByTimeAsync(REFRESH_MS);
    expect(asked()).toEqual(["readTips"]);
    stop();
    await vi.advanceTimersByTimeAsync(REFRESH_MS * 2);
    expect(asked()).toEqual([]);
  });
});

describe("読み終えた答えの行き先", () => {
  let git: FakeGit;
  let graph: GitGraph;
  let stop: () => void;
  const diffCalls = () => git.calls.filter((call) => call.startsWith("readDiff")).length;

  /** まだコミットしていない変更を選び、その中のファイルの差分まで開く。 */
  const openWorkFile = async () => {
    git.setTips({ status: statusOf(1, []) });
    stop = graph.open();
    await settle();
    graph.pick(WORK);
    await settle();
    graph.openFile(change("a.txt"));
    await settle();
  };

  beforeEach(() => {
    git = new FakeGit();
    graph = new GitGraph(git, folder);
    stop = () => {};
  });

  afterEach(() => {
    stop();
    graph.dispose();
  });

  test("破棄したあとに読み終えても、state に入れず、次の読みも動かさない", async () => {
    await openWorkFile();
    const before = diffCalls();
    git.holdWork = true;
    void graph.refresh();
    await settle();
    graph.dispose();
    git.releaseWork();
    await settle();
    expect(diffCalls()).toBe(before);
  });

  test("重なった差分の読みは、いちばん新しい答えだけを出す。古い答えは捨てる", async () => {
    await openWorkFile();
    git.holdDiff = true;
    await graph.refresh();
    await settle();
    await graph.refresh();
    await settle();
    expect(git.heldDiff.length).toBe(2);

    // 逆の順に答えが返る。
    git.heldDiff[1]?.({ kind: "lines", lines: ["@@ -1 +1 @@", "+新しい"], cut: false });
    await settle();
    git.heldDiff[0]?.({ kind: "lines", lines: ["@@ -1 +1 @@", "+古い"], cut: false });
    await settle();
    expect(graph.state.get().picked?.file?.diff).toEqual({
      kind: "read",
      value: { kind: "lines", lines: ["@@ -1 +1 @@", "+新しい"], cut: false },
    });
  });
});

describe("ref の印", () => {
  const locals = new Set(["main", "feature/x"]);
  const remotes = new Set(["origin/main", "origin/feature/x", "upstream/main", "origin/old"]);

  test("ローカルのブランチと、同じ名前のリモートのブランチを 1 つにまとめる。タグと、まとめなかったリモートは後ろ", () => {
    expect(chipsOf(["HEAD -> main", "origin/main", "upstream/main", "tag: v2", "origin/old"], locals, remotes)).toEqual([
      { kind: "branch", text: "main", head: true, remotes: ["origin", "upstream"] },
      { kind: "tag", text: "v2" },
      { kind: "remote", text: "origin/old" },
    ]);
  });

  test("名前に / を含むローカルのブランチも、リモートとまとめる。HEAD そのものと origin/HEAD は出さない", () => {
    expect(chipsOf(["HEAD", "feature/x", "origin/feature/x", "origin/HEAD"], locals, remotes)).toEqual([
      { kind: "branch", text: "feature/x", head: false, remotes: ["origin"] },
    ]);
  });
});
