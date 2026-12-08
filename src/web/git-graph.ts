import {
  type AbsolutePath,
  type Change,
  type Commit,
  type CommitHash,
  type CommitInfo,
  type Diff,
  type DiffAt,
  DisconnectedError,
  type FilePlace,
  findRepo,
  GitError,
  type GitProblem,
  readCommit,
  readDiff,
  readLog,
  type RefName,
  readTips,
  readWork,
  readWorkHead,
  type Tips,
  type WorkHead,
} from "../protocol/index.ts";
import { callOn } from "./file-load.ts";
import { type LaneRow, lanesOf } from "./git-lanes.ts";
import type { Machine } from "./machine.ts";
import { type Readable, Store } from "./store.ts";

// Herdr アプリの git-graph と同じに見せる。space の最初の端末がいるフォルダのリポジトリの履歴を、枝の線つきで並べる。
// 5 秒ごとに、HEAD・ref・変わったファイルだけを見て、HEAD か ref が変わったときだけ log を読み直す。
// 変わったファイルの数が変わっただけなら、まだコミットしていない変更の行だけを作り直す。

/** 読み直す間隔。アプリと同じ。 */
export const REFRESH_MS = 5_000;
/** まだコミットしていない変更の行。差分を見る所（`DiffAt`）としても同じ名前。 */
export const WORK = "work";

/** git-graph が使う、マシン 1 台の git。 */
export interface GitSource {
  findRepo(folder: FilePlace): Promise<FilePlace>;
  readTips(repo: FilePlace): Promise<Tips>;
  readLog(repo: FilePlace, branch: RefName | null): Promise<readonly Commit[]>;
  readCommit(repo: FilePlace, hash: CommitHash): Promise<{ info: CommitInfo; changes: readonly Change[] }>;
  readWork(repo: FilePlace, untracked: readonly string[], hasHead?: boolean): Promise<readonly Change[]>;
  readDiff(repo: FilePlace, at: DiffAt, change: Change, hasHead?: boolean): Promise<Diff>;
}

/** changes が使う、マシン 1 台の git。 */
export interface ChangesSource {
  findRepo(folder: FilePlace): Promise<FilePlace>;
  readWorkHead(repo: FilePlace): Promise<WorkHead>;
  readWork(repo: FilePlace, untracked: readonly string[], hasHead?: boolean): Promise<readonly Change[]>;
  readDiff(repo: FilePlace, at: DiffAt, change: Change, hasHead?: boolean): Promise<Diff>;
}

export function gitOn(machine: Machine): GitSource & ChangesSource {
  const call = callOn(machine);
  return {
    findRepo: (folder) => findRepo(call, folder),
    readTips: (repo) => readTips(call, repo),
    readWorkHead: (repo) => readWorkHead(call, repo),
    readLog: (repo, branch) => readLog(call, repo, branch),
    readCommit: (repo, hash) => readCommit(call, repo, hash),
    readWork: (repo, untracked, hasHead?: boolean) => readWork(call, repo, untracked, hasHead),
    readDiff: (repo, at, change, hasHead?: boolean) => readDiff(call, repo, at, change, hasHead),
  };
}

/** 見えている間だけ 5 秒ごとに読み直す仕組み。前の回が終わっていなければ飛ばし、人の操作は終わってからやり直す。 */
export class RefreshLoop {
  readonly #read: () => Promise<void>;
  #busy = false;
  /** 読んでいる間に頼まれた。読み終えたら、もう一度読む。 */
  #again = false;
  #shown = 0;
  #timer: ReturnType<typeof setInterval> | undefined;
  #disposed = false;

