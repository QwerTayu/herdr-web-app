import { expect, test, vi } from "vitest";
import type { Terminal } from "../protocol/index.ts";
import { compare, look as read, type Memory, withConnection } from "./watch.ts";

const look = (at: number, core: string, terminals: Terminal[], memory?: Memory) => {
  const addresses = [...new Set(terminals.map(({ address }) => address))];
  const root = { kind: "row", id: "r", size: { weight: 1 }, hidden: false, children: addresses.map(paneOf) } as const;
  const sight = { machine: "box", core, terminals, added: [], spaces: [{ id: "s", name: "", folder: "", tabs: [{ id: "tab", name: "", root }] }] };
  const next = compare(memory, [sight], at, new Set(["box"]));
  return { memory: next.memory, kinds: next.notices.map(({ kind, message }) => [JSON.parse(message).address, kind]) };
};
const paneOf = (address: string) =>
  ({ kind: "pane", id: address, size: { weight: 1 }, hidden: false, name: null, content: { kind: "terminal", address } }) as const;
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
const start = look(1, "core", [blocked]);
test("初回、同じ待ち、core の交替では鳴らさない", () => {
  expect(start.kinds).toEqual([]);
  for (const core of ["core", "new"]) expect(look(2, core, [blocked], start.memory).kinds).toEqual([]);
});
test("状態、回、時刻のどれかが変わった待ちと完了、新しく現れた待ちを拾う", () => {
  for (const item of [terminal("done"), { ...blocked, turn: 2 }, { ...blocked, statusMs: null }, { ...blocked, address: "t2" }]) {
    expect(look(2, "core", [item], start.memory).kinds).toEqual([[item.address, item.status?.state]]);
  }
  for (const item of [
    terminal("working"),
    terminal("idle"),
    { ...blocked, status: null },
    { ...blocked, state: "finished" },
    { ...terminal("done"), labels: { "herdr.seen": "1" } },
  ])
    expect(look(2, "core", [item], start.memory).kinds).toEqual([]);
  const empty = look(2, "core", [], start.memory);
  expect(look(3, "core", [terminal("error")], empty.memory).kinds).toEqual([["t1", "blocked"]]);
});
test("マシンから読むのは、端末の一覧・足したマシンの一覧・並びだけ", async () => {
  const reader = {
    hello: { core: { id: "core", name: "box" }, version: "", features: [] },
    listTerminals: async () => [blocked],
    listMachines: async () => [],
    getDocument: async () => ({ version: 1, value: null }),
  };
  expect(await read(reader, "box")).toEqual({ machine: "box", core: "core", terminals: [blocked], added: [], spaces: [] });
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
  const working = look(2, "core", [{ ...terminal("working"), labels }]);
  const done = look(3, "core", [{ ...terminal("done"), labels, turn: 2, statusMs: 10 }], working.memory);
  expect(done.kinds).toEqual([["t1", "done"]]);
  const idle = look(4, "core", [{ ...terminal("idle"), labels, turn: 2, statusMs: 20 }], done.memory);
  expect(idle.kinds).toEqual([]);
  expect(look(5, "core", [{ ...terminal("idle"), labels, turn: 3, statusMs: 30 }], idle.memory).kinds).toEqual([["t1", "done"]]);
});
test("つなげなかったわけは、画面に出すのと同じ、アドレスの入らない文になる", async () => {
  const dial = async () => (events: { ended(reason: "unreachable", detail: string): void }) => {
    queueMicrotask(() => events.ended("unreachable", "connect 192.0.2.1:22 timed out"));
    return () => {};
  };
  await expect(withConnection(dial, vi.fn())).rejects.toThrow(/^Can't reach the machine$/);
});
