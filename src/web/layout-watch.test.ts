import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { LayoutWatch } from "./layout-watch.ts";
import { Machine } from "./machine.ts";
import { findTerminal, sourceOf, unplacedTerminals } from "./overview.ts";
import { FakeHub, type FakeSocket, settle, terminal } from "./test/fake-hub.ts";

const SECOND = 1_000;

let hub: FakeHub;
let machine: Machine;

beforeEach(() => {
  vi.useFakeTimers();
  hub = new FakeHub();
  hub.terminals = [terminal("t1")];
  vi.stubGlobal("document", { visibilityState: "visible" });
});

afterEach(() => {
  machine.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** space の名前だけが違う文書。 */
const documentOf = (...names: string[]) => ({ spaces: names.map((name) => ({ id: name, name, folder: "", tabs: [] })) });

const shown = () => machine.layout.get()?.spaces.map(({ name }) => name) ?? null;
const reads = (socket = hub.latest) => socket.calls.filter((method) => method === "doc.get").length;

async function connect(): Promise<FakeSocket> {
  const socket = hub.latest;
  socket.open();
  await settle();
  expect(machine.state.get().kind).toBe("online");
  return socket;
}

function start(): Promise<FakeSocket> {
  machine = new Machine("box", () => {});
  return connect();
}

/** 切れて、つなぎ直す。 */
async function reconnect(): Promise<FakeSocket> {
  const before = hub.sockets.length;
  hub.latest.drop();
  await vi.advanceTimersByTimeAsync(5 * SECOND);
  expect(hub.sockets.length).toBe(before + 1);
  return connect();
}

/** アプリが並びを書き換えて、知らせが届く。 */
function change(...names: string[]): void {
  hub.layout.write(documentOf(...names));
  hub.latest.documentChanged();
}

describe("読む", () => {
  test("つながったら読む。読めるまでは null", async () => {
    hub.layout.write(documentOf("web"));
    hub.layout.holding = true;
    await start();
    expect(shown()).toBeNull();
    hub.layout.held.shift()?.();
    await settle();
    expect(shown()).toEqual(["web"]);
  });

  test("アプリを動かしたことのないマシンでは、空の並びになる", async () => {
    await start();
    expect(machine.layout.get()?.spaces).toEqual([]);
  });

  test("つないだ core と、core が足したマシンもわかる", async () => {
    hub.layout.machines = [{ name: "rohan", id: "c2", host: "edoras", target: "x", version: "1", state: "connected" }];
    await start();
    expect(machine.layout.get()).toMatchObject({
      core: { id: "core-box" },
      machines: [{ name: "rohan", core: { id: "c2", name: "edoras" } }],
    });
  });

  test("端末がどのタブにあるかを、そのまま調べられる", async () => {
    hub.terminals = [terminal("t1"), terminal("t2")];
    const root = { id: "p", type: "block", content: { terminal: "t1" } };
    hub.layout.write({ spaces: [{ id: "s", name: "web", folder: "", tabs: [{ id: "t", name: "server", root }] }] });
    await start();
    const sources = [sourceOf(machine)];
    expect(findTerminal(sources, { machine: "box", address: "t1" })?.tabs).toMatchObject([
      { machine: "box", space: { name: "web" }, tab: { name: "server" } },
    ]);
    expect(unplacedTerminals(sources).map(({ routes }) => routes)).toEqual([[{ machine: "box", address: "t2" }]]);
  });

  test("アプリがタブを閉じたら、端末が live でも、仮のタブとして戻さない", async () => {
    const labels = { "herdr.space": "s", "herdr.tab": "t" };
    hub.terminals = [terminal("t1", { labels })];
    const root = { id: "p", type: "block", content: { terminal: "t1" } };
    const withTab = { spaces: [{ id: "s", name: "web", folder: "", tabs: [{ id: "t", name: "", root }] }] };
    hub.layout.write(withTab);
    await start();
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(sourceOf(machine).layout?.spaces[0]?.tabs.map(({ id }) => id)).toEqual(["t"]);

    // アプリがタブを閉じた。端末は終わらずに残っている。
    hub.layout.write({ spaces: [{ id: "s", name: "web", folder: "", tabs: [] }] });
    hub.latest.documentChanged();
    await settle();
    const source = sourceOf(machine);
    expect(source.layout?.spaces[0]?.tabs).toEqual([]);
    expect(unplacedTerminals([source]).map(({ routes }) => routes)).toEqual([[{ machine: "box", address: "t1" }]]);
  });

  test("並びが変わると、読み直す", async () => {
    await start();
    await vi.advanceTimersByTimeAsync(SECOND);
    change("web");
    await settle();
    expect(shown()).toEqual(["web"]);
  });

  test("ほかの文書と、別のマシンの並びが変わっても、読み直さない", async () => {
    const socket = await start();
    await vi.advanceTimersByTimeAsync(SECOND);
    socket.documentChanged("someone-else");
    socket.documentChanged("herdr-app", "rohan");
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(reads()).toBe(1);
  });

  test("core がイベントを間引いたか、足したマシンとつながり直したら、知らせがなくても読み直す", async () => {
    const socket = await start();
    await vi.advanceTimersByTimeAsync(SECOND);
    hub.layout.write(documentOf("web"));
    socket.missed();
    await settle();
    expect(shown()).toEqual(["web"]);
  });

  test("ほかに何も呼ばない。並びを書き換えず、端末にもつながない", async () => {
    const socket = await start();
    change("a");
    await vi.advanceTimersByTimeAsync(20 * SECOND);
    expect(new Set(socket.calls)).toEqual(new Set(["events.subscribe", "doc.get", "machine.list"]));
  });
});

describe("続けて変わる", () => {
  test("読んでいる間に変わったら、もう一度読み、最後のものを残す", async () => {
    hub.layout.write(documentOf("before"));
    hub.layout.holding = true;
    await start();
    change("middle");
    change("last");
    hub.layout.holding = false;
    hub.layout.held.shift()?.();
    await settle();
    expect(shown()).toEqual(["before"]);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(shown()).toEqual(["last"]);
    expect(reads()).toBe(2);
  });

  test("読み終えて休んでいる間に変わっても、取りこぼさない", async () => {
    await start();
    await vi.advanceTimersByTimeAsync(50);
    change("last");
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(shown()).toEqual(["last"]);
  });

  test("アプリで境を動かし続けても、読むのは 1 秒に 5 回ほどまで。止まると、最後の形になる", async () => {
    await start();
    await vi.advanceTimersByTimeAsync(SECOND);
    const before = reads();
    for (let i = 0; i < 180; i++) {
      change(`step ${i}`);
      await vi.advanceTimersByTimeAsync(16);
    }
    const during = reads() - before;
    expect(during).toBeGreaterThan(5);
    expect(during).toBeLessThanOrEqual(16);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(shown()).toEqual(["step 179"]);
  });

  test("答えが遅くても、重ねて頼まない", async () => {
    hub.layout.holding = true;
    await start();
    for (let i = 0; i < 10; i++) {
      change(`step ${i}`);
      await vi.advanceTimersByTimeAsync(SECOND);
    }
    expect(reads()).toBe(1);
  });
});

describe("切れたとき", () => {
  test("読み直すまで前の並びを残し、つながったら、知らせがなくても読み直す", async () => {
    hub.layout.write(documentOf("before"));
    const old = await start();
    old.drop();
    hub.layout.write(documentOf("after"));
    await settle();
    expect(machine.state.get().kind).toBe("waiting");
    expect(shown()).toEqual(["before"]);
    hub.layout.holding = true;
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    await connect();
    expect(shown()).toEqual(["before"]);
    hub.layout.held.shift()?.();
    await settle();
    expect(shown()).toEqual(["after"]);
  });

  test("つなぎ直した先で断られたら、前の並びを残す", async () => {
    hub.layout.write(documentOf("before"));
    await start();
    hub.layout.refuse = "unavailable";
    await reconnect();
    expect(shown()).toEqual(["before"]);
  });

  test("core の状態が消えて版が小さくなっても、新しい並びを見せる", async () => {
    hub.layout.write(documentOf("before"), 57);
    await start();
    expect(shown()).toEqual(["before"]);
    hub.layout.write(null, 0);
    const socket = await reconnect();
    expect(shown()).toEqual([]);
    await vi.advanceTimersByTimeAsync(SECOND);
    hub.layout.write(documentOf("after"), 1);
    socket.documentChanged();
    await settle();
    expect(shown()).toEqual(["after"]);
  });

  test("読みかけで切れたら、まだ読めていないまま。空の並びにしない", async () => {
    hub.layout.holding = true;
    const socket = await start();
    socket.drop();
    await settle();
    expect(machine.state.get().kind).toBe("waiting");
    expect(shown()).toBeNull();
  });

  test("切れたあとで届いた答えは、つなぎ直したあとの並びを変えない", async () => {
    hub.layout.write(documentOf("old"));
    hub.layout.holding = true;
    await start();
    hub.layout.holding = false;
    hub.layout.write(documentOf("new"));
    await reconnect();
    expect(shown()).toEqual(["new"]);
    for (const answer of hub.layout.held) answer();
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(shown()).toEqual(["new"]);
  });

  test("答えが届いたその場で Machine を捨てたら、並びを変えず、もう読まない", async () => {
    hub.layout.write(documentOf("secret"));
    hub.layout.holding = true;
    await start();
    change("later");
    hub.layout.held.shift()?.();
    machine.dispose();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(shown()).toBeNull();
    expect(reads()).toBe(1);
  });
});

describe("読めない", () => {
  test("文書を知らない core でも、空の並びになり、端末は使える", async () => {
    hub.layout.refuse = "unknown_method";
    await start();
    expect(shown()).toEqual([]);
    expect(machine.terminals.get()).toEqual([terminal("t1")]);
    expect(machine.state.get().kind).toBe("online");
  });

  test("途中で断られたら、前の並びを残し、次の知らせでまた読む", async () => {
    hub.layout.write(documentOf("before"));
    await start();
    await vi.advanceTimersByTimeAsync(SECOND);
    hub.layout.refuse = "unavailable";
    change("after");
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(shown()).toEqual(["before"]);
    hub.layout.refuse = null;
    hub.latest.documentChanged();
    await settle();
    expect(shown()).toEqual(["after"]);
  });

  test("受け手が例外を出しても、次の知らせでまた読む", async () => {
    await start();
    const state = machine.state.get();
    if (state.kind !== "online") throw new Error("つながっていない");
    const error = new Error("並びを描けない");
    const publish = vi.fn(() => {
      if (publish.mock.calls.length === 1) throw error;
    });
    const watch = new LayoutWatch(state.connection, null, publish);
    await expect(watch.refresh()).rejects.toBe(error);
    void watch.refresh();
    await settle();
    expect(publish).toHaveBeenCalledTimes(2);
  });

  test("中身が壊れていても、接続を切らない", async () => {
    hub.layout.write("壊れている");
    await start();
    await vi.advanceTimersByTimeAsync(20 * SECOND);
    expect(machine.state.get().kind).toBe("online");
    expect(hub.sockets).toHaveLength(1);
    expect(machine.layout.get()?.spaces).toHaveLength(1);
  });
});
