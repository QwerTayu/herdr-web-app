import { afterEach, describe, expect, test, vi } from "vitest";
import { type AbsolutePath, type FilePlace, GitError, readAbsolutePath, type WorkHead } from "../protocol/index.ts";
import { REFRESH_MS } from "./git-graph.ts";
import { SharedWorkHead, type WorkHeadSource } from "./work-status.ts";

const place = (value: string): FilePlace => ({ path: readAbsolutePath(value) as AbsolutePath, on: null });
const REPO = place("/home/me/app");
const OTHER = place("/home/me/other");

const head = (count: number): WorkHead => ({ head: null, status: { count, untracked: [], marks: new Map(), limited: false } });

/** 何回読まれたかを数える git。`fail` の間は投げる。 */
class FakeSource implements WorkHeadSource {
  readonly asked: string[] = [];
  count = 0;
  fail = false;

  async readWorkHead(repo: FilePlace): Promise<WorkHead> {
    this.asked.push(repo.path);
    if (this.fail) throw new GitError("failed", "no");
    return head(++this.count);
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("git status を分け合う", () => {
  test("さっき誰かが読んでいれば、同じ答えを分け合う", async () => {
    const source = new FakeSource();
    const shared = new SharedWorkHead();
    const [first, second] = await Promise.all([shared.read(source, REPO), shared.read(source, REPO)]);
    expect([first, second]).toEqual([head(1), head(1)]);
    expect(await shared.read(source, REPO)).toEqual(head(1));
    expect(source.asked).toEqual([REPO.path]);
  });

  test("別のリポジトリは、別に読む", async () => {
    const source = new FakeSource();
    const shared = new SharedWorkHead();
    await shared.read(source, REPO);
    await shared.read(source, OTHER);
    expect(source.asked).toEqual([REPO.path, OTHER.path]);
  });

  test("自分の持ち物として出す mod は、必ず読み直す。その答えは、ほかの mod が分け合える", async () => {
    const source = new FakeSource();
    const shared = new SharedWorkHead();
    await shared.read(source, REPO);
    expect(await shared.reread(source, REPO)).toEqual(head(2));
    expect(await shared.reread(source, REPO)).toEqual(head(3));
    // 読み直したばかりの答えを、分け合う。
    expect(await shared.read(source, REPO)).toEqual(head(3));
    expect(source.asked).toHaveLength(3);
  });

  test("読み直しの間（5 秒）を過ぎた答えは、分け合わずに読み直す", async () => {
    vi.useFakeTimers();
    const source = new FakeSource();
    const shared = new SharedWorkHead();
    await shared.read(source, REPO);
    await vi.advanceTimersByTimeAsync(REFRESH_MS - 1);
    expect(await shared.read(source, REPO)).toEqual(head(1));
    await vi.advanceTimersByTimeAsync(1);
    expect(await shared.read(source, REPO)).toEqual(head(2));
    expect(source.asked).toHaveLength(2);
  });

  test("読めなかった答えは覚えない。次に頼まれたら、もう一度読む", async () => {
    const source = new FakeSource();
    const shared = new SharedWorkHead();
    source.fail = true;
    await expect(shared.read(source, REPO)).rejects.toBeInstanceOf(GitError);
    source.fail = false;
    expect(await shared.read(source, REPO)).toEqual(head(1));
    expect(source.asked).toHaveLength(2);
  });
});
