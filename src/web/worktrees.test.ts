import { describe, expect, test } from "vitest";
import { type ExecResult, readLayout } from "../protocol/index.ts";
import { terminal } from "./test/fake-hub.ts";
import {
  addArgv,
  ago,
  branchProblem,
  checkRefArgv,
  createWorktree,
  type Exec,
  filterCheckouts,
  folderName,
  listCheckouts,
  readCheckouts,
  readRepo,
  spaceOfCheckout,
  tilde,
  worktreePath,
} from "./worktrees.ts";

const ok = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false, truncated: false });
const failed = { code: 128, stdout: "", stderr: "fatal: not a git repository", timedOut: false, truncated: false };

describe("リポジトリ", () => {
  test("元のチェックアウトと、その名前", () => {
    expect(readRepo(ok("/home/me/wt/x\n"), ok("/home/me/code/app/.git\n"))).toEqual({ top: "/home/me/wt/x", main: "/home/me/code/app", name: "app" });
  });

  test("隠した bare のリポジトリは、その project の名前", () => {
    expect(readRepo(ok("/p/main\n"), ok("/p/.bare\n"))?.name).toBe("p");
  });

  test("git の外なら null", () => {
    expect(readRepo(failed, failed)).toBeNull();
  });

  test("出力が途中で切れていたら、切れたパスを使わずに null", () => {
    const cut = (stdout: string) => ({ ...ok(stdout), truncated: true });
    expect(readRepo(cut("/home/me/wt/x\n"), ok("/home/me/code/app/.git\n"))).toBeNull();
    expect(readRepo(ok("/home/me/wt/x\n"), cut("/home/me/code/app/.git\n"))).toBeNull();
  });

  test("git の外ではない失敗（safe.directory など）は、git の言葉のまま伝える", () => {
    const dubious = { ...failed, stderr: "fatal: detected dubious ownership in repository at '/code/app'" };
    expect(thrownBy(() => readRepo(dubious, dubious))).toBe("fatal: detected dubious ownership in repository at '/code/app'");
    const noWorkTree = { ...failed, stderr: "fatal: this operation must be run in a work tree" };
    expect(thrownBy(() => readRepo(ok("/code/app\n"), noWorkTree))).toBe("fatal: this operation must be run in a work tree");
  });

  test("何も言わずに失敗したら、動かした git を伝える", () => {
    const quiet = { ...failed, stderr: "" };
    expect(thrownBy(() => readRepo(quiet, quiet))).toBe("git rev-parse --show-toplevel failed.");
    expect(thrownBy(() => readRepo(ok("/code/app\n"), quiet))).toBe("git rev-parse --git-common-dir failed.");
  });

  test("長すぎる言葉は切って伝える", () => {
    const long = { ...failed, stderr: `fatal: ${"x".repeat(500)}` };
    const message = thrownBy(() => readRepo(long, long));
    expect(message).toHaveLength(301);
    expect(message.endsWith("…")).toBe(true);
  });
});

/** `run` が投げた言葉。投げなければ落とす。 */
function thrownBy(run: () => unknown): string {
  try {
    run();
  } catch (thrown) {
    return thrown instanceof Error ? thrown.message : String(thrown);
  }
  throw new Error("投げるはずのものが、投げなかった。");
}

describe("ブランチの名前", () => {
  test("空と、- で始まる名前は、git に渡す前に断る", () => {
    expect(branchProblem("")).toBe("Enter a branch name.");
    expect(branchProblem("-b")).toContain("Don't start it with");
    expect(branchProblem("--upload-pack=x")).not.toBeNull();
    expect(branchProblem("feat/x")).toBeNull();
  });

  test("名前は、argv の 1 つの要素としてだけ渡す", () => {
    expect(checkRefArgv("a b; rm -rf ~")).toEqual(["git", "check-ref-format", "--branch", "a b; rm -rf ~"]);
    expect(addArgv("feat/x", "/h/.herdr/worktrees/app/feat-x", false)).toEqual(["git", "worktree", "add", "-b", "feat/x", "/h/.herdr/worktrees/app/feat-x", "HEAD"]);
    expect(addArgv("feat/x", "/h/.herdr/worktrees/app/feat-x", true)).toEqual(["git", "worktree", "add", "/h/.herdr/worktrees/app/feat-x", "feat/x"]);
  });

  test("フォルダの名前は、アプリと同じ直し方", () => {
    expect(folderName("feat/new menu")).toBe("feat-new-menu");
    expect(folderName("日本語/ブランチ")).toBe("日本語-ブランチ");
    expect(folderName("--x--")).toBe("x");
  });

  test("記号だけの名前と、. や .. は、元の名前から作った番号にする", () => {
    expect(folderName("///")).toMatch(/^branch-[0-9a-f]{8}$/);
    expect(folderName("..")).toMatch(/^branch-[0-9a-f]{8}$/);
    expect(folderName(".")).toMatch(/^branch-[0-9a-f]{8}$/);
    expect(folderName("//")).not.toBe(folderName("///"));
  });

  test("置く場所は、ホームの .herdr/worktrees の、リポジトリの名前の下", () => {
    expect(worktreePath("/home/me/", { top: "/a", main: "/a", name: "app" }, "feat/x")).toBe("/home/me/.herdr/worktrees/app/feat-x");
  });
});

