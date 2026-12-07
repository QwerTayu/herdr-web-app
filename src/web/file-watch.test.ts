import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type AbsolutePath, FileError, readAbsolutePath } from "../protocol/index.ts";
import type { Files } from "./file-load.ts";
import { SETTLE_MS, SETTLE_TRIES, WATCH_MS, watchFile } from "./file-watch.ts";

const PATH = readAbsolutePath("/home/me/paper.pdf") as AbsolutePath;

/** 大きさと時刻を、テストが決めるマシン。null なら、見に行けない。 */
class StampedFiles implements Pick<Files, "stamp"> {
  stampNow: string | null = "100 1";
  looks = 0;
  /** 見に行くたびに違う指紋を返す（ログや続けてのビルドのように、書き換わり続けるファイル）。 */
  changing = false;

  async stamp(path: AbsolutePath): Promise<string> {
    expect(path).toBe(PATH);
    this.looks++;
    if (this.stampNow === null) throw new FileError("missing");
    return this.changing ? `${this.looks} 9` : this.stampNow;
  }
}

describe("書き換わったかを見る", () => {
  let files: StampedFiles;
  let changes: number;
  let hidden: boolean;
  let stop: () => void;
  const start = () => {
    stop = watchFile(files as unknown as Files, PATH, () => changes++, { isHidden: () => hidden });
  };
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers();
    files = new StampedFiles();
    changes = 0;
    hidden = false;
  });

  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  test("変わらなければ、5 秒ごとに見に行くだけで、知らせない", async () => {
    start();
    await wait(0);
    expect(files.looks).toBe(1);
    await wait(WATCH_MS * 3);
    expect([files.looks, changes]).toEqual([4, 0]);
  });

  test("書き換わったら、書き終わって落ち着くのを待ってから、1 度だけ知らせる", async () => {
    start();
    await wait(WATCH_MS - 1);
    files.stampNow = "50 2";
    await wait(1);
    expect(changes).toBe(0);
    // まだ書いている。
    files.stampNow = "200 2";
    await wait(SETTLE_MS);
    expect(changes).toBe(0);
    await wait(SETTLE_MS);
    expect(changes).toBe(1);
    await wait(WATCH_MS * 2);
    expect(changes).toBe(1);
    files.stampNow = "300 9";
    await wait(WATCH_MS + SETTLE_MS);
    expect(changes).toBe(2);
  });

  test("ページを隠している間は、見に行かない。戻ったら、隠していた間の書き換えを知らせる", async () => {
    start();
    await wait(0);
    hidden = true;
    files.stampNow = "120 3";
    await wait(WATCH_MS * 3);
    expect([files.looks, changes]).toEqual([1, 0]);
    hidden = false;
    await wait(WATCH_MS + SETTLE_MS);
    expect(changes).toBe(1);
  });

  test("見に行けなかった回は飛ばす。初めの回に見に行けなければ、次に見えたものを元にする", async () => {
    files.stampNow = null;
    start();
    await wait(WATCH_MS * 2);
    files.stampNow = "100 1";
    await wait(WATCH_MS);
    expect(changes).toBe(0);
    files.stampNow = null;
    await wait(WATCH_MS);
    files.stampNow = "100 1";
    await wait(WATCH_MS);
    expect(changes).toBe(0);
  });

  test("書き終わるのを待つ間に見に行けなくなったら、知らせずに、次の回にまた見る", async () => {
    start();
    await wait(0);
    files.stampNow = "50 2";
    await wait(WATCH_MS);
    // 保存の途中で、一瞬ファイルが消えた。
    files.stampNow = null;
    await wait(SETTLE_MS);
    expect(changes).toBe(0);
    // 落ち着いたら、次の回に知らせる。
    files.stampNow = "70 3";
    await wait(WATCH_MS + SETTLE_MS * 2);
    expect(changes).toBe(1);
  });

  test("書き換わり続けるファイルでも、ページを隠したら、0.5 秒ごとに見に行かない", async () => {
    start();
    await wait(0);
    files.changing = true;
    await wait(WATCH_MS);
    hidden = true;
    const looks = files.looks;
    await wait(SETTLE_MS * 6);
    expect(files.looks - looks).toBe(0);
    expect(changes).toBe(0);
  });

  test("書き換わり続けるファイルは、待ち続けずに、そのときの中身で知らせる", async () => {
    start();
    await wait(0);
    files.changing = true;
    await wait(WATCH_MS + SETTLE_MS * SETTLE_TRIES);
    expect(changes).toBe(1);
  });

  test("前に見ていた指紋から続けると、見ていなかった間の書き換えにも気づく", async () => {
    files.stampNow = "200 2";
    stop = watchFile(files as unknown as Files, PATH, () => changes++, { isHidden: () => hidden, from: "100 1" });
    await wait(WATCH_MS + SETTLE_MS * 2);
    expect(changes).toBe(1);
  });

  test("止めたら、もう見に行かない。待っている途中でも、知らせない", async () => {
    start();
    await wait(WATCH_MS);
    files.stampNow = "1 1";
    await wait(WATCH_MS);
    stop();
    const looks = files.looks;
    await wait(WATCH_MS * 3);
    expect([files.looks, changes]).toEqual([looks, 0]);
  });
});
