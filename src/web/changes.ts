import {
  type AbsolutePath,
  type Change,
  type Diff,
  DisconnectedError,
  type FilePlace,
  GitError,
  MAX_WORK_CHANGES,
} from "../protocol/index.ts";
import { type ChangesSource, Generation, type GraphProblem, messageOf, type Reading, RefreshLoop, WORK } from "./git-graph.ts";
import { type Readable, Store } from "./store.ts";
import { SharedWorkHead } from "./work-status.ts";

// Herdr アプリの changes と同じに、まだコミットしていない変更ファイルの一覧と、選んだファイルの差分を見せる。
// 5 秒ごとに作業ツリーを読み直し、選んだファイルの差分も最新の状態に追従する。書き換え（コミット）は行わない。

export type PickedChange = {
  readonly change: Change;
  readonly diff: Reading<Diff>;
};

export type ChangesState = {
  /** 変更を読むフォルダ。 */
  readonly folder: FilePlace;
  /** リポジトリのいちばん上のフォルダ。わかるまで null。 */
  readonly root: AbsolutePath | null;
  readonly list:
    | { readonly kind: "reading" }
    | { readonly kind: "read"; readonly files: readonly Change[]; readonly limited: boolean }
    | { readonly kind: "failed"; readonly problem: GraphProblem; readonly message: string };
  /** 最後の読み直しで、マシンにつながっていなかった。前に読んだものを出したまま。 */
  readonly offline: boolean;
  /** 差分を見ているファイル。閉じていれば null。 */
  readonly picked: PickedChange | null;
};

/** changes の場所 1 つ。読むのは、見せている間だけ。 */
export class Changes {
  readonly kind = "changes";
  readonly #git: ChangesSource;
  /** 同じリポジトリを files も見ていれば、`git status` の答えを分け合う。 */
  readonly #work: SharedWorkHead;
  readonly #state: Store<ChangesState>;
  readonly #loop: RefreshLoop;
  readonly #diff = new Generation();
  #repo: FilePlace | null = null;
  #hasHead = true;
  /** 人が差分を閉じた。別のファイルを選ぶまで、読み直しで先頭を勝手に開かない。 */
  #closed = false;

  constructor(git: ChangesSource, folder: FilePlace, work: SharedWorkHead = new SharedWorkHead()) {
    this.#git = git;
    this.#work = work;
    this.#loop = new RefreshLoop(() => this.#read());
    this.#state = new Store<ChangesState>({
      folder,
      root: null,
      list: { kind: "reading" },
      offline: false,
      picked: null,
    });
  }

  get state(): Readable<ChangesState> {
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

  /** ファイルを押した。開いていたファイルなら閉じ、別のファイルなら差分を読む。 */
  pick(path: string): void {
    const { list, picked } = this.#state.get();
    if (list.kind !== "read") return;
    if (picked?.change.path === path) {
      this.close();
      return;
    }
    const change = list.files.find((each) => each.path === path);
    if (!change) return;
    this.#closed = false;
    this.#set({ picked: { change, diff: { kind: "reading" } } });
    void this.#readDiff(change, this.#hasHead);
  }

  /** 選んでいるファイルの、次（1）か前（-1）を選ぶ。閉じていれば、上か下の端から。 */
  step(delta: 1 | -1): void {
    const { list, picked } = this.#state.get();
    if (list.kind !== "read" || list.files.length === 0) return;
    const at = picked ? list.files.findIndex(({ path }) => path === picked.change.path) : -1;
    const next = at < 0 ? (delta > 0 ? 0 : list.files.length - 1) : at + delta;
    const target = list.files[next];
    if (target && target.path !== picked?.change.path) this.pick(target.path);
  }

  /** 差分を閉じる。 */
  close(): void {
    if (!this.#state.get().picked) return;
    this.#closed = true;
    this.#diff.cancel();
    this.#set({ picked: null });
  }

  dispose(): void {
    this.#loop.dispose();
  }

  async #read(): Promise<void> {
    try {
      this.#repo ??= await this.#git.findRepo(this.#state.get().folder);
      const repo = this.#repo;
      const { head, status } = await this.#work.reread(this.#git, repo);
      if (this.#loop.disposed) return;
      const hasHead = head !== null;
      this.#hasHead = hasHead;
      const work =
        status.count === 0
          ? { changes: [], limited: false }
          : status.count === status.untracked.length
            ? { changes: status.untracked.map((path): Change => ({ status: "?", path, lines: null })), limited: false }
            : await this.#git.readWork(repo, status.untracked, hasHead);
      if (this.#loop.disposed) return;
      const sorted = [...work.changes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const cut = sorted.length > MAX_WORK_CHANGES;
      // 1,000 件で切ったときも、git の出力が多すぎて切れたときも、一覧は途中までだと知らせる。
      const limited = cut || status.limited || work.limited;
      const files = cut ? sorted.slice(0, MAX_WORK_CHANGES) : sorted;

      const current = this.#state.get().picked;
      const kept = current ? files.find(({ path }) => path === current.change.path) : undefined;
      if (kept && current) {
        this.#set({ root: repo.path, list: { kind: "read", files, limited }, offline: false, picked: { ...current, change: kept } });
        void this.#readDiff(kept, hasHead, { keep: true });
      } else if (!this.#closed && files[0]) {
        const first = files[0];
        this.#set({ root: repo.path, list: { kind: "read", files, limited }, offline: false, picked: { change: first, diff: { kind: "reading" } } });
        void this.#readDiff(first, hasHead);
      } else {
        this.#diff.cancel();
        this.#set({ root: repo.path, list: { kind: "read", files, limited }, offline: false, picked: null });
      }
    } catch (error) {
      if (this.#loop.disposed) return;
      if (error instanceof DisconnectedError) {
        const { list } = this.#state.get();
        if (list.kind === "read") this.#set({ offline: true });
        else this.#set({ offline: true, list: { kind: "failed", problem: "offline", message: "" } });
        return;
      }
      // リポジトリがなくなったか、まだない。次は、探すところからやり直す。
      this.#repo = null;
      this.#diff.cancel();
      const problem = error instanceof GitError ? error.problem : "failed";
      this.#set({ root: null, offline: false, list: { kind: "failed", problem, message: messageOf(error) }, picked: null });
    }
  }

  /** `keep` なら、読み終えるまで前の差分を出しておく。 */
  async #readDiff(change: Change, hasHead: boolean, { keep = false } = {}): Promise<void> {
    const repo = this.#repo;
    if (!repo || this.#loop.disposed) return;
    const at = this.#diff.next();
    let diff: Reading<Diff>;
    try {
      diff = { kind: "read", value: await this.#git.readDiff(repo, WORK, change, hasHead) };
    } catch (error) {
      diff = { kind: "failed", message: messageOf(error) };
    }
    if (this.#loop.disposed || !this.#diff.isCurrent(at)) return;
    const { picked } = this.#state.get();
    if (picked?.change.path !== change.path || (!keep && picked.diff.kind !== "reading")) return;
    this.#set({ picked: { change, diff } });
  }

  #set(change: Partial<ChangesState>): void {
    this.#state.set({ ...this.#state.get(), ...change });
  }
}

/** 一覧の増減の合計。バイナリと未追跡ファイル（lines が null）は数えない。 */
export function totalsOf(files: readonly Change[]): { readonly added: number; readonly deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const { lines } of files) {
    if (!lines) continue;
    added += lines.added;
    deleted += lines.deleted;
  }
  return { added, deleted };
}
