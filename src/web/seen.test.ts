import { expect, test, vi } from "vitest";
import { SeenMarks, type SeenTarget } from "./seen.ts";

type Written = { readonly address: string; readonly labels: Readonly<Record<string, string>> };

/** ラベルを書けるマシン。`fail` なら、書けずに断る。 */
function machineWith(written: Written[], fail = false) {
  return {
    label: (address: string, labels: Readonly<Record<string, string>>) => {
      written.push({ address, labels });
      return fail ? Promise.reject(new Error("切れている")) : Promise.resolve();
    },
  };
}

const target = (written: Written[], turn: number, options: { address?: string; fail?: boolean } = {}): SeenTarget => {
  const address = options.address ?? "t1";
  return { key: `box:${address}`, machine: machineWith(written, options.fail), address, turn };
};

test("見えている「完了」のエージェントに、その回を書く。ラベルは、仕様どおりオブジェクトで送る", async () => {
  const written: Written[] = [];
  new SeenMarks(() => false).mark([target(written, 3), target(written, 1, { address: "t2" })]);
  await vi.waitFor(() => expect(written.length).toBe(2));
  expect(written).toEqual([
    { address: "t1", labels: { "herdr.seen": "3" } },
    { address: "t2", labels: { "herdr.seen": "1" } },
  ]);
});

test("同じ回は、何度見直しても 1 度しか書かない", async () => {
  const written: Written[] = [];
  const marks = new SeenMarks(() => false);
  marks.mark([target(written, 3)]);
  await vi.waitFor(() => expect(written.length).toBe(1));
  marks.mark([target(written, 3)]);
  marks.mark([target(written, 3)]);
  expect(written).toEqual([{ address: "t1", labels: { "herdr.seen": "3" } }]);
});

test("次の回が終わったら、また書く", async () => {
  const written: Written[] = [];
  const marks = new SeenMarks(() => false);
  marks.mark([target(written, 3)]);
  await vi.waitFor(() => expect(written.length).toBe(1));
  marks.mark([target(written, 4)]);
  await vi.waitFor(() => expect(written.length).toBe(2));
  expect(written.map(({ labels }) => labels["herdr.seen"])).toEqual(["3", "4"]);
});

test("ページが隠れている間は、書かない。見えたら書く", async () => {
  const written: Written[] = [];
  let hidden = true;
  const marks = new SeenMarks(() => hidden);
  marks.mark([target(written, 3)]);
  expect(written).toEqual([]);
  hidden = false;
  marks.mark([target(written, 3)]);
  await vi.waitFor(() => expect(written.length).toBe(1));
});

test("書けなくても画面は止まらず、次に見直したときに書き直す", async () => {
  const written: Written[] = [];
  const marks = new SeenMarks(() => false);
  marks.mark([target(written, 3, { fail: true })]);
  await vi.waitFor(() => expect(written.length).toBe(1));
  marks.mark([target(written, 3)]);
  await vi.waitFor(() => expect(written.length).toBe(2));
});
