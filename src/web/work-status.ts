import type { FilePlace, WorkHead } from "../protocol/index.ts";
import { REFRESH_MS } from "./git-graph.ts";

// 同じリポジトリの `git status` を、見えている mod で分け合う。
// files・changes が同じ space を見ていると、5 秒ごとに同じものを 2 度読むことになるため。

export interface WorkHeadSource {
  readWorkHead(repo: FilePlace): Promise<WorkHead>;
}

/**
 * 読んだ答えは、読み直しの間（`REFRESH_MS`）だけ分け合える。
 *
 * 自分の持ち物として状態を出す mod（changes）は `reread` で必ず読み直し、ついでの用で見る mod（files の印）は
 * `read` で、さっき誰かが読んだ答えがあればそれを使う。どちらも 5 秒ごとに見ているので、2 つを並べていても
 * `git status` は 5 秒に 1 回で足りる。
 */
export class SharedWorkHead {
  readonly #reads = new Map<string, { readonly at: number; readonly pending: Promise<WorkHead> }>();

  /** 誰かが同じリポジトリをさっき読んでいれば、その答えを分け合う。 */
  read(source: WorkHeadSource, repo: FilePlace): Promise<WorkHead> {
    const key = this.#tidy(repo);
    return this.#reads.get(key)?.pending ?? this.#start(source, repo, key);
  }

  /** 必ず読み直す。読んだ答えは、ほかの mod が分け合える。 */
  reread(source: WorkHeadSource, repo: FilePlace): Promise<WorkHead> {
    return this.#start(source, repo, this.#tidy(repo));
  }

  #start(source: WorkHeadSource, repo: FilePlace, key: string): Promise<WorkHead> {
    const pending = source.readWorkHead(repo);
    this.#reads.set(key, { at: Date.now(), pending });
    // 読めなかったものは覚えない。次に頼まれたら、もう一度読む。
    void pending.catch(() => {
      if (this.#reads.get(key)?.pending === pending) this.#reads.delete(key);
    });
    return pending;
  }

  /** 古くなった答えを捨てて、このリポジトリの見分けを返す。 */
  #tidy(repo: FilePlace): string {
    const now = Date.now();
    for (const [key, read] of this.#reads) if (now - read.at >= REFRESH_MS) this.#reads.delete(key);
    return JSON.stringify([repo.on, repo.path]);
  }
}
