import type { AbsolutePath } from "../protocol/index.ts";
import type { Files } from "./file-load.ts";

// アプリの mod は、フォルダの変化を知らせてもらって描き直す。core には、その仕組みがない。
// 見ている間だけ、ファイルの大きさと書き換えた時刻を、時々見に行く。

/** 書き換わったかを見に行く間隔。 */
export const WATCH_MS = 5000;
/** 書き換わってから、書き終わるのを待つ間隔。LaTeX などは、書き終えるまでに何度か書く。 */
export const SETTLE_MS = 500;

/**
 * `path` が書き換わったら、書き終わって大きさと時刻が落ち着くのを待ってから、`changed` を呼ぶ。返した関数で止める。
 * ページを隠している間と、見に行けなかったとき（つながっていない、ファイルがない）は、次の回にまた見る。
 */
export function watchFile(files: Files, path: AbsolutePath, changed: () => void, isHidden: () => boolean = pageHidden): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sleep = (ms: number) => new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
  const look = () => files.stamp(path).catch(() => null);

  void (async () => {
    /** 最後に知らせたときの大きさと時刻。 */
    let known = await look();
    while (!stopped) {
      await sleep(WATCH_MS);
      if (stopped || isHidden()) continue;
      let settled = await look();
      if (settled === null || settled === known) continue;
      // 初めて見に行けたときは、それを元にする。開いたときに読んだものと同じはず。
      if (known !== null) {
        for (let next: string | null = settled; ; settled = next) {
          await sleep(SETTLE_MS);
          next = await look();
          if (next === settled || next === null || stopped) break;
        }
        if (stopped) return;
        changed();
      }
      known = settled;
    }
  })();

  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** 画面のない所（テスト）では、いつも見えているとみなす。 */
const pageHidden = () => globalThis.document?.visibilityState === "hidden";
