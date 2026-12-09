import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type AbsolutePath, capped, type FilePlace, MAX_EXEC_BYTES, readAbsolutePath } from "./file.ts";
import { type CommitHash, findRepo, GitError, markOf, readCommit, readDiff, readLog, readTips, readWork, readWorkHead, type RefName } from "./git.ts";

// 手元の本物の git を、core と同じ答えの形で動かして確かめる。どの argv を頼んだかも見る。
// ほかの設定に左右されないように、手元の git の設定（~/.gitconfig など）は読ませない。

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Aoi",
  GIT_AUTHOR_EMAIL: "aoi@example.com",
  GIT_COMMITTER_NAME: "Aoi",
  GIT_COMMITTER_EMAIL: "aoi@example.com",
};

type Params = { readonly argv: readonly string[]; readonly on?: string };

function coreHere() {
  const calls: Params[] = [];
  /** 答え 1 つで返した標準出力のバイト数。 */
  const answers: number[] = [];
  const call = async (method: string, params: object) => {
    if (method !== "machine.exec") throw new Error(method);
    const { argv } = params as Params;
    calls.push(params as Params);
    const [program = "", ...args] = argv;
    // core と同じに、終わらないものは止める。止まる形を直し損ねても、テストが固まらない。
    const ran = spawnSync(program, args, { env: ENV, maxBuffer: 64 * 1024 * 1024, timeout: 10_000 });
    answers.push(ran.stdout.length);
    const result = { code: ran.status, signal: null, stdout: ran.stdout.toString("base64"), stderr: ran.stderr.toString("base64") };
    return { ...result, truncated: false, timed_out: (ran.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT", ms: 1 };
  };
  return { call, calls, answers };
}

let base: string;
let repo: FilePlace;
/** 手元で、テストの準備に git を動かす。 */
const git = (...args: string[]) => execFileSync("git", ["-C", repo.path, ...args], { env: ENV }).toString().trim();
const write = (name: string, text: string | Buffer) => {
  mkdirSync(join(repo.path, name, ".."), { recursive: true });
  writeFileSync(join(repo.path, name), text);
};
/** 決まった時刻でコミットする。`day` が大きいほど新しい。 */
const commit = (message: string, day: number) => {
  const date = `2026-01-${String(day).padStart(2, "0")}T10:00:00+09:00`;
  execFileSync("git", ["-C", repo.path, "commit", "-q", "--allow-empty", "-m", message], {
    env: { ...ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
  return git("rev-parse", "HEAD") as CommitHash;
};
const place = (path: string): FilePlace => ({ path: readAbsolutePath(path) as AbsolutePath, on: null });
const problemOf = (error: unknown) => (error instanceof GitError ? error.problem : error);

/** 出力が 8 MB で切れたと答える core。 */
function coreCut(stdout: string) {
  return {
    call: async (method: string) => {
      if (method !== "machine.exec") throw new Error(method);
      return { code: 0, signal: null, stdout: Buffer.from(stdout).toString("base64"), stderr: "", truncated: true, timed_out: false, ms: 1 };
    },
  };
}

/** git の前に、いつも付けるもの。`capped` の包みと、git にいつも渡す設定。 */
const FIXED = [
  ...capped([]),
  "git",
  "--no-optional-locks",
  "--literal-pathspecs",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "log.showSignature=false",
  "-C",
];

let first: CommitHash;
let feature: CommitHash;
let merge: CommitHash;

beforeAll(() => {
  // git は、シンボリックリンクをたどったパスを返す。
  base = realpathSync(mkdtempSync(join(tmpdir(), "herdr-git-")));
  repo = place(join(base, "repo"));
  mkdirSync(repo.path);
  git("init", "-q", "-b", "main");
  write("a.txt", "one\n");
  write("d/日本.txt", "に\n");
  git("add", ".");
  first = commit("初め", 1);
  git("tag", "v1");
  git("switch", "-q", "-c", "feature");
  write("a.txt", "one\nfeature\n");
  write("*.md", "star\n");
  write("plain.md", "plain\n");
  write("-n.txt", "dash\n");
  write("pixel.bin", Buffer.from([0, 1, 2, 0, 255]));
  git("add", ".");
  feature = commit("枝で足す\n\n本文の 1 行目\n本文の 2 行目", 3);
  git("switch", "-q", "main");
  write("b.txt", "bee\n");
  git("add", ".");
  commit("main で足す", 2);
  git("merge", "-q", "--no-ff", "-m", "feature を入れる", "feature");
  merge = git("rev-parse", "HEAD") as CommitHash;
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("リポジトリを探す", () => {
  test("中のフォルダから、いちばん上のフォルダを返す。フォルダは -C の次の 1 要素として渡す", async () => {
    const core = coreHere();
    expect(await findRepo(core.call, place(join(repo.path, "d")))).toEqual(repo);
    expect(core.calls).toEqual([{ argv: [...FIXED, join(repo.path, "d"), "rev-parse", "--show-toplevel"], timeout: 10 }]);
  });

  test("リポジトリの外なら noRepo。core の先のマシンなら、on を付けて頼む", async () => {
    const core = coreHere();
    const outside = place(base);
    expect(await findRepo(core.call, outside).catch(problemOf)).toBe("noRepo");
    const away = { path: repo.path, on: "server" };
    expect(await findRepo(core.call, away)).toEqual(away);
    expect(core.calls[1]).toMatchObject({ on: "server" });
  });
});

describe("5 秒ごとに見るもの", () => {
  test("HEAD・今のブランチ・すべての ref・変わったファイルの数を、3 つの軽いコマンドで読む", async () => {
    const core = coreHere();
    write("a.txt", "changed\n");
    write("new/one.txt", "1\n");
    write("new/two.txt", "2\n");
    git("mv", "b.txt", "bee.txt");
    try {
      const tips = await readTips(core.call, repo);
      expect(tips.head).toBe(merge);
      expect(tips.current).toBe("refs/heads/main");
      expect(tips.refs.map(({ name }) => name)).toEqual(["refs/heads/feature", "refs/heads/main", "refs/tags/v1"]);
      // 名前を変えたものは、元の名前も続くが、1 つと数える。印は、消したものと足したものに分ける。
      expect(tips.status).toEqual({
        count: 4,
        untracked: ["new/one.txt", "new/two.txt"],
        marks: new Map([
          ["a.txt", "M"],
          ["b.txt", "D"],
          ["bee.txt", "A"],
          ["new/one.txt", "A"],
          ["new/two.txt", "A"],
        ]),
        limited: false,
      });
      expect(core.calls.map(({ argv }) => argv.slice(FIXED.length + 1, FIXED.length + 2))).toEqual([["for-each-ref"], ["rev-parse"], ["status"]]);
    } finally {
      git("mv", "bee.txt", "b.txt");
      git("checkout", "--", "a.txt");
      rmSync(join(repo.path, "new"), { recursive: true });
    }
  });

  test("HEAD を切り離すと、今のブランチは null。まだコミットのないリポジトリは、HEAD も null", async () => {
    const core = coreHere();
    git("switch", "-q", "--detach", first);
    try {
      expect(await readTips(core.call, repo)).toMatchObject({ head: first, current: null });
    } finally {
      git("switch", "-q", "main");
    }
    const empty = place(join(base, "empty"));
    mkdirSync(empty.path);
    execFileSync("git", ["-C", empty.path, "init", "-q"], { env: ENV });
    expect(await readTips(core.call, empty)).toEqual({
      head: null,
      current: null,
      refs: [],
      status: { count: 0, untracked: [], marks: new Map(), limited: false },
    });
    expect(await readLog(core.call, empty, null)).toEqual([]);
  });

  test("readWorkHead は ref を読まずに HEAD と作業ツリーの状態を返す", async () => {
    const core = coreHere();
    write("fresh.txt", "hi\n");
    try {
      const work = await readWorkHead(core.call, repo);
      expect(work).toEqual({ head: merge, status: { count: 1, untracked: ["fresh.txt"], marks: new Map([["fresh.txt", "A"]]), limited: false } });
      expect(core.calls.map(({ argv }) => argv.slice(FIXED.length + 1, FIXED.length + 2))).toEqual([["rev-parse"], ["status"]]);
    } finally {
      rmSync(join(repo.path, "fresh.txt"));
    }
  });

  test("未追跡ファイルが多くて status が切れても、読めた分と limited を返す", async () => {
    // 256 KiB を超えるだけの未追跡ファイルを置く（.gitignore の前の node_modules を模す）。
    const crowded = place(join(base, "crowded"));
    mkdirSync(join(crowded.path, "pkg"), { recursive: true });
    execFileSync("git", ["-C", crowded.path, "init", "-q", "-b", "main"], { env: ENV });
    const name = "d".repeat(70);
    for (let i = 0; i < 4000; i++) writeFileSync(join(crowded.path, "pkg", `${name}-${String(i).padStart(4, "0")}.txt`), "x");
    const core = coreHere();

    const { head, status } = await readWorkHead(core.call, crowded);
    expect(head).toBeNull();
    expect(core.answers[1]).toBe(MAX_EXEC_BYTES + 1);
    expect(status.limited).toBe(true);
    // 読めた分だけ。途中で切れた最後の 1 件は捨てるので、残りはどれもちゃんとしたパス。
    expect(status.untracked.length).toBeGreaterThan(1000);
    expect(status.untracked.length).toBeLessThan(4000);
    expect(status.untracked.every((path) => path.startsWith("pkg/") && path.endsWith(".txt"))).toBe(true);
    expect(status.count).toBe(status.untracked.length);
    // git-graph が 5 秒ごとに読む status も同じ。
    expect((await readTips(core.call, crowded)).status.limited).toBe(true);
  });

  test("作業ツリーの状態は、パスごとの印も返す。名前の変更は、消したものと足したものに分ける", async () => {
    const marked = place(join(base, "marked-repo"));
    mkdirSync(marked.path);
    execFileSync("git", ["-C", marked.path, "init", "-q", "-b", "main"], { env: ENV });
    const run = (...args: string[]) => execFileSync("git", ["-C", marked.path, ...args], { env: ENV });
    const at = (name: string) => join(marked.path, name);
    for (const [name, text] of [
      ["kept.txt", "one\n"],
      ["gone.txt", "two\n"],
      ["renamed.txt", "three\n"],
    ] as const) {
      writeFileSync(at(name), text);
    }
    run("add", ".");
    run("commit", "-q", "-m", "first");
    writeFileSync(at("kept.txt"), "one\nchanged\n");
    rmSync(at("gone.txt"));
    run("mv", "renamed.txt", "moved.txt");
    writeFileSync(at("added.txt"), "four\n");
    run("add", "added.txt");
    writeFileSync(at("new.txt"), "five\n");

    const { status } = await readWorkHead(coreHere().call, marked);
    expect([...status.marks].toSorted()).toEqual(
      [
        ["added.txt", "A"],
        ["gone.txt", "D"],
        ["kept.txt", "M"],
        ["moved.txt", "A"],
        ["new.txt", "A"],
        ["renamed.txt", "D"],
      ].toSorted(),
    );
    expect(status.untracked).toEqual(["new.txt"]);
  });

  test.each([
    ["??", "A"],
    ["A ", "A"],
    ["AD", "A"],
    ["UU", "U"],
    ["DU", "U"],
    ["D ", "D"],
    [" D", "D"],
    ["M ", "M"],
    [" M", "M"],
    ["MM", "M"],
  ])("印は、アプリの files と同じ順で決める: %s は %s", (code, mark) => {
    expect(markOf(code)).toBe(mark);
  });

  test("index を書き換えない。リポジトリの設定の fsmonitor も動かさない", async () => {
    const marker = join(base, "fsmonitor-ran");
    const hook = join(base, "fsmonitor.sh");
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    chmodSync(hook, 0o755);
    git("config", "core.fsmonitor", hook);
    const index = join(repo.path, ".git/index");
    try {
      // 時刻だけが変わったファイルがあると、ふつうの git status は index を書き直す。
      const later = new Date(Date.now() + 60_000);
      utimesSync(join(repo.path, "a.txt"), later, later);
      const before = [readFileSync(index), statSync(index).mtimeMs];
      await readTips(coreHere().call, repo);
      expect([readFileSync(index), statSync(index).mtimeMs]).toEqual(before);
      expect(existsSync(marker)).toBe(false);
      // 確かめ方が正しいことを、ふつうの git status で見る。
      git("status", "--porcelain");
      expect(statSync(index).mtimeMs).not.toBe(before[1]);
      expect(existsSync(marker)).toBe(true);
    } finally {
      git("config", "--unset", "core.fsmonitor");
    }
  });
});

describe("履歴", () => {
  test("すべての ref の履歴を、新しい順に、親と ref の名前と一緒に読む", async () => {
    const core = coreHere();
    const commits = await readLog(core.call, repo, null);
    expect(commits.map(({ subject, refs }) => [subject, refs])).toEqual([
      ["feature を入れる", ["HEAD -> main"]],
      ["枝で足す", ["feature"]],
      ["main で足す", []],
      ["初め", ["tag: v1"]],
    ]);
    expect(commits[0]?.parents).toHaveLength(2);
    expect(commits[0]).toMatchObject({ hash: merge, short: merge.slice(0, 7), author: "Aoi" });
    expect(commits[3]).toMatchObject({ hash: first, parents: [], date: "2026-01-01 10:00" });
    const argv = core.calls[0]?.argv ?? [];
    expect(argv.slice(FIXED.length + 1)).toEqual([
      "log",
      "--exclude=refs/stash",
      "--all",
      "--date-order",
      "--max-count=400",
      "-z",
      "--date=format:%Y-%m-%d %H:%M",
      "--format=%H%x1f%P%x1f%h%x1f%D%x1f%an%x1f%ad%x1f%s",
      "--",
    ]);
  });

  test("ブランチで絞るときは、refs/ で始まる名前のまま渡す", async () => {
    const core = coreHere();
    const commits = await readLog(core.call, repo, "refs/heads/feature" as RefName);
    expect(commits.map(({ subject }) => subject)).toEqual(["枝で足す", "初め"]);
    expect(core.calls[0]?.argv.slice(FIXED.length + 1, FIXED.length + 4)).toEqual(["log", "refs/heads/feature", "--date-order"]);
  });

  test("stash は出さない", async () => {
    write("a.txt", "stashed\n");
    git("stash", "-q");
    try {
      const commits = await readLog(coreHere().call, repo, null);
      expect(commits.some(({ subject }) => subject.includes("WIP"))).toBe(false);
      expect(commits).toHaveLength(4);
    } finally {
      git("stash", "drop", "-q");
    }
  });
});

describe("コミットの中身と差分", () => {
  test("メッセージと、変わったファイルの状態と行の数。バイナリは数えない", async () => {
    const { info, changes } = await readCommit(coreHere().call, repo, feature);
    expect(info).toEqual({ hash: feature, author: "Aoi <aoi@example.com>", date: "2026-01-03 10:00", message: "枝で足す\n\n本文の 1 行目\n本文の 2 行目" });
    expect(changes).toEqual([
      { status: "A", path: "*.md", lines: { added: 1, deleted: 0 } },
      { status: "A", path: "-n.txt", lines: { added: 1, deleted: 0 } },
      { status: "M", path: "a.txt", lines: { added: 1, deleted: 0 } },
      { status: "A", path: "pixel.bin", lines: null },
      { status: "A", path: "plain.md", lines: { added: 1, deleted: 0 } },
    ]);
  });

  test("マージは、1 つ目の親との差を出す", async () => {
    const { changes } = await readCommit(coreHere().call, repo, merge);
    expect(changes.map(({ path }) => path)).toEqual(["*.md", "-n.txt", "a.txt", "pixel.bin", "plain.md"]);
  });

  test("ファイルのパスは、パターンではなく文字どおりに、-- のあとに渡す", async () => {
    const core = coreHere();
    const star = await readDiff(core.call, repo, feature, { status: "A", path: "*.md", lines: null });
    expect(star).toEqual({ kind: "lines", lines: ["@@ -0,0 +1 @@", "+star"], cut: false });
    expect(core.calls[0]?.argv.slice(-3)).toEqual([feature, "--", "*.md"]);
    const dash = await readDiff(core.call, repo, feature, { status: "A", path: "-n.txt", lines: null });
    expect(dash).toEqual({ kind: "lines", lines: ["@@ -0,0 +1 @@", "+dash"], cut: false });
    expect(await readDiff(core.call, repo, feature, { status: "A", path: "pixel.bin", lines: null })).toEqual({ kind: "binary" });
    expect(await readDiff(core.call, repo, feature, { status: "A", path: "b.txt", lines: null })).toEqual({ kind: "none" });
  });

  test("まだコミットしていない変更と、git に入れていないファイルの差分。入れ子のリポジトリは差分を出さない", async () => {
    const core = coreHere();
    write("a.txt", "one\nfeature\nwork\n");
    write("loose.txt", "loose\n");
    mkdirSync(join(repo.path, "inner"));
    execFileSync("git", ["-C", join(repo.path, "inner"), "init", "-q"], { env: ENV });
    try {
      const { status } = await readTips(core.call, repo);
      expect(status.untracked).toEqual(["inner/", "loose.txt"]);
      const { changes } = await readWork(core.call, repo, status.untracked);
      expect(changes).toEqual([
        { status: "M", path: "a.txt", lines: { added: 1, deleted: 0 } },
        { status: "?", path: "inner/", lines: null },
        { status: "?", path: "loose.txt", lines: null },
      ]);
      const [modified, nested, loose] = changes;
      expect(await readDiff(core.call, repo, "work", modified as never)).toMatchObject({ kind: "lines", lines: ["@@ -1,2 +1,3 @@", " one", " feature", "+work"] });
      expect(await readDiff(core.call, repo, "work", loose as never)).toEqual({ kind: "lines", lines: ["@@ -0,0 +1 @@", "+loose"], cut: false });
      expect(await readDiff(core.call, repo, "work", nested as never)).toEqual({ kind: "nested" });
    } finally {
      git("checkout", "--", "a.txt");
      rmSync(join(repo.path, "loose.txt"));
      rmSync(join(repo.path, "inner"), { recursive: true });
    }
  });

  test("まだ git に入れていない、ふつうでないファイルは開かず、- という名前も標準入力と取り違えない", async () => {
    const fifo = join(repo.path, "myfifo");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    writeFileSync(join(repo.path, "-"), "dash\n");
    try {
      const core = coreHere();
      // 開くと、書く側が来るまで止まる。
      expect(await readDiff(core.call, repo, "work", { status: "?", path: "myfifo", lines: null })).toEqual({ kind: "notFile" });
      expect(await readDiff(core.call, repo, "work", { status: "?", path: "-", lines: null })).toEqual({
        kind: "lines",
        lines: ["@@ -0,0 +1 @@", "+dash"],
        cut: false,
      });
    } finally {
      rmSync(fifo, { force: true });
      rmSync(join(repo.path, "-"), { force: true });
    }
  });

  test("リポジトリの設定にある外の diff と textconv を動かさない", async () => {
    const marker = join(base, "driver-ran");
    write(".gitattributes", "*.txt diff=evil\n");
    git("config", "diff.evil.textconv", `touch '${marker}'; cat`);
    git("config", "diff.evil.command", `touch '${marker}'; true`);
    try {
      const core = coreHere();
      await readCommit(core.call, repo, feature);
      await readDiff(core.call, repo, feature, { status: "M", path: "a.txt", lines: null });
      expect(existsSync(marker)).toBe(false);
      // 確かめ方が正しいことを、ふつうの git show で見る。
      git("show", feature, "--", "a.txt");
      expect(existsSync(marker)).toBe(true);
    } finally {
      git("config", "--remove-section", "diff.evil");
      rmSync(join(repo.path, ".gitattributes"));
    }
  });

  test("リポジトリの設定にある log.showSignature で、署名を確かめるプログラムを動かさない", async () => {
    const marker = join(base, "gpg-ran");
    const fakeGpg = join(base, "fake-gpg.sh");
    writeFileSync(
      fakeGpg,
      [
        "#!/bin/sh",
        `touch '${marker}'`,
        'case "$*" in',
        "  *--verify*)",
        '    echo "gpg: にせの署名を確かめた" >&2',
        "    exit 0;;",
        "esac",
        `printf '%s\\n' '-----BEGIN PGP SIGNATURE-----' '' 'AAAA' '-----END PGP SIGNATURE-----'`,
        'echo "[GNUPG:] SIG_CREATED C" >&2',
        "exit 0",
      ].join("\n"),
    );
    chmodSync(fakeGpg, 0o755);
    // main を変えずに、署名付きのコミットだけの枝を作る。
    git("config", "gpg.program", fakeGpg);
    git("switch", "-q", "-c", "signed");
    const date = "2026-01-09T10:00:00+09:00";
    execFileSync("git", ["-C", repo.path, "commit", "-q", "-S", "--allow-empty", "-m", "署名つき"], {
      env: { ...ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    const signed = git("rev-parse", "HEAD") as CommitHash;
    git("config", "log.showSignature", "true");
    rmSync(marker, { force: true });
    try {
      const core = coreHere();
      const log = await readLog(core.call, repo, "refs/heads/signed" as RefName);
      expect(log[0]).toMatchObject({ hash: signed, subject: "署名つき", author: "Aoi" });
      const { info } = await readCommit(core.call, repo, signed);
      expect(info).toMatchObject({ author: "Aoi <aoi@example.com>", date: "2026-01-09 10:00", message: "署名つき" });
      expect(existsSync(marker)).toBe(false);
      // 確かめ方が正しいことを、設定をそのまま効かせた git log で見る。
      git("log", "-1");
      expect(existsSync(marker)).toBe(true);
    } finally {
      git("switch", "-q", "main");
      git("branch", "-q", "-D", "signed");
      git("config", "--unset", "log.showSignature");
      git("config", "--unset", "gpg.program");
    }
  });

  test("8 MB で切れた差分は、切れた印を付けて、届いた分を出す", async () => {
    const diff = await readDiff(coreCut("@@ -0,0 +1 @@\n+huge\n").call, repo, "work", { status: "A", path: "huge.bin", lines: null });
    expect(diff).toEqual({ kind: "lines", lines: ["@@ -0,0 +1 @@", "+huge"], cut: true });
  });

  test("切れた履歴は読み違えないように断る。切れた変更の一覧は、読めた分と limited を返す", async () => {
    const cut = coreCut("deadbeef\0").call;
    expect(await readLog(cut, repo, null).catch(problemOf)).toBe("failed");
    // 最後の 1 件は途中で切れているので捨てる。
    const raw = ":100644 100644 1111111 2222222 M\0a.txt\0:100644 100644 3333333 4444444 M\0b.t";
    expect(await readWork(coreCut(raw).call, repo, [])).toEqual({ changes: [{ status: "M", path: "a.txt", lines: null }], limited: true });
  });

  test("名前の変更は --no-renames で削除と追加に分かれ、どちらも差分を読める", async () => {
    const core = coreHere();
    git("mv", "b.txt", "moved.txt");
    try {
      const { status } = await readWorkHead(core.call, repo);
      const { changes } = await readWork(core.call, repo, status.untracked);
      expect(changes).toEqual([
        { status: "D", path: "b.txt", lines: { added: 0, deleted: 1 } },
        { status: "A", path: "moved.txt", lines: { added: 1, deleted: 0 } },
      ]);
      const [removed, added] = changes;
      expect(await readDiff(core.call, repo, "work", removed as never)).toEqual({ kind: "lines", lines: ["@@ -1 +0,0 @@", "-bee"], cut: false });
      expect(await readDiff(core.call, repo, "work", added as never)).toEqual({ kind: "lines", lines: ["@@ -0,0 +1 @@", "+bee"], cut: false });
    } finally {
      git("mv", "moved.txt", "b.txt");
    }
  });

  test("まだコミットのないリポジトリでも、追加したファイルと未追跡ファイルの一覧と差分を読める", async () => {
    const fresh = place(join(base, "fresh-repo"));
    mkdirSync(fresh.path);
    execFileSync("git", ["-C", fresh.path, "init", "-q", "-b", "main"], { env: ENV });
    writeFileSync(join(fresh.path, "staged.txt"), "one\n");
    execFileSync("git", ["-C", fresh.path, "add", "staged.txt"], { env: ENV });
    writeFileSync(join(fresh.path, "staged.txt"), "one\ntwo\n");
    writeFileSync(join(fresh.path, "untracked.txt"), "hi\n");
    const core = coreHere();
    const { head, status } = await readWorkHead(core.call, fresh);
    expect(head).toBeNull();
    const { changes } = await readWork(core.call, fresh, status.untracked, false);
    expect(changes).toEqual([
      { status: "A", path: "staged.txt", lines: { added: 2, deleted: 0 } },
      { status: "?", path: "untracked.txt", lines: null },
    ]);
    const [staged, untracked] = changes;
    expect(await readDiff(core.call, fresh, "work", staged as never, false)).toEqual({
      kind: "lines",
      lines: ["@@ -0,0 +1,2 @@", "+one", "+two"],
      cut: false,
    });
    expect(await readDiff(core.call, fresh, "work", untracked as never, false)).toEqual({
      kind: "lines",
      lines: ["@@ -0,0 +1 @@", "+hi"],
      cut: false,
    });
  });

  test("大きすぎる差分は、core が 8 MB まで返す前に、マシンの側で切る", async () => {
    // 上限の倍を超える差分を作る。core は 8 MB まで返せるが、そこまで頼んでいないことを、答えの大きさで見る。
    const line = `${"x".repeat(78)}\n`;
    write("huge.txt", line.repeat(Math.ceil((MAX_EXEC_BYTES * 2) / line.length)));
    git("add", "huge.txt");
    try {
      const core = coreHere();
      const diff = await readDiff(core.call, repo, "work", { status: "A", path: "huge.txt", lines: null });
      expect(diff.kind === "lines" && diff.cut).toBe(true);
      // 切れたことがわかるように、上限より 1 バイトだけ多く通す。
      expect(Math.max(...core.answers)).toBe(MAX_EXEC_BYTES + 1);
    } finally {
      git("rm", "-q", "--cached", "huge.txt");
      rmSync(join(repo.path, "huge.txt"));
    }
  });

  test("長い差分は、決まった行で切る", async () => {
    write("long.txt", `${Array.from({ length: 6000 }, (_, i) => `line ${i}`).join("\n")}\n`);
    git("add", "long.txt");
    try {
      const diff = await readDiff(coreHere().call, repo, "work", { status: "A", path: "long.txt", lines: null });
      expect(diff.kind === "lines" && [diff.lines.length, diff.cut, diff.lines[1]]).toEqual([5000, true, "+line 0"]);
    } finally {
      git("rm", "-q", "--cached", "long.txt");
      rmSync(join(repo.path, "long.txt"));
    }
  });
});
