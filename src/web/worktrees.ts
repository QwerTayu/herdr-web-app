import type { ExecOptions, ExecResult, Space, Terminal } from "../protocol/index.ts";
import { terminalsOf } from "./layout.ts";

// 「New worktree…」と「Open worktree…」で、space のマシンに動かす git の argv と、その答えの読み方。
// やり方は、アプリの mods/worktree/main.js に合わせた。git は `machine.exec` でシェルを通さずに動かすので、
// 人が入れたブランチの名前は、argv の 1 つの要素にしかならない。

/** その space のマシンの git のリポジトリ。 */
export type Repo = {
  /** 今いるチェックアウトの一番上のフォルダ。 */
  readonly top: string;
  /** 元のチェックアウト。 */
  readonly main: string;
  /** フォルダの名前。worktree を置くフォルダの名前に使う。 */
  readonly name: string;
};

export const TOP_ARGV = ["git", "rev-parse", "--show-toplevel"] as const;
export const COMMON_ARGV = ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"] as const;
/** そのマシンのホーム。worktree を置くフォルダの頭に使う。 */
export const HOME_ARGV = ["sh", "-c", 'printf %s "$HOME"'] as const;

/** git が「ここはリポジトリではない」と断ったか。ほかの失敗と見分ける。 */
const NOT_A_REPO = /^fatal: not a git repository\b/i;

/** 人に見せる git の失敗の言葉。何も言わなかったら、動かしたものを出す。長すぎる出力は切る。 */
const PROBLEM_LETTERS = 300;
function gitProblem(result: ExecResult, fallback: string): string {
  const said = result.stderr.trim() || result.stdout.trim() || fallback;
  return said.length > PROBLEM_LETTERS ? `${said.slice(0, PROBLEM_LETTERS)}…` : said;
}

/**
 * git の外なら null。リポジトリでないことと、ほかの失敗（safe.directory など）を分け、ほかの失敗は git の言葉で投げる。
 * アプリの mods/worktree/main.js の `repoOf` と同じ分け方。途中で切れた出力は、パスが切れているかもしれないので使わない。
 */
export function readRepo(top: ExecResult, common: ExecResult): Repo | null {
  if (top.code !== 0) {
    if (NOT_A_REPO.test(top.stderr.trim())) return null;
    throw new Error(gitProblem(top, "git rev-parse --show-toplevel failed."));
  }
  if (common.code !== 0) throw new Error(gitProblem(common, "git rev-parse --git-common-dir failed."));
  if (top.truncated || common.truncated) return null;
  const main = common.stdout.trim().replace(/\/\.git$/, "");
  const parts = main.split("/");
  // 隠した bare のリポジトリ（<project>/.bare）は、その project の名前で呼ぶ。
  const name = (parts.at(-1) === ".bare" ? parts.at(-2) : parts.at(-1)) ?? "";
  return { top: top.stdout.trim(), main, name };
}

/** 作る前に、ブラウザで断るもの。ほかは、マシンの `git check-ref-format --branch` に任せる。 */
export function branchProblem(branch: string): string | null {
  if (branch === "") return "Enter a branch name.";
  // git に渡すとき、オプションと取り違えられないように。git もこの名前を断る。
  if (branch.startsWith("-")) return `"${branch}" can't be used as a branch name. Don't start it with "-".`;
  return null;
}

export const checkRefArgv = (branch: string): readonly string[] => ["git", "check-ref-format", "--branch", branch];

export const branchExistsArgv = (branch: string): readonly string[] => ["git", "show-ref", "--verify", "--quiet", `refs/heads/${branch}`];

/**
 * あるブランチなら出し、なければ今のチェックアウトの HEAD から分ける。`path` は `/` で始まり、`branch` は `-` で始まらない
 * （`branchProblem` で断ってある）ので、どちらもオプションと取り違えられない。
 */
export function addArgv(branch: string, path: string, exists: boolean): readonly string[] {
  return exists ? ["git", "worktree", "add", path, branch] : ["git", "worktree", "add", "-b", branch, path, "HEAD"];
}

/** `git worktree add` を待つ秒。大きなリポジトリでは長くかかる。`machine.exec` の上限。 */
export const ADD_SECONDS = 600;

/** worktree を置く場所。アプリの既定（`worktrees.directory` が `~/.herdr/worktrees`）と同じ。 */
export function worktreePath(home: string, repo: Repo, branch: string): string {
  return `${home.replace(/\/+$/, "")}/.herdr/worktrees/${repo.name}/${folderName(branch)}`;
}