describe("チェックアウトの一覧", () => {
  const LIST = [
    "worktree /code/app",
    "HEAD 1111",
    "branch refs/heads/main",
    "",
    "worktree /wt/app/old",
    "HEAD 2222",
    "branch refs/heads/old",
    "",
    "worktree /wt/app/new",
    "HEAD 3333",
    "branch refs/heads/feat/new",
    "",
    "worktree /wt/app/detached",
    "HEAD 4444",
    "detached",
    "",
    "worktree /wt/app/gone",
    "HEAD 5555",
    "branch refs/heads/gone",
    "prunable gitdir file points to non-existent location",
    "",
  ].join("\n");
  const REFS = "main\t100\nold\t200\nfeat/new\t300\ngone\t400\n";

  test("元のチェックアウトが先、あとは最近コミットした順。消えたものは入れない", () => {
    expect(readCheckouts(LIST, REFS)).toEqual([
      { path: "/code/app", branch: "main", main: true, at: 100 },
      { path: "/wt/app/new", branch: "feat/new", main: false, at: 300 },
      { path: "/wt/app/old", branch: "old", main: false, at: 200 },
      { path: "/wt/app/detached", branch: null, main: false, at: 0 },
    ]);
  });

  test("絞り込みは、ブランチの名前とフォルダの、大文字と小文字を区別しない一部", () => {
    const checkouts = readCheckouts(LIST, REFS);
    expect(filterCheckouts(checkouts, " FEAT ").map(({ path }) => path)).toEqual(["/wt/app/new"]);
    expect(filterCheckouts(checkouts, "detached").map(({ path }) => path)).toEqual(["/wt/app/detached"]);
    expect(filterCheckouts(checkouts, "")).toHaveLength(4);
  });

  test("そのチェックアウトを見せている space は、初めの端末がその中にあるもの。深いチェックアウトが勝つ", () => {
    const checkouts = readCheckouts(
      "worktree /code/app\nbranch refs/heads/main\n\nworktree /code/app/sub\nbranch refs/heads/sub\n",
      "main\t1\nsub\t2\n",
    );
    const spaces = readLayout({
      spaces: [
        { id: "s1", tabs: [{ id: "a", root: { type: "block", content: { terminal: "t1" } } }] },
        { id: "s2", tabs: [{ id: "b", root: { type: "block", content: { terminal: "t2" } } }] },
      ],
    });
    const terminals = [terminal("t1", { cwd: "/code/app/sub/src" }), terminal("t2", { cwd: "/code/app/docs" })];
    const [main, sub] = checkouts;
    expect(main && spaceOfCheckout(main, checkouts, spaces, terminals)?.id).toBe("s2");
    expect(sub && spaceOfCheckout(sub, checkouts, spaces, terminals)?.id).toBe("s1");
  });
});

test("経った時間と、ホームの書き方はアプリと同じ", () => {
  const now = 1_000_000_000_000;
  expect(ago(now / 1000 - 120, now)).toBe("2m");
  expect(ago(now / 1000 - 7200, now)).toBe("2h");
  expect(ago(now / 1000 - 3 * 86400, now)).toBe("3d");
  expect(tilde("/home/me/code", "/home/me")).toBe("~/code");
  expect(tilde("/home/meow", "/home/me")).toBe("/home/meow");
});

