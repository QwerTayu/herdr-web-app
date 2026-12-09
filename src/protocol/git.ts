import { type Call, capped, FileError, type FilePlace, type Ran, readAbsolutePath, run, stampOf } from "./file.ts";

// Herdr アプリの git-graph と同じ履歴を、見るためだけに読む。core の `machine.exec` で git を動かす。
// 動かすのは、ここで作る決まった形の argv だけ。外から来る値（フォルダ・ref・コミット・ファイルのパス）は、確かめてから
// argv の 1 要素として渡し、シェルの文や `-c` の値には入れない。ref はいつも `refs/` で始まる名前、コミットは 16 進の名前で
// 渡すので、オプションと取り違えない。ファイルのパスは `--` のあとに、パターンではなく文字どおりに渡す。
// どれも読むだけ。`--no-optional-locks` で index も書き換えず、diff の外のプログラム（外の diff と textconv）も動かさない。

/** 読むコミットの数。アプリと同じ。 */
export const MAX_COMMITS = 400;
/** 変更ファイルの一覧に見せる上限。アプリと同じ。 */
export const MAX_WORK_CHANGES = 1_000;
/** 差分を見せる行の数。超えたら、残りは省く。 */
export const MAX_DIFF_LINES = 5000;

// log.showSignature を切るのは、署名を確かめる外のプログラム（gpg.program）を動かさないためと、
// その出力が log と show の行に混ざって、読み違えないようにするため。
const GIT = ["git", "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "log.showSignature=false"];
const DATE = "--date=format:%Y-%m-%d %H:%M";
/** 題は、区切りの文字を含んでも読めるように、最後に置く。 */
const LOG_FORMAT = "--format=%H%x1f%P%x1f%h%x1f%D%x1f%an%x1f%ad%x1f%s";
/** 差分を出すときに、リポジトリの設定で外のプログラムを動かさない。 */
const PLAIN_DIFF = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];

declare const commitHash: unique symbol;
/** 16 進の 40 文字（SHA-1）か 64 文字（SHA-256）。 */
export type CommitHash = string & { readonly [commitHash]: true };

declare const refName: unique symbol;
/** `refs/` で始まり、空白と制御文字を含まない名前。 */
export type RefName = string & { readonly [refName]: true };

const isHash = (value: string): value is CommitHash => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const isRefName = (value: string): value is RefName => /^refs\/[^\x00-\x20\x7f]+$/.test(value);

export type Commit = {
  readonly hash: CommitHash;
  readonly parents: readonly CommitHash[];
  readonly short: string;
  /** git log の %D を分けたもの（`HEAD -> main`・`origin/main`・`tag: v1`）。 */
  readonly refs: readonly string[];
  readonly subject: string;
  readonly author: string;
  readonly date: string;
};

/** 5 秒ごとに見る、軽いもの。log を読み直すかは、`head`・`current`・`refs` で決める。 */
export type Tips = {
  /** HEAD のコミット。まだ 1 つもコミットしていなければ null。 */
  readonly head: CommitHash | null;
  /** HEAD が指すブランチ。HEAD を切り離していれば null。 */
  readonly current: RefName | null;
  /** ブランチ・リモート・タグなど、すべての ref と、指す先の名前。 */
  readonly refs: readonly { readonly name: RefName; readonly target: string }[];
  readonly status: WorkStatus;
};

export type WorkStatus = {
  /** 変わったファイルの数。まだ git に入れていないファイルも数える。 */
  readonly count: number;
  /** まだ git に入れていないファイル。入れ子のリポジトリは `/` で終わる。 */
  readonly untracked: readonly string[];
  /** リポジトリのいちばん上のフォルダから見たパスごとの、1 文字の印。Herdr アプリの files が行の右に出すもの。 */
  readonly marks: ReadonlyMap<string, Mark>;
  /** 多すぎて途中までしか読めなかった。`count`・`untracked`・`marks` は読めた分だけ。 */
  readonly limited: boolean;
};

/** まだコミットしていない変更。`limited` は、多すぎて途中までしか読めなかった。 */
export type Work = {
  readonly changes: readonly Change[];
  readonly limited: boolean;
};

/** 行の右に出す 1 文字。足した `A`、消した `D`、ぶつかった `U`、変えた `M`。 */
export type Mark = "A" | "D" | "U" | "M";

/** changes が 5 秒ごとに見る、HEAD の有無と作業ツリーの状態。 */
export type WorkHead = {
  /** HEAD のコミット。まだ 1 つもコミットしていなければ null。 */
  readonly head: CommitHash | null;
  readonly status: WorkStatus;
};

export type CommitInfo = { readonly hash: CommitHash; readonly author: string; readonly date: string; readonly message: string };