  constructor(read: () => Promise<void>) {
    this.#read = read;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  /** 見せ始めた。すぐ読み、見せている間は 5 秒ごとに読み直す。返した関数で、見せるのをやめる。 */
  open(): () => void {
    this.#shown++;
    void this.run(false);
    this.#timer ??= setInterval(() => {
      if (!isHidden()) void this.run(false);
    }, REFRESH_MS);
    return () => {
      this.#shown--;
      if (this.#shown > 0) return;
      clearInterval(this.#timer);
      this.#timer = undefined;
    };
  }

  /** 読んでいる間に変わったので、読み終えたらもう一度読む。 */
  repeat(): void {
    this.#again = true;
  }

  /** `queue` がなければ、読んでいる途中のときは何もしない（5 秒ごとの読み直しが重なっても、git を休みなく動かさない）。 */
  async run(queue: boolean): Promise<void> {
    if (this.#busy) {
      if (queue) this.#again = true;
      return;
    }
    this.#busy = true;
    this.#again = false;
    try {
      await this.#read();
    } finally {
      this.#busy = false;
      if (this.#again && !this.#disposed) void this.run(true);
    }
  }

  dispose(): void {
    this.#disposed = true;
    clearInterval(this.#timer);
  }
}

/** 非同期の読みの世代。新しく頼むたびに増やし、遅れて返った古い答えは捨てる。 */
export class Generation {
  #at = 0;

  next(): number {
    return ++this.#at;
  }

  cancel(): void {
    this.#at++;
  }

  isCurrent(at: number): boolean {
    return at === this.#at;
  }
}

/** コミットに付いた ref の印。ローカルのブランチと、同じコミットにある同じ名前のリモートのブランチは、1 つにまとめる。 */
export type Chip =
  | { readonly kind: "branch"; readonly text: string; readonly head: boolean; readonly remotes: readonly string[] }
  | { readonly kind: "remote" | "tag"; readonly text: string };

export type GraphRow = LaneRow & {
  readonly id: DiffAt;
  /** マージと、まだコミットしていない変更の丸は、中を塗らない。 */
  readonly kind: "commit" | "merge" | "work";
  /** 短いハッシュ。まだコミットしていない変更は空。 */
  readonly short: string;
  readonly hash: string;
  readonly subject: string;
  readonly author: string;
  readonly date: string;
  /** git log の %D を分けたもの。検索で比べる。 */
  readonly refs: readonly string[];
  readonly chips: readonly Chip[];
};

export type Branch = { readonly ref: RefName; readonly name: string; readonly remote: boolean };

export type Reading<T> =
  | { readonly kind: "reading" }
  | { readonly kind: "read"; readonly value: T }
  | { readonly kind: "failed"; readonly message: string };

/** 選んだ行の中身。まだコミットしていない変更は、`info` が null。 */
export type Detail = { readonly info: CommitInfo | null; readonly changes: readonly Change[] };

export type Picked = {
  readonly id: DiffAt;
  readonly detail: Reading<Detail>;
  /** 差分を見ているファイル。 */
  readonly file: { readonly change: Change; readonly diff: Reading<Diff> } | null;
};

/** `offline` は、マシンにつながっていない。 */
export type GraphProblem = GitProblem | "offline";

export type GitGraphState = {
  /** 履歴を読むフォルダ。 */
  readonly folder: FilePlace;
  /** リポジトリのいちばん上のフォルダ。わかるまで null。 */
  readonly root: AbsolutePath | null;
  readonly graph:
    | { readonly kind: "reading" }
    | { readonly kind: "read"; readonly rows: readonly GraphRow[]; readonly width: number }
    | { readonly kind: "failed"; readonly problem: GraphProblem; readonly message: string };
  /** 最後の読み直しで、マシンにつながっていなかった。前に読んだものを出したまま。 */
  readonly offline: boolean;
  /** ローカルのブランチ、リモートのブランチの順。 */
  readonly branches: readonly Branch[];
  /** 絞っているブランチ。null は、すべてのブランチ。 */
  readonly branch: RefName | null;
  readonly query: string;
  readonly picked: Picked | null;
};

/** git-graph の場所 1 つ。読むのは、見せている間だけ。 */
export class GitGraph {
  readonly kind = "git-graph";
  readonly #git: GitSource;
  readonly #state: Store<GitGraphState>;
  readonly #loop: RefreshLoop;
  #repo: FilePlace | null = null;
  /** log を読んだときの、絞ったブランチ・HEAD・ref。同じなら、log を読み直さない。 */
  #logKey: string | null = null;
  #commits: readonly Commit[] = [];
  /** 行を作ったときの、log と、まだコミットしていない変更。 */
  #rowsKey: string | null = null;
  #untracked: readonly string[] = [];
  /** 選んだ行の中身と差分の、読みの世代。新しく頼むたびに増やし、遅れて返った古い答えは捨てる。 */
  readonly #detail = new Generation();
  readonly #diff = new Generation();

  constructor(git: GitSource, folder: FilePlace) {
    this.#git = git;
    this.#loop = new RefreshLoop(() => this.#read());
    this.#state = new Store<GitGraphState>({
      folder,
      root: null,
      graph: { kind: "reading" },
      offline: false,
      branches: [],
      branch: null,
      query: "",
      picked: null,
    });
  }

  get state(): Readable<GitGraphState> {
    return this.#state;
  }

  /** 見せ始めた。すぐ読み、見せている間は 5 秒ごとに読み直す。返した関数で、見せるのをやめる。 */
  open(): () => void {
    return this.#loop.open();
  }

  /** 人が頼んだ。読んでいる途中なら、読み終えてからもう一度読む。 */
  refresh(): Promise<void> {
    return this.#loop.run(true);
  }

  chooseBranch(branch: RefName | null): void {
    if (branch === this.#state.get().branch) return;
    this.#set({ branch, picked: null });
    void this.#loop.run(true);
  }

  search(query: string): void {
    this.#set({ query });
  }

  /** 行を押した。選んでいた行なら、閉じる。 */
  pick(id: DiffAt): void {
    if (this.#state.get().picked?.id === id) return this.#set({ picked: null });
    this.#set({ picked: { id, detail: { kind: "reading" }, file: null } });
    void this.#readDetail(id);
  }

  /** 選んでいる行の、次（1）か前（-1）の行を選ぶ。検索しているときは、合う行だけを順に回る。 */
  step(delta: 1 | -1): void {
    const { graph, query, picked } = this.#state.get();
    if (graph.kind !== "read") return;
    const hits = graph.rows.flatMap((row, index) => (matches(row, query) ? [index] : []));
    const at = picked ? graph.rows.findIndex(({ id }) => id === picked.id) : -1;
    const ahead = delta > 0 ? hits.find((index) => index > at) : hits.findLast((index) => index < at);
    // 検索の合う行は、端まで行ったら反対の端に回る。何も選んでいなければ、上か下の端から。
    const wraps = query.trim() !== "" || at < 0;
    const next = ahead ?? (wraps ? (delta > 0 ? hits[0] : hits.at(-1)) : undefined);
    const row = next === undefined ? undefined : graph.rows[next];
    if (row && row.id !== picked?.id) this.pick(row.id);
  }

  /** 差分からファイルの一覧へ、一覧から履歴だけへ戻る。 */
  back(): void {
    const { picked } = this.#state.get();
    if (picked?.file) this.#set({ picked: { ...picked, file: null } });
    else if (picked) this.#set({ picked: null });
  }

  openFile(change: Change): void {
    const { picked } = this.#state.get();
    if (!picked) return;
    this.#set({ picked: { ...picked, file: { change, diff: { kind: "reading" } } } });
    void this.#readDiff(picked.id, change);
  }

  dispose(): void {
    this.#loop.dispose();
  }

  async #read(): Promise<void> {
    const { branch } = this.#state.get();
    try {
      this.#repo ??= await this.#git.findRepo(this.#state.get().folder);
      const repo = this.#repo;
      const tips = await this.#git.readTips(repo);
      if (this.#loop.disposed) return;
      const branches = branchesOf(tips.refs);
      if (branch && !branches.some(({ ref }) => ref === branch)) {
        // 絞っていたブランチが消えた。
        this.#set({ branch: null, branches, picked: null });
        this.#loop.repeat();
        return;
      }
      const logKey = JSON.stringify([branch, tips.head, tips.current, tips.refs]);
      if (logKey !== this.#logKey) {
        const commits = await this.#git.readLog(repo, branch);
        if (this.#loop.disposed) return;
        this.#commits = commits;
        this.#logKey = logKey;
      }
      // 読んでいる間にブランチを選び直されたら、この回の結果は捨てて、読み直す。
      if (this.#state.get().branch !== branch) {
        this.#loop.repeat();
        return;
      }
      const showsWork = tips.head !== null && tips.status.count > 0 && (!branch || branch === tips.current);
      const work = showsWork && tips.head ? { head: tips.head, count: tips.status.count } : null;
      this.#untracked = tips.status.untracked;
      const rowsKey = JSON.stringify([this.#logKey, work, branches]);
      const state = this.#state.get();
      if (rowsKey !== this.#rowsKey || state.graph.kind !== "read") {
        this.#rowsKey = rowsKey;
        const graph = graphOf(this.#commits, work, branches);
        const stillThere = state.picked && graph.rows.some(({ id }) => id === state.picked?.id);
        this.#set({ root: repo.path, graph: { kind: "read", ...graph }, branches, picked: stillThere ? state.picked : null });
      }
      if (this.#state.get().offline) this.#set({ offline: false });
      // まだコミットしていない変更は、同じファイルをさらに書き換えても数が変わらないので、選んでいる間は毎回読み直す。
      const { picked } = this.#state.get();
      if (picked?.id === WORK) void this.#readDetail(WORK, { keep: true });
    } catch (error) {
      if (this.#loop.disposed) return;
      if (error instanceof DisconnectedError) {
        const { graph } = this.#state.get();
        if (graph.kind === "read") this.#set({ offline: true });
        else this.#set({ offline: true, graph: { kind: "failed", problem: "offline", message: "" } });
        return;
      }
      // リポジトリがなくなったか、まだない。次は、探すところからやり直す。
      this.#repo = null;
      this.#logKey = null;
      this.#rowsKey = null;
      const problem = error instanceof GitError ? error.problem : "failed";
      this.#set({ root: null, offline: false, graph: { kind: "failed", problem, message: messageOf(error) }, picked: null });
    }
  }

  /** `keep` なら、読み終えるまで前の中身を出しておく。 */
  async #readDetail(id: DiffAt, { keep = false } = {}): Promise<void> {
    const repo = this.#repo;
    if (!repo || this.#loop.disposed) return;
    const at = this.#detail.next();
    let detail: Reading<Detail>;
    try {
      const value = id === WORK ? { info: null, changes: await this.#git.readWork(repo, this.#untracked) } : await this.#git.readCommit(repo, id);
      detail = { kind: "read", value };
    } catch (error) {
      detail = { kind: "failed", message: messageOf(error) };
    }
    if (this.#loop.disposed || !this.#detail.isCurrent(at)) return;
    const picked = this.#state.get().picked;
    if (picked?.id !== id || (!keep && picked.detail.kind !== "reading")) return;
    const changes = detail.kind === "read" ? detail.value.changes : [];
    // 差分を見ていたファイルが、もう変わったファイルの一覧になければ閉じる。あれば読み直す。
    const file = picked.file && changes.find(({ path }) => path === picked.file?.change.path);
    this.#set({ picked: { ...picked, detail, file: file && picked.file ? { ...picked.file, change: file } : null } });
    if (keep && file) void this.#readDiff(id, file, { keep: true });
  }

  async #readDiff(id: DiffAt, change: Change, { keep = false } = {}): Promise<void> {
    const repo = this.#repo;
    if (!repo || this.#loop.disposed) return;
    const at = this.#diff.next();
    let diff: Reading<Diff>;
    try {
      diff = { kind: "read", value: await this.#git.readDiff(repo, id, change) };
    } catch (error) {
      diff = { kind: "failed", message: messageOf(error) };
    }
    if (this.#loop.disposed || !this.#diff.isCurrent(at)) return;
    const { picked } = this.#state.get();
    const file = picked?.file;
    if (picked?.id !== id || file?.change.path !== change.path || (!keep && file.diff.kind !== "reading")) return;
    this.#set({ picked: { ...picked, file: { change, diff } } });
  }

  #set(change: Partial<GitGraphState>): void {
    this.#state.set({ ...this.#state.get(), ...change });
  }
}

/** 検索に合う行。メッセージ・作った人・ハッシュ・ref の名前を、大文字と小文字を区別せずに比べる。空なら、すべて合う。 */
export function matches(row: GraphRow, query: string): boolean {
  const wanted = query.trim().toLowerCase();
  if (!wanted) return true;
  return [row.subject, row.author, row.hash, ...row.refs].some((text) => text.toLowerCase().includes(wanted));
}

/** ローカルとリモートのブランチ。名前に `/` を含むローカルのブランチもあるので、名前ではなく ref で分ける。 */
function branchesOf(refs: Tips["refs"]): Branch[] {
  const branches = refs.flatMap(({ name: ref }): Branch[] => {
    if (ref.startsWith("refs/heads/")) return [{ ref, name: ref.slice("refs/heads/".length), remote: false }];
    if (ref.startsWith("refs/remotes/") && !ref.endsWith("/HEAD")) return [{ ref, name: ref.slice("refs/remotes/".length), remote: true }];
    return [];
  });
  return branches.toSorted((a, b) => Number(a.remote) - Number(b.remote));
}

function graphOf(commits: readonly Commit[], work: { head: CommitHash; count: number } | null, branches: readonly Branch[]) {
  const nodes = work ? [{ hash: WORK, parents: [work.head] }, ...commits] : commits;
  const { rows: lanes, width } = lanesOf(nodes);
  const locals = new Set(branches.filter(({ remote }) => !remote).map(({ name }) => name));
  const remotes = new Set(branches.filter(({ remote }) => remote).map(({ name }) => name));
  const rows: GraphRow[] = [];
  if (work && lanes[0]) {
    const subject = `Uncommitted changes (${work.count})`;
    rows.push({ ...lanes[0], id: WORK, kind: "work", short: "", hash: "", subject, author: "", date: "", refs: [], chips: [] });
  }
  commits.forEach((commit, at) => {
    const lane = lanes[at + (work ? 1 : 0)];
    if (!lane) return;
    const { hash, short, subject, author, date, refs, parents } = commit;
    const kind = parents.length > 1 ? "merge" : "commit";
    rows.push({ ...lane, id: hash, kind, short, hash, subject, author, date, refs, chips: chipsOf(refs, locals, remotes) });
  });
  return { rows, width };
}

/**
 * コミットに付いた ref（git log の %D）を、印に分ける。アプリと同じ決め方。ローカルのブランチを先に、そのあとにタグと、
 * まとめなかったリモートのブランチ。HEAD そのものと、`origin/HEAD` は出さない。
 */
export function chipsOf(refs: readonly string[], locals: ReadonlySet<string>, remotes: ReadonlySet<string>): Chip[] {
  const names = refs.filter((ref) => ref !== "HEAD" && !ref.endsWith("/HEAD"));
  const used = new Set<string>();
  const chips: Chip[] = [];
  for (const ref of names) {
    const head = ref.startsWith("HEAD -> ");
    if (!head && !locals.has(ref)) continue;
    const name = head ? ref.slice("HEAD -> ".length) : ref;
    const along = names.filter((other) => remotes.has(other) && other.slice(other.indexOf("/") + 1) === name);
    for (const other of along) used.add(other);
    chips.push({ kind: "branch", text: name, head, remotes: along.map((other) => other.slice(0, other.indexOf("/"))) });
  }
  for (const ref of names) {
    if (ref.startsWith("tag: ")) chips.push({ kind: "tag", text: ref.slice("tag: ".length) });
    else if (!ref.startsWith("HEAD -> ") && !locals.has(ref) && !used.has(ref)) chips.push({ kind: "remote", text: ref });
  }
  return chips;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isHidden(): boolean {
  return typeof document !== "undefined" && document.hidden;
}
