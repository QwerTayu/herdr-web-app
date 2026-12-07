import type { AbsolutePath } from "../protocol/index.ts";
import type { Files } from "./file-load.ts";

// アプリの mod は、フォルダの変化を知らせてもらって描き直す。core には、その仕組みがない。
// 見ている間だけ、ファイルの大きさと書き換えた時刻を、時々見に行く。

/** 書き換わったかを見に行く間隔。 */
export const WATCH_MS = 5000;
/** 書き換わってから、書き終わるのを待つ間隔。LaTeX などは、書き終えるまでに何度か書く。 */
export const SETTLE_MS = 500;
/** 書き終わるのを待つ回数。超えたら、書き換わり続けているとみなして、そのときの中身で知らせる。 */
export const SETTLE_TRIES = 10;

export type WatchOptions = {
  readonly isHidden?: () => boolean;
  /** 前に見ていた指紋。見えなくなって止めたあと、また見始めるときに渡すと、その間の書き換えにも気づく。 */
  readonly from?: string | null;
  /** 元にする指紋が変わるたびに呼ぶ。覚えておいて、また見始めるときに `from` へ渡す。 */
  readonly seen?: (stamp: string) => void;
};

/**
 * `path` が書き換わったら、書き終わって大きさと時刻が落ち着くのを待ってから、`changed` を呼ぶ。返した関数で止める。
 * ページを隠している間と、見に行けなかったとき（つながっていない、ファイルがない）は、次の回にまた見る。
 */
export function watchFile(files: Files, path: AbsolutePath, changed: () => void, { isHidden = pageHidden, from = null, seen }: WatchOptions = {}): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sleep = (ms: number) => new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
  const look = () => files.stamp(path).catch(() => null);
  /** 最後に知らせたときの大きさと時刻。 */
  let known: string | null = null;
  const remember = (stamp: string) => {
    known = stamp;
    seen?.(stamp);
  };

  void (async () => {
    const first = from ?? (await look());
    if (first !== null) remember(first);
    while (!stopped) {
      await sleep(WATCH_MS);
      if (stopped || isHidden()) continue;
      let settled = await look();
      if (settled === null || settled === known) continue;
      // 初めて見に行けたときは、それを元にする。開いたときに読んだものと同じはず。
      if (known === null) {
        remember(settled);
        continue;
      }
      // 書き終わるのを待つ。待ち切れなければ、そのときの中身で知らせる。
      for (let tries = 0; tries < SETTLE_TRIES; tries++) {
        await sleep(SETTLE_MS);
        if (stopped) return;
        // 書き換えの途中で一瞬消えたときと、ページを隠したときは、知らせずに次の回にまた見る。
        if (isHidden()) {
          settled = null;
          break;
        }
        const next = await look();
        if (next === null) {
          settled = null;
          break;
        }
        const steady = next === settled;
        settled = next;
        if (steady) break;
      }
      if (settled === null) continue;
      remember(settled);
      changed();
    }
  })();

  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** 画面のない所（テスト）では、いつも見えているとみなす。 */
const pageHidden = () => globalThis.document?.visibilityState === "hidden";