export type Change = {
  /** `A`・`M`・`D`・`T` などの 1 文字。まだ git に入れていないファイルは `?`。 */
  readonly status: string;
  /** リポジトリのいちばん上のフォルダから見たパス。 */
  readonly path: string;
  /** 足した行と消した行。バイナリと、まだ git に入れていないファイルは null。 */
  readonly lines: { readonly added: number; readonly deleted: number } | null;
};

export type Diff =
  /** `@@` から始まる行。長すぎて先を省いたら `cut`。 */
  | { readonly kind: "lines"; readonly lines: readonly string[]; readonly cut: boolean }
  | { readonly kind: "binary" }
  /** このファイルに変わったところがない。 */
  | { readonly kind: "none" }
  /** まだ git に入れていない、入れ子のリポジトリ。差分を出せない。 */
  | { readonly kind: "nested" }
  /** まだ git に入れていない、ふつうのファイルでないもの（名前付きパイプ・装置など）。差分を出せない。 */
  | { readonly kind: "notFile" };

/** 差分を見る所。コミットか、まだコミットしていない変更（`"work"`）。 */
export type DiffAt = CommitHash | "work";

/** `noRepo` は、フォルダがリポジトリの中にないか、git が開けなかった。 */
export type GitProblem = "noRepo" | "unreachable" | "failed";

/** git で読めなかったわけ。マシンにつながっていないときは、DisconnectedError のまま伝える。 */
export class GitError extends Error {
  override readonly name = "GitError";
  readonly problem: GitProblem;

  constructor(problem: GitProblem, message: string) {
    super(message);
    this.problem = problem;
  }
}

/** フォルダのあるリポジトリの、いちばん上のフォルダ。 */
export async function findRepo(call: Call, folder: FilePlace): Promise<FilePlace> {
  const ran = await git(call, folder.on, [...GIT, "-C", folder.path, "rev-parse", "--show-toplevel"]);
  if (ran.code !== 0) throw new GitError("noRepo", ran.stderr.trim());
  const root = readAbsolutePath(textOf(ran).replace(/\n$/, ""));
  if (!root) throw new GitError("failed", "The answer of git rev-parse --show-toplevel isn't a path");
  return { path: root, on: folder.on };
}

export async function readTips(call: Call, repo: FilePlace): Promise<Tips> {
  const [refs, head, status] = await Promise.all([
    git(call, repo.on, inRepo(repo, "for-each-ref", "--format=%(HEAD) %(objectname) %(refname)")),
    git(call, repo.on, inRepo(repo, "rev-parse", "--verify", "--quiet", "HEAD^{commit}")),
    git(call, repo.on, inRepo(repo, "status", "--porcelain=v1", "-z", "--untracked-files=all"), true),
  ]);
  succeeded(refs);
  const listed = textOf(refs)
    .split("\n")
    .flatMap((line) => {
      // HEAD の印は、`*` か空白 1 つ。
      const [target = "", name = ""] = line.slice(2).split(" ");
      return isRefName(name) ? [{ isHead: line.startsWith("*"), name, target }] : [];
    });
  return {
    head: readHead(head),
    current: listed.find(({ isHead }) => isHead)?.name ?? null,
    refs: listed.map(({ name, target }) => ({ name, target })),
    status: readStatus(textOf(ok(status)), status.truncated),
  };
}

/** HEAD の有無と、作業ツリーの変わったファイル。ref の一覧が要らない changes で使う。 */
export async function readWorkHead(call: Call, repo: FilePlace): Promise<WorkHead> {
  const [head, status] = await Promise.all([
    git(call, repo.on, inRepo(repo, "rev-parse", "--verify", "--quiet", "HEAD^{commit}")),
    git(call, repo.on, inRepo(repo, "status", "--porcelain=v1", "-z", "--untracked-files=all"), true),
  ]);
  return { head: readHead(head), status: readStatus(textOf(ok(status)), status.truncated) };
}

function readHead(ran: Ran): CommitHash | null {
  // まだ 1 つもコミットしていなければ、1 で終わる。
  if (ran.code !== 0 && ran.code !== 1) succeeded(ran);
  const hash = textOf(ran).trim();
  return ran.code === 0 && isHash(hash) ? hash : null;
}

/** `branch` が null なら、stash のほかのすべての ref から。 */
export async function readLog(call: Call, repo: FilePlace, branch: RefName | null): Promise<Commit[]> {
  const from = branch ? [branch] : ["--exclude=refs/stash", "--all"];
  const ran = await git(call, repo.on, inRepo(repo, "log", ...from, "--date-order", `--max-count=${MAX_COMMITS}`, "-z", DATE, LOG_FORMAT, "--"));
  return textOf(succeeded(ran))
    .split("\0")
    .flatMap((record) => {
      const [hash = "", parents = "", short = "", refs = "", author = "", date = "", ...subject] = record.split("\x1f");
      if (!isHash(hash)) return [];
      const parentHashes = parents.split(" ").filter(isHash);
      return [{ hash, parents: parentHashes, short, refs: refs ? refs.split(", ") : [], author, date, subject: subject.join("\x1f") }];
    });
}

