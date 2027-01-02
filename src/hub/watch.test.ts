import { expect, test, vi } from "vitest";
import { LAYOUT_DOCUMENT, type Terminal } from "../protocol/index.ts";
import { changes as compare, inspect, type Snapshot, withConnection } from "./watch.ts";

const changes = (previous: Snapshot | undefined, at: number, core: string, terminals: Terminal[]) => {
  const { stamps, changed } = compare(previous, core, terminals);
  return { snapshot: { at, core, stamps, guests: new Map() }, changed };
};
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
const to = { origin: "", endpoint: "", p256dh: "", auth: "", blocked: true, done: false, since: { blocked: 0, done: 0 } };
const start = changes(undefined, 1, "core", [blocked]);
test("初回、同じ待ち、core の交替では鳴らさない", () => {
  expect(start.changed.size).toBe(0);
  for (const core of ["core", "new"]) expect(changes(start.snapshot, 2, core, [blocked]).changed.size).toBe(0);
});
test("状態、回、時刻のどれかが変わった待ちと完了、新しく現れた待ちを拾う", () => {
  for (const item of [terminal("done"), { ...blocked, turn: 2 }, { ...blocked, statusMs: null }, { ...blocked, address: "t2" }]) {
    expect([...changes(start.snapshot, 2, "core", [item]).changed]).toEqual([[item.address, item.status?.state]]);
  }
  for (const item of [
    terminal("working"),
    terminal("idle"),
    { ...blocked, status: null },
    { ...blocked, state: "finished" },
    { ...terminal("done"), labels: { "herdr.seen": "1" } },
  ])
    expect(changes(start.snapshot, 2, "core", [item]).changed.size).toBe(0);
  const empty = changes(start.snapshot, 2, "core", []);
  expect(changes(empty.snapshot, 2, "core", [terminal("error")]).changed.get("t1")).toBe("blocked");
});
test("一覧と必要なときだけ並びを読み、タブにある端末の名前と状態だけを知らせる", async () => {
  const root = { id: "p", type: "block", content: { terminal: "t1" } };
  const reader = {
    hello: { core: { id: "core", name: "box" }, version: "", features: [] },
    listTerminals: vi.fn(async () => [blocked, { ...blocked, address: "t2" }]),
    listMachines: vi.fn(async () => []),
    getDocument: vi.fn(async () => ({
      version: 1,
      value: { spaces: [{ id: "s", name: "", folder: "", tabs: [{ id: "tab", name: "", root }] }] },
    })),
  };
  const first = await inspect(reader, "box", undefined, 2, [to]);
  expect(first.notices).toEqual([]);
  expect(reader.getDocument).not.toHaveBeenCalled();
  const empty = changes(undefined, 2, "core", []).snapshot;
  await inspect(reader, "box", empty, 2, [{ ...to, blocked: false }]);
  expect(reader.getDocument).not.toHaveBeenCalled();
  const next = await inspect(reader, "box", empty, 2, [to]);
  expect(reader.listTerminals).toHaveBeenCalledTimes(3);
  expect(reader.getDocument.mock.calls).toEqual([[LAYOUT_DOCUMENT]]);
  expect(next.notices.map((n) => JSON.parse(n.message))).toEqual([
    { title: "project", body: "Waiting for input", machine: "box", address: "t1" },
  ]);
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
    const failed = expect(pending).rejects.toThrow("No answer within 25 seconds");
    await vi.advanceTimersByTimeAsync(25000);
    await failed;
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
test("同じ回の完了は、プログラムの言葉が done から idle に変わっても、もう一度知らせない", () => {
  const labels = { "herdr.seen": "1" };
  const working = changes(undefined, 2, "core", [{ ...terminal("working"), labels }]);
  const done = changes(working.snapshot, 2, "core", [{ ...terminal("done"), labels, turn: 2, statusMs: 10 }]);
  expect([...done.changed.values()]).toEqual(["done"]);
  const idle = changes(done.snapshot, 2, "core", [{ ...terminal("idle"), labels, turn: 2, statusMs: 20 }]);
  expect(idle.changed.size).toBe(0);
  const next = changes(idle.snapshot, 2, "core", [{ ...terminal("idle"), labels, turn: 3, statusMs: 30 }]);
  expect([...next.changed.values()]).toEqual(["done"]);
});
test("つなげなかったわけは、画面に出すのと同じ、アドレスの入らない文になる", async () => {
  const dial = async () => (events: { ended(reason: "unreachable", detail: string): void }) => {
    queueMicrotask(() => events.ended("unreachable", "connect 192.0.2.1:22 timed out"));
    return () => {};
  };
  await expect(withConnection(dial, vi.fn())).rejects.toThrow(/^Can't reach the machine$/);
});
