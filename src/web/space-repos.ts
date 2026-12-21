import type { RepoAnswer, SpaceRepo } from "./space-groups.ts";
import { Store } from "./store.ts";
import { type Exec, findRepo } from "./worktrees.ts";

// space のフォルダが worktree かどうかを、そのマシンの git に聞いて覚える。アプリの mod `spaces-qt` と同じく、
// `git rev-parse --show-toplevel` と `--git-common-dir` が指すチェックアウトが違えば worktree。
// 答えはブラウザに覚えておき、開いたときにすぐ一覧を分ける。ページを開くたびに 1 度だけ聞き直す。

/** 覚えておく数の上限。古いものから捨てる。 */
const LIMIT = 500;
const STORED = "herdr-web-app.space-repos";

const keyOf = (machine: string, folder: string) => `${machine}\0${folder}`;

export class SpaceRepos {
  /** 聞いた答え。git の外なら null。 */
  readonly #known: Map<string, SpaceRepo | null>;
  /** このページで聞いたか、聞いている。 */
  readonly #asked = new Set<string>();
  /** このページで聞いたのに、git が答えられなかった。 */
  readonly #failed = new Set<string>();
  /** 答えが変わるたびに増える。 */
  readonly changes = new Store(0);

  constructor(stored: Iterable<readonly [string, SpaceRepo | null]> = readStored()) {
    this.#known = new Map(stored);
  }

  /** 覚えた答えが先。git が答えられなかったフォルダは、同じマシンのどこかで git が答えていれば "failed"。 */
  get(machine: string, folder: string): RepoAnswer {
    const key = keyOf(machine, folder);
    const known = this.#known.get(key);
    if (known !== undefined || !this.#failed.has(key)) return known;
    // git の入っていないマシンや、exec を持たない古い core では、どのフォルダも断られる。そこは今までどおり名前で分ける。
    const ofMachine = keyOf(machine, "");
    return [...this.#known.keys()].some((one) => one.startsWith(ofMachine)) ? "failed" : undefined;
  }

  /** このページでまだ聞いていなければ、聞く。git が答えられなければ、覚えた答えはそのままにし、次に頼まれたら聞き直す。 */
  look(machine: string, folder: string, exec: Exec): void {
    const key = keyOf(machine, folder);
    if (this.#asked.has(key)) return;
    this.#asked.add(key);
    findRepo(exec, folder).then(
      (repo) => this.#learn(key, repo && { main: repo.main, worktree: repo.top !== repo.main }),
      () => {
        this.#asked.delete(key);
        if (this.#failed.has(key)) return;
        this.#failed.add(key);
        this.changes.set(this.changes.get() + 1);
      },
    );
  }

  #learn(key: string, repo: SpaceRepo | null): void {
    const before = this.#known.get(key);
    if (before !== undefined && before?.main === repo?.main && before?.worktree === repo?.worktree) return;
    this.#known.delete(key);
    this.#known.set(key, repo);
    while (this.#known.size > LIMIT) this.#known.delete(this.#known.keys().next().value as string);
    store(this.#known);
    this.changes.set(this.changes.get() + 1);
  }
}

// 設定で記録を禁じたブラウザでは、`localStorage` に触れるだけで例外になる。覚えられないだけなので、続ける。

function readStored(): [string, SpaceRepo | null][] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORED) ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.filter((pair): pair is [string, SpaceRepo | null] => {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string") return false;
      const repo: unknown = pair[1];
      return repo === null || (typeof repo === "object" && typeof (repo as SpaceRepo).main === "string" && typeof (repo as SpaceRepo).worktree === "boolean");
    });
  } catch {
    return [];
  }
}

function store(known: ReadonlyMap<string, SpaceRepo | null>): void {
  try {
    localStorage.setItem(STORED, JSON.stringify([...known]));
  } catch {}
}

/** ページに 1 つ。 */
export const spaceRepos = new SpaceRepos();