/** コミットのメッセージと、変わったファイル。マージは、1 つ目の親との差。 */
export async function readCommit(call: Call, repo: FilePlace, hash: CommitHash): Promise<{ info: CommitInfo; changes: Change[] }> {
  const [info, changes] = await Promise.all([
    git(call, repo.on, inRepo(repo, "show", "-s", DATE, "--format=%H%n%an <%ae>%n%ad%n%B", hash)),
    git(call, repo.on, inRepo(repo, "show", "-m", "--first-parent", "--format=", "--raw", "--numstat", "-z", ...PLAIN_DIFF, hash)),
  ]);
  const [, author = "", date = "", ...message] = textOf(succeeded(info)).split("\n");
  return { info: { hash, author, date, message: message.join("\n").trim() }, changes: readChanges(textOf(succeeded(changes))) };
}

/**
 * まだコミットしていない変更。`untracked` は、`readTips` か `readWorkHead` で読んだもの。
 * 変わったファイルが多すぎて出力が切れたときは、読めた分と `limited` を返す。
 */
export async function readWork(call: Call, repo: FilePlace, untracked: readonly string[], hasHead = true): Promise<Work> {
  const added = untracked.map((path): Change => ({ status: "?", path, lines: null }));
  if (!hasHead) {
    const [cached, unstaged] = await Promise.all([
      git(call, repo.on, inRepo(repo, "diff", "--cached", "--raw", "--numstat", "-z", ...PLAIN_DIFF), true),
      git(call, repo.on, inRepo(repo, "diff", "--raw", "--numstat", "-z", ...PLAIN_DIFF), true),
    ]);
    const merged = mergeChanges(readChanges(textOf(ok(cached)), cached.truncated), readChanges(textOf(ok(unstaged)), unstaged.truncated));
    return { changes: [...merged, ...added], limited: cached.truncated || unstaged.truncated };
  }
  const ran = await git(call, repo.on, inRepo(repo, "diff", "HEAD", "--raw", "--numstat", "-z", ...PLAIN_DIFF), true);
  return { changes: [...readChanges(textOf(ok(ran)), ran.truncated), ...added], limited: ran.truncated };
}

/** 1 つのファイルの差分。 */
export async function readDiff(call: Call, repo: FilePlace, at: DiffAt, { status, path }: Change, hasHead = true): Promise<Diff> {
  const isNew = at === "work" && (status === "?" || (!hasHead && status === "A"));
  if (isNew && path.endsWith("/")) return { kind: "nested" };
  // まだ git に入れていないファイルは、`diff --no-index` がそのファイルを自分で開く。名前付きパイプや装置だと
  // 書く側が来るまで止まるので、先にふつうのファイルかを確かめる。追跡しているファイルは、git が index と比べる。
  if (isNew && !(await isPlainFile(call, repo, path))) return { kind: "notFile" };
  const args =
    at !== "work"
      ? ["show", "-m", "--first-parent", "--format=", ...PLAIN_DIFF, at, "--", path]
      : isNew
        ? // `-` だけの名前を標準入力と取り違えないように、`./` を付ける。
          ["diff", "--no-index", ...PLAIN_DIFF, "--", "/dev/null", `./${path}`]
        : hasHead
          ? ["diff", "HEAD", ...PLAIN_DIFF, "--", path]
          : ["diff", "--cached", ...PLAIN_DIFF, "--", path];
  // 差分は、途中で切れても、切れた印を付けて出せる。履歴や一覧は、切れたら読み違えるので断る。
  const ran = await git(call, repo.on, inRepo(repo, ...args), true);
  // --no-index は、差があると 1 で終わる。切れたときは、git が SIGPIPE で終わるので、終了コードを見ない。
  if (!ran.truncated && !(isNew && ran.code === 1 && ran.stdout.length > 0)) succeeded(ran);
  const text = textOf(ran);
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const start = lines.findIndex((line) => line.startsWith("@@"));
  if (start < 0 && /^Binary files /m.test(text)) return { kind: "binary" };
  if (lines.length === 0) return { kind: "none" };
  const shown = start < 0 ? lines : lines.slice(start);
  return { kind: "lines", lines: shown.slice(0, MAX_DIFF_LINES), cut: ran.truncated || shown.length > MAX_DIFF_LINES };
}

/** リポジトリの中の `path` が、ふつうのファイルか。ファイルを読むときと同じ `stat` の形で見る。 */
async function isPlainFile(call: Call, repo: FilePlace, path: string): Promise<boolean> {
  const full = readAbsolutePath(`${repo.path.replace(/\/$/, "")}/${path}`);
  if (!full) return false;
  try {
    await stampOf(call, { path: full, on: repo.on });
    return true;
  } catch (error) {
    if (!(error instanceof FileError)) throw error;
    if (error.problem === "unreachable") throw new GitError("unreachable", error.message);
    return false;
  }
}

