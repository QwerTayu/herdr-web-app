import type { ExecResult, Space, Terminal } from "../protocol/index.ts";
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

/** git の外なら null。 */
export function readRepo(top: ExecResult, common: ExecResult): Repo | null {
  if (top.code !== 0 || common.code !== 0) return null;
  const main = common.stdout.trim().replace(/\/\.git$/, "");
  const parts = main.split("/");
  // 隠した bare のリポジトリ（<project>/.bare）は、その project の名前で呼ぶ。
  const name = (parts.at(-1) === ".bare" ? parts.at(-2) : parts.at(-1)) ?? "";
  return { top: top.stdout.trim(), main, name };
}

/** 作る前に、ブラウザで断るもの。ほかは、マシンの `git check-ref-format --branch` に任せる。 */
export function branchProblem(branch: string): string | null {
  if (branch === "") return "ブランチの名前を入れてください。";
  // git に渡すとき、オプションと取り違えられないように。git もこの名前を断る。
  if (branch.startsWith("-")) return `「${branch}」はブランチの名前に使えません。「-」で始めないでください。`;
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