/** アプリと同じ直し方。記号だけの名前は、同じフォルダにならないように、元の名前から番号を作る。 */
export function folderName(branch: string): string {
  const normalized = branch.normalize("NFC");
  const name = normalized.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "");
  // `.` と `..` は、git が先に断る名前だが、念のため。
  if (name && name !== "." && name !== "..") return name;
  let hash = 2166136261;
  for (const char of normalized) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 16777619);
  return `branch-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export const LIST_ARGV = ["git", "worktree", "list", "--porcelain"] as const;
export const REFS_ARGV = ["git", "for-each-ref", "--format=%(refname:short)%09%(committerdate:unix)", "refs/heads"] as const;

export type Checkout = {
  readonly path: string;
  /** 切り離した HEAD なら null。 */
  readonly branch: string | null;
  /** 元のチェックアウト。 */
  readonly main: boolean;
  /** そのブランチに最後にコミットした時刻（1970 年からの秒）。わからなければ 0。 */
  readonly at: number;
};

/** 元のチェックアウトを先に、あとは最近コミットした順に。bare と、消えたもの（prunable）は入れない。 */
export function readCheckouts(list: string, refs: string): readonly Checkout[] {
  const when = new Map(
    refs
      .split("\n")
      .map((line) => line.split("\t"))
      .map(([branch = "", at = ""]) => [branch, Number(at) || 0] as const),
  );
  const found: Checkout[] = [];
  for (const block of list.trim().split(/\n\n+/)) {
    const lines = block.split("\n");
    const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
    if (!path || lines.some((line) => line === "bare" || line.startsWith("prunable"))) continue;
    const branch = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length).replace(/^refs\/heads\//, "") ?? null;
    found.push({ path, branch, main: found.length === 0, at: branch ? (when.get(branch) ?? 0) : 0 });
  }
  return found.sort((a, b) => Number(b.main) - Number(a.main) || b.at - a.at);
}

/** 人が入れた絞り込みに合うもの。 */
export function filterCheckouts(checkouts: readonly Checkout[], filter: string): readonly Checkout[] {
  const wanted = filter.trim().toLowerCase();
  return checkouts.filter(({ branch, path }) => !wanted || `${branch ?? ""} ${path}`.toLowerCase().includes(wanted));
}

/** space が今いるところ。初めの端末の今のフォルダ。端末がなければ、作ったときのフォルダ。 */
export function placeOf(space: Space, terminals: readonly Terminal[]): string | null {
  const first = space.tabs
    .flatMap(terminalsOf)
    .map((address) => terminals.find((terminal) => terminal.address === address))
    .find((terminal) => terminal !== undefined);
  return (first && (first.foreground?.cwd || first.cwd)) || space.folder || null;
}

/** そのチェックアウトを見せている space。初めの端末がその中にある（いちばん深いチェックアウトが勝つ）。 */
export function spaceOfCheckout(
  checkout: Checkout,
  checkouts: readonly Checkout[],
  spaces: readonly Space[],
  terminals: readonly Terminal[],
): Space | null {
  const inside = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);
  return (
    spaces.find((space) => {
      const at = placeOf(space, terminals);
      if (!at || !inside(at, checkout.path)) return false;
      return !checkouts.some(({ path }) => path !== checkout.path && path.length > checkout.path.length && inside(at, path));
    }) ?? null
  );
}

/** 何分・何時間・何日前か。アプリと同じ書き方。 */
export function ago(at: number, now = Date.now()): string {
  const seconds = now / 1000 - at;
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
  if (seconds < 86400 * 60) return `${Math.round(seconds / 86400)}d`;
  return `${Math.round(seconds / 86400 / 30)}mo`;
}

/** ホームを ~ にする。 */
export function tilde(path: string, home: string): string {
  return home && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path;
}

/** space のマシンでプログラムを動かす。`Machine.exec`。 */
export type Exec = (argv: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

/** `folder` のあるリポジトリ。git の外なら null。git がほかのわけで失敗したら、その言葉で投げる。 */
export async function findRepo(exec: Exec, folder: string): Promise<Repo | null> {
  const [top, common] = await Promise.all([exec(TOP_ARGV, { cwd: folder }), exec(COMMON_ARGV, { cwd: folder })]);
  return readRepo(top, common);
}

/** 作れたら、置いた場所。作れなければ、人に見せるわけ。 */
export type Created = { readonly path: string } | { readonly problem: string };

/** アプリの New worktree と同じ順に、名前を確かめ、あるブランチなら出し、なければ今のチェックアウトの HEAD から分ける。 */
export async function createWorktree(exec: Exec, repo: Repo, home: string, branch: string): Promise<Created> {
  const problem = branchProblem(branch);
  if (problem) return { problem };
  const valid = await exec(checkRefArgv(branch), { cwd: repo.top });
  if (valid.code !== 0) {
    const hint = /\s/.test(branch) ? "Replace spaces with hyphens." : "";
    return { problem: `"${branch}" can't be used as a branch name. ${hint}` };
  }
  const exists = (await exec(branchExistsArgv(branch), { cwd: repo.main })).code === 0;
  const path = worktreePath(home, repo, branch);
  const added = await exec(addArgv(branch, path, exists), { cwd: repo.top, timeout: ADD_SECONDS });
  if (added.timedOut) return { problem: "git worktree add didn't finish in 10 minutes." };
  if (added.code !== 0) return { problem: gitProblem(added, "git worktree add failed.") };
  return { path };
}

/**
 * そのリポジトリのチェックアウト。2 つの問い合わせは並べて走らせる。一覧が読めなければ、git の言葉で投げる。
 * ブランチの時刻だけが読めなければ、時刻なしで一覧を出す。途中で切れた一覧は、パスが切れているかもしれないので使わない。
 */
export async function listCheckouts(exec: Exec, repo: Repo): Promise<readonly Checkout[]> {
  const [list, refs] = await Promise.all([exec(LIST_ARGV, { cwd: repo.main }), exec(REFS_ARGV, { cwd: repo.main })]);
  if (list.code !== 0) throw new Error(gitProblem(list, "git worktree list failed."));
  if (list.truncated) return [];
  return readCheckouts(list.stdout, refs.code === 0 && !refs.truncated ? refs.stdout : "");
}
