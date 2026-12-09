import type { FilePlace, WorkHead } from "../protocol/index.ts";
import { REFRESH_MS } from "./git-graph.ts";

// 同じリポジトリの `git status` を、見えている mod で分け合う。
// files・changes が同じ space を見ていると、5 秒ごとに同じものを 2 度読むことになるため。

export interface WorkHeadSource {
  readWorkHead(repo: FilePlace): Promise<WorkHead>;
}

/** 1 つのリポジトリにつき、読み直しの間（`REFRESH_MS`）に 1 回だけ読む。 */
export class SharedWorkHead {
  readonly #reads = new Map<string, { readonly at: number; readonly pending: Promise<WorkHead> }>();

  /** 誰かが同じリポジトリをさっき読んでいれば、その答えを分け合う。読めなかったものは覚えない。 */
  read(source: WorkHeadSource, repo: FilePlace): Promise<WorkHead> {
    const now = Date.now();
    // 古い答えは、覚えておいても使わない。
    for (const [old, read] of this.#reads) if (now - read.at >= REFRESH_MS) this.#reads.delete(old);
    const key = JSON.stringify([repo.on, repo.path]);
    const found = this.#reads.get(key);
    if (found) return found.pending;
    const pending = source.readWorkHead(repo);
    this.#reads.set(key, { at: now, pending });
    void pending.catch(() => {
      if (this.#reads.get(key)?.pending === pending) this.#reads.delete(key);
    });
    return pending;
  }
}
