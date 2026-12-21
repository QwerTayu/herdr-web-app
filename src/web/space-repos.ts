import { type ExecResult, HcError } from "../protocol/index.ts";
import { retryDelay } from "./machine.ts";
import type { RepoAnswer, SpaceRepo } from "./space-groups.ts";
import { Store } from "./store.ts";
import { type Exec, findRepo } from "./worktrees.ts";

// space のフォルダが worktree かどうかを、そのマシンの git に聞いて覚える。アプリの mod `spaces-qt` と同じく、
// `git rev-parse --show-toplevel` と `--git-common-dir` が指すチェックアウトが違えば worktree。
// 答えはブラウザに覚えておき、開いたときにすぐ一覧を分ける。ページを開くたびに 1 度だけ聞き直す。

/** 覚えておく数の上限。古いものから捨てる。 */
const LIMIT = 500;
const STORED = "herdr-web-app.space-repos";

/**
 * 1 台のマシンで、一覧のために同時に動かす exec の数。core は同時に 16 までしか動かさず、超えた分を断る。
 * 「New worktree…」や git のグラフなど、ほかの機能とほかのページの分を空けておく。
 */
const AT_ONCE = 4;

const keyOf = (machine: string, folder: string) => `${machine}\0${folder}`;

/** 1 台のマシンで、一覧のために動かしている exec の数と、順番を待っているもの。 */
type Turns = { running: number; readonly waiting: (() => void)[] };

export class SpaceRepos {
  /** 聞いた答え。git の外なら null。 */
  readonly #known: Map<string, SpaceRepo | null>;
  /** このページで聞いたか、聞いている。 */
  readonly #asked = new Set<string>();
  /** このページで聞いたのに、git が答えられなかった。 */
  readonly #failed = new Set<string>();
  /** マシンの名前ごと。 */
  readonly #turns = new Map<string, Turns>();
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

  /**
   * このページでまだ聞いていなければ、聞く。git が答えられなければ、覚えた答えはそのままにし、次に頼まれたら聞き直す。
   * 1 台のマシンで同時に動かす exec は AT_ONCE まで。残りは順番を待つ。
   */
  look(machine: string, folder: string, exec: Exec): void {
    const key = keyOf(machine, folder);
    if (this.#asked.has(key)) return;
    this.#asked.add(key);
    findRepo(this.#inTurn(machine, exec), folder).then(
      (repo) => this.#learn(key, repo && { main: repo.main, worktree: repo.top !== repo.main }),
      () => {
        this.#asked.delete(key);
        if (this.#failed.has(key)) return;
        this.#failed.add(key);
        this.changes.set(this.changes.get() + 1);
      },
    );
  }

  /** `exec` を、そのマシンの順番が来てから動かす。 */
  #inTurn(machine: string, exec: Exec): Exec {
    const turns = this.#turns.get(machine) ?? { running: 0, waiting: [] };
    this.#turns.set(machine, turns);
    return async (argv, options) => {
      if (turns.running < AT_ONCE) turns.running++;
      else await new Promise<void>((resolve) => turns.waiting.push(resolve));
      try {
        return await whenFree(() => exec(argv, options));
      } finally {
        // 空いた順番は、待っているものにそのまま渡す。
        const next = turns.waiting.shift();
        if (next) next();
        else turns.running--;
      }
    };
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

/**
 * core が「ほかの exec で手いっぱい」と断ったら（kind が "unavailable"）、待って頼み直す。git の答えではないので、
 * "failed" にしない。ほかの断りと、つながっていないことは、そのまま投げる。
 */
async function whenFree(exec: () => Promise<ExecResult>): Promise<ExecResult> {
  for (let refusals = 0; ; refusals++) {
    try {
      return await exec();
    } catch (error) {
      if (!(error instanceof HcError && error.kind === "unavailable")) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelay(refusals)));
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
