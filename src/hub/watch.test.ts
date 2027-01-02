import { expect, test, vi } from "vitest";
import { LAYOUT_DOCUMENT, type Terminal } from "../protocol/index.ts";
import { changes, inspect, survey, withConnection } from "./watch.ts";

const terminal = (state: string): Terminal => ({
  address: "t1",
  name: null,
  title: "",
  cwd: "/work/project",
  argv: [],
  foreground: null,
  state: "live",
  status: { state, msg: "private", app: null },
  statusMs: 1,
  turn: 1,
  parent: null,
  labels: {},
  cols: 80,
  rows: 24,
});
const blocked = terminal("blocked");
const to = { origin: "", endpoint: "", p256dh: "", auth: "", blocked: true, done: false };
const start = changes(undefined, "a", "core", [blocked]);
test("初回、同じ待ち、core の交替、全員が止めたあとは鳴らさない", () => {
  expect(start.changed.size).toBe(0);
  for (const [epoch, core] of [
    ["a", "core"],
    ["a", "new"],
    ["b", "core"],
  ] as const)
    expect(changes(start.snapshot, epoch, core, [blocked]).changed.size).toBe(0);
});
test("状態、回、時刻のどれかが変わった待ちと完了、新しく現れた待ちを拾う", () => {
  for (const item of [terminal("done"), { ...blocked, turn: 2 }, { ...blocked, statusMs: null }, { ...blocked, address: "t2" }]) {
    expect([...changes(start.snapshot, "a", "core", [item]).changed]).toEqual([[item.address, item.status?.state]]);
  }
  for (const item of [
    terminal("working"),
    terminal("idle"),
    { ...blocked, status: null },
    { ...blocked, state: "finished" },
    { ...terminal("done"), labels: { "herdr.seen": "1" } },
  ])
    expect(changes(start.snapshot, "a", "core", [item]).changed.size).toBe(0);
  const empty = changes(start.snapshot, "a", "core", []);
  expect(changes(empty.snapshot, "a", "core", [terminal("error")]).changed.get("t1")).toBe("blocked");
});
test("一覧と必要なときだけ並びを読み、タブにある端末の名前と状態だけを知らせる", async () => {
  const root = { id: "p", type: "block", content: { terminal: "t1" } };
  const reader = {
    hello: { core: { id: "core", name: "box" }, version: "", features: [] },
    listTerminals: vi.fn(async () => [blocked, { ...blocked, address: "t2" }]),
    getDocument: vi.fn(async () => ({
      version: 1,
      value: { spaces: [{ id: "s", name: "", folder: "", tabs: [{ id: "tab", name: "", root }] }] },
    })),
  };
  const first = await inspect(reader, "box", undefined, "a", [to]);
  expect(first.notices).toEqual([]);
  expect(reader.getDocument).not.toHaveBeenCalled();
  const empty = changes(undefined, "a", "core", []).snapshot;
  await inspect(reader, "box", empty, "a", [{ ...to, blocked: false }]);
  expect(reader.getDocument).not.toHaveBeenCalled();
  const next = await inspect(reader, "box", empty, "a", [to]);
  expect(reader.listTerminals).toHaveBeenCalledTimes(3);
  expect(reader.getDocument.mock.calls).toEqual([[LAYOUT_DOCUMENT]]);
  expect(next.notices.map((n) => JSON.parse(n.message))).toEqual([
    { title: "project", body: "Waiting for input", machine: "box", address: "t1" },
  ]);
});
test("購読がなければつながず、届かないマシンがあってもほかを調べる", async () => {
  const visit = vi.fn(async (name: string) => {
    if (name === "down") throw new Error();
    return [{ kind: "done" as const, message: name }];
  });
  const machines = ["down", "box"];
  expect(await survey([], machines, visit)).toEqual([]);
  expect(visit).not.toHaveBeenCalled();
  expect(await survey([{ to, epoch: "a" }], machines, visit)).toEqual([{ kind: "done", message: "box" }]);
});
test("返事がない接続は25秒で閉じる", async () => {
  vi.useFakeTimers();
  try {
    const close = vi.fn();
    const pending = withConnection(
      async () => () => close,
      async () => {
        throw new Error();
      },
    );
    const failed = expect(pending).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(25000);
    await failed;
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
test("同じ回の完了は、プログラムの言葉が done から idle に変わっても、もう一度知らせない", () => {
  const labels = { "herdr.seen": "1" };
  const working = changes(undefined, "a", "core", [{ ...terminal("working"), labels }]);
  const done = changes(working.snapshot, "a", "core", [{ ...terminal("done"), labels, turn: 2, statusMs: 10 }]);
  expect([...done.changed.values()]).toEqual(["done"]);
  const idle = changes(done.snapshot, "a", "core", [{ ...terminal("idle"), labels, turn: 2, statusMs: 20 }]);
  expect(idle.changed.size).toBe(0);
  const next = changes(idle.snapshot, "a", "core", [{ ...terminal("idle"), labels, turn: 3, statusMs: 30 }]);
  expect([...next.changed.values()]).toEqual(["done"]);
});