describe("worktree を作る", () => {
  const REPO = { top: "/code/app", main: "/code/app", name: "app" };
  /** 動かした argv と cwd。答えは、argv の 2 つめ（git のサブコマンド）ごとに決める。 */
  const fakeExec = (answers: Record<string, Partial<ExecResult>>) => {
    const calls: { argv: readonly string[]; cwd: string | undefined; timeout: number | undefined }[] = [];
    const exec: Exec = async (argv, options) => {
      calls.push({ argv, cwd: options?.cwd, timeout: options?.timeout });
      return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false, ...answers[argv[1] ?? ""] };
    };
    return { exec, calls };
  };

  test("ないブランチは、今のチェックアウトの HEAD から分け、ホームの下に置く", async () => {
    const { exec, calls } = fakeExec({ "show-ref": { code: 1 } });
    expect(await createWorktree(exec, REPO, "/home/me", "feat/x")).toEqual({ path: "/home/me/.herdr/worktrees/app/feat-x" });
    expect(calls).toEqual([
      { argv: ["git", "check-ref-format", "--branch", "feat/x"], cwd: "/code/app", timeout: undefined },
      { argv: ["git", "show-ref", "--verify", "--quiet", "refs/heads/feat/x"], cwd: "/code/app", timeout: undefined },
      { argv: ["git", "worktree", "add", "-b", "feat/x", "/home/me/.herdr/worktrees/app/feat-x", "HEAD"], cwd: "/code/app", timeout: 600 },
    ]);
  });

  test("あるブランチは、そのまま出す", async () => {
    const { exec, calls } = fakeExec({});
    await createWorktree(exec, REPO, "/home/me", "old");
    expect(calls.at(-1)?.argv).toEqual(["git", "worktree", "add", "/home/me/.herdr/worktrees/app/old", "old"]);
  });

  test("git が名前を断ったら、作らずにわけを出す。空白には直し方を添える", async () => {
    const { exec, calls } = fakeExec({ "check-ref-format": { code: 1 } });
    expect(await createWorktree(exec, REPO, "/home/me", "new menu")).toEqual({ problem: "\"new menu\" can't be used as a branch name. Replace spaces with hyphens." });
    expect(calls).toHaveLength(1);
  });

  test("- で始まる名前は、git に何も渡さずに断る", async () => {
    const { exec, calls } = fakeExec({});
    expect(await createWorktree(exec, REPO, "/home/me", "-f")).toHaveProperty("problem");
    expect(calls).toEqual([]);
  });

  test("一覧の出力が途中で切れていたら、切れた一覧を出さずに空にする", async () => {
    const cut = fakeExec({ worktree: { stdout: "worktree /code/app\nbranch refs/heads/ma", truncated: true } });
    expect(await listCheckouts(cut.exec, REPO)).toEqual([]);
  });

  test("git worktree list の失敗（safe.directory など）は、git の言葉のまま伝える", async () => {
    const failing = fakeExec({ worktree: { code: 128, stderr: "fatal: detected dubious ownership in repository at '/code/app'\n" } });
    await expect(listCheckouts(failing.exec, REPO)).rejects.toThrow("fatal: detected dubious ownership in repository at '/code/app'");
    const quiet = fakeExec({ worktree: { code: 128 } });
    await expect(listCheckouts(quiet.exec, REPO)).rejects.toThrow("git worktree list failed.");
  });

  test("ブランチの時刻だけが読めなければ、一覧は出す", async () => {
    const half = fakeExec({ worktree: { stdout: "worktree /code/app\nbranch refs/heads/main" }, "for-each-ref": { code: 128, stderr: "fatal: oops" } });
    expect(await listCheckouts(half.exec, REPO)).toEqual([{ path: "/code/app", branch: "main", main: true, at: 0 }]);
  });

  test("一覧とブランチの時刻は、並べて問い合わせる", async () => {
    const order: string[] = [];
    const exec: Exec = async (argv) => {
      order.push(`始 ${argv[1]}`);
      await new Promise((resolve) => setTimeout(resolve, 0));
      order.push(`終 ${argv[1]}`);
      return { code: 0, stdout: "", stderr: "", timedOut: false, truncated: false };
    };
    await listCheckouts(exec, REPO);
    expect(order).toEqual(["始 worktree", "始 for-each-ref", "終 worktree", "終 for-each-ref"]);
  });

  test("git worktree add の失敗は、git の言葉のまま出す。時間切れは、そう出す", async () => {
    const failing = fakeExec({ "show-ref": { code: 1 }, worktree: { code: 128, stderr: "fatal: '/x' already exists\n" } });
    expect(await createWorktree(failing.exec, REPO, "/home/me", "feat/x")).toEqual({ problem: "fatal: '/x' already exists" });
    const slow = fakeExec({ "show-ref": { code: 1 }, worktree: { code: null, timedOut: true } });
    expect(await createWorktree(slow.exec, REPO, "/home/me", "feat/x")).toEqual({ problem: "git worktree add didn't finish in 10 minutes." });
  });
});