function inRepo(repo: FilePlace, ...args: string[]): string[] {
  return [...GIT, "-C", repo.path, ...args];
}

/** git の出す量は、履歴の長さや差分の大きさで決まるので、いつも `capped` で切ってから受け取る。 */
async function git(call: Call, on: string | null, argv: readonly string[], allowTruncated = false): Promise<Ran> {
  try {
    return await run(call, on, capped(argv), allowTruncated);
  } catch (error) {
    if (!(error instanceof FileError)) throw error;
    throw new GitError(error.problem === "unreachable" ? "unreachable" : "failed", error.message);
  }
}

function succeeded(ran: Ran): Ran {
  if (ran.code !== 0) throw new GitError("failed", ran.stderr.trim() || `git ended with ${ran.code ?? "a signal"}`);
  return ran;
}

/** 途中で切れたものは、終了コードを見ない。切ると git が SIGPIPE で終わるので、当てにならない。 */
function ok(ran: Ran): Ran {
  return ran.truncated ? ran : succeeded(ran);
}

function textOf({ stdout }: Ran): string {
  return new TextDecoder().decode(stdout);
}

/**
 * `git status --porcelain=v1` の XY から、行に出す 1 文字を決める。Herdr アプリの files と同じ順で見る。
 * まだ git に入れていないものと、足したものが `A`。ぶつかったものが `U`、消したものが `D`、ほかは `M`。
 */
export function markOf(code: string): Mark {
  if (code === "??" || code.includes("A")) return "A";
  if (code.includes("U")) return "U";
  if (code.includes("D")) return "D";
  return "M";
}

/** `git status --porcelain=v1 -z`。名前を変えたファイルは、元の名前が次に続く。`cut` なら、欠けた最後の 1 件を捨てる。 */
function readStatus(text: string, cut: boolean): WorkStatus {
  const fields = text.split("\0");
  if (cut) fields.pop();
  const untracked: string[] = [];
  const marks = new Map<string, Mark>();
  let count = 0;
  for (let at = 0; at < fields.length; at++) {
    const field = fields[at];
    if (!field) continue;
    count++;
    const code = field.slice(0, 2);
    const path = field.slice(3);
    if (code === "??") untracked.push(path);
    if (/[RC]/.test(code)) {
      // `-z` では「XY 新しいパス NUL 元のパス NUL」。アプリの files は `--no-renames` で消したものと
      // 足したものの 2 行にするので、見た目をそろえる。写したもとは、消えていない。
      const from = fields[++at];
      marks.set(path, "A");
      if (from && code.startsWith("R")) marks.set(from, "D");
    } else {
      marks.set(path, markOf(code));
    }
  }
  return { count, untracked, marks, limited: cut };
}

/**
 * `--raw --numstat -z` の出力。初めに「:モード … 状態 NUL パス NUL」が並び、そのあとに「増 TAB 減 TAB パス NUL」が並ぶ。
 * `cut` なら、欠けた最後の 1 件を捨てる。
 */
function readChanges(text: string, cut = false): Change[] {
  const fields = text.split("\0");
  if (cut) fields.pop();
  const raw: { status: string; path: string }[] = [];
  let at = 0;
  for (; at + 1 < fields.length && fields[at]?.startsWith(":"); at += 2) {
    raw.push({ status: fields[at]?.split(" ").at(-1)?.[0] ?? "M", path: fields[at + 1] ?? "" });
  }
  const counts = new Map<string, Change["lines"]>();
  for (const field of fields.slice(at)) {
    const [added = "", deleted = "", ...path] = field.split("\t");
    if (path.length === 0) continue;
    counts.set(path.join("\t"), added === "-" ? null : { added: Number(added), deleted: Number(deleted) });
  }
  return raw.map(({ status, path }) => ({ status, path, lines: counts.get(path) ?? null }));
}

/** HEAD がないリポジトリで、index の変更と作業ツリーの変更を 1 つにまとめる。 */
function mergeChanges(cached: readonly Change[], unstaged: readonly Change[]): Change[] {
  const merged = new Map<string, Change>();
  for (const change of cached) merged.set(change.path, change);
  for (const change of unstaged) {
    const before = merged.get(change.path);
    if (!before) {
      merged.set(change.path, change);
      continue;
    }
    const status = change.status === "D" ? "D" : before.status;
    const lines = before.lines && change.lines ? { added: before.lines.added + change.lines.added, deleted: before.lines.deleted + change.lines.deleted } : null;
    merged.set(change.path, { status, path: change.path, lines });
  }
  return [...merged.values()];
}
