import { describe, expect, test } from "vitest";
import { type AddedMachine, type Core, readLayout, type Terminal } from "../protocol/index.ts";
import { agentGroups, findTerminal, type Source, unplacedTerminals } from "./overview.ts";
import { terminal } from "./test/fake-hub.ts";

const MAC = { id: "id-mac", name: "mac.local" };
const SERVER = { id: "id-server", name: "server-host" };
const added = (name: string, core = SERVER): AddedMachine => ({ name, core });

/** space の名前、その中のタブの名前、その中の端末。 */
type Spaces = Record<string, Record<string, readonly string[]>>;

function layoutOf(spaces: Spaces) {
  const block = (address: string) => ({ id: `p-${address}`, type: "block", content: { terminal: address } });
  return readLayout({
    spaces: Object.entries(spaces).map(([name, tabs]) => ({
      id: name,
      name,
      tabs: Object.entries(tabs).map(([id, addresses]) => ({ id, name: id, root: { type: "row", children: addresses.map(block) } })),
    })),
  });
}

function machine(
  name: string,
  terminals: readonly Terminal[],
  spaces: Spaces = {},
  { core = { id: `id-${name}`, name }, machines = [] }: { core?: Core; machines?: readonly AddedMachine[] } = {},
): Source {
  return { name, online: true, terminals, layout: { spaces: layoutOf(spaces), core, machines, placed: new Set() } };
}

const doing = (address: string, state: string, rest: Partial<Terminal> = {}) =>
  terminal(address, { status: { state, msg: "", app: null }, ...rest });

const firstRoutes = (list: readonly { routes: readonly { machine: string; address: string }[] }[]) =>
  list.map(({ routes }) => `${routes[0]?.machine}:${routes[0]?.address}`);

describe("端末があるタブ", () => {
  const box = machine("box", [terminal("t1"), terminal("t2"), terminal("t3")], {
    web: { server: ["t1", "t2"], logs: ["t2"] },
    notes: { writing: ["t2"] },
  });
  const tabsOf = (address: string, sources = [box]) =>
    findTerminal(sources, { machine: "box", address })?.tabs.map(({ space, tab }) => `${space.name}/${tab.name}`);

  test("1 つ、いくつも、どこにもない", () => {
    expect(tabsOf("t1")).toEqual(["web/server"]);
    expect(tabsOf("t2")).toEqual(["web/server", "web/logs", "notes/writing"]);
    expect(tabsOf("t3")).toEqual([]);
  });

  test("並びにあっても、もうない端末は見つからない", () => {
    const gone = machine("box", [], { web: { server: ["t1"] } });
    expect(findTerminal([gone], { machine: "box", address: "t1" })).toBeNull();
    expect(findTerminal([box], { machine: "asleep", address: "t1" })).toBeNull();
  });

  test("別のマシンの同じ番号の端末と混ざらない", () => {
    const other = machine("other", [terminal("t1")], { else: { where: ["t1"] } });
    expect(tabsOf("t1", [box, other])).toEqual(["web/server"]);
  });
});

describe("どのタブにもない端末", () => {
  test("動いているものだけを、急いで見るものから出す", () => {
    const terminals = [
      terminal("shell"),
      doing("idle", "idle"),
      terminal("finished", { state: "finished" }),
      doing("placed", "blocked"),
      doing("working", "working"),
      doing("blocked", "blocked"),
      doing("done", "done"),
    ];
    const box = machine("box", terminals, { web: { server: ["placed", "gone"] } });
    expect(firstRoutes(unplacedTerminals([box]))).toEqual(["box:blocked", "box:done", "box:working", "box:idle", "box:shell"]);
  });

  test("並びがないマシンでは、動いている端末が全部出る", () => {
    expect(firstRoutes(unplacedTerminals([machine("box", [terminal("t1"), terminal("t2")])]))).toEqual(["box:t1", "box:t2"]);
  });

  test("並びがまだ読めていないマシンの端末は、どのタブにもないとは言えないので、出さない", () => {
    expect(unplacedTerminals([{ ...machine("box", [terminal("t1")]), layout: null }])).toEqual([]);
  });

  test("壊れたタブの中にあった端末も、ここから開ける", () => {
    const box = machine("box", [terminal("t1")]);
    const broken = { spaces: [{ id: "s", tabs: [{ id: "t", root: { type: "grid", children: [{ terminal: "t1" }] } }] }] };
    const layout = box.layout && { ...box.layout, spaces: readLayout(broken) };
    expect(firstRoutes(unplacedTerminals([{ ...box, layout }]))).toEqual(["box:t1"]);
  });
});

describe("Agents の一覧", () => {
  const show = (sources: readonly Source[]) =>
    Object.fromEntries(
      agentGroups(sources).map(({ kind, agents }) => [
        kind,
        agents.map(({ terminal: { address }, helpers }) =>
          [address, ...helpers.map((helper) => `${">".repeat(helper.depth)}${helper.terminal.address}:${helper.status}`)].join(" "),
        ),
      ]),
    );
  /** 全部の端末が 1 つのタブにある。 */
  const together = (...terminals: Terminal[]) => [machine("box", terminals, { web: { all: terminals.map(({ address }) => address) } })];

  test("入力待ち・完了・作業中・待機の順にまとめ、空のまとまりは出さない", () => {
    const sources = together(doing("a", "idle"), doing("b", "working"), doing("c", "blocked"), doing("d", "done"), doing("e", "error"));
    expect(agentGroups(sources).map(({ kind }) => kind)).toEqual(["blocked", "done", "working", "idle"]);
    expect(show(sources)).toEqual({ blocked: ["c", "e"], done: ["d"], working: ["b"], idle: ["a"] });
    expect(agentGroups(together(doing("a", "idle"))).map(({ kind }) => kind)).toEqual(["idle"]);
  });

  test("状態を伝えない端末と、どのタブにもない端末は、エージェントではない", () => {
    const box = machine("box", [terminal("shell"), doing("a", "idle"), doing("loose", "blocked")], { web: { all: ["shell", "a"] } });
    expect(show([box])).toEqual({ idle: ["a"] });
  });

  test("作業中に終わった端末は、アプリが開いていなくてタブに残っていても、出さない", () => {
    expect(show(together(doing("a", "idle"), doing("over", "working", { state: "finished" })))).toEqual({ idle: ["a"] });
  });

  test("同じまとまりの中は、最近変わった順。時刻がわからないものは後ろ", () => {
    const sources = together(
      doing("unknown", "idle"),
      doing("old", "idle", { statusMs: 1 }),
      doing("new", "idle", { statusMs: 3 }),
      doing("middle", "idle", { statusMs: 2 }),
    );
    expect(show(sources)).toEqual({ idle: ["new", "middle", "old", "unknown"] });
  });

  test("アプリでピン留めしたものが先。その中も急ぐ順", () => {
    const pinned = { labels: { "herdr.pinned": "1" } };
    const unpinned = { labels: { "herdr.pinned": "" } };
    const sources = together(doing("a", "blocked"), doing("b", "idle", pinned), doing("c", "done", pinned), doing("d", "idle", unpinned));
    expect(agentGroups(sources).map(({ kind }) => kind)).toEqual(["pinned", "blocked", "idle"]);
    expect(show(sources)).toEqual({ pinned: ["c", "b"], blocked: ["a"], idle: ["d"] });
  });

  test("2 つのタブにある端末は、1 度だけ出て、どちらのタブもわかる", () => {
    const box = machine("box", [doing("a", "idle")], { web: { one: ["a"], two: ["a"] } });
    const [group] = agentGroups([box]);
    expect(group?.agents).toHaveLength(1);
    expect(group?.agents[0]?.tabs.map(({ tab }) => tab.name)).toEqual(["one", "two"]);
  });

  describe("エージェントが始めた端末", () => {
    const box = (terminals: Terminal[], placed: string[]) => [machine("box", terminals, { web: { all: placed } })];

    test("始めたエージェントの下に、入れ子のまま並べる。自分の行は持たない", () => {
      const terminals = [
        doing("a", "working"),
        doing("kid", "working", { parent: "a" }),
        doing("grandkid", "idle", { parent: "kid" }),
        terminal("shell", { parent: "a" }),
        doing("finished", "idle", { parent: "a", state: "finished" }),
      ];
      expect(show(box(terminals, ["a", "kid"]))).toEqual({ working: ["a >kid:working >>grandkid:idle >shell:null"] });
    });

    test("下のほうが急ぐなら、始めたエージェントをそのまとまりに入れる", () => {
      const terminals = [doing("a", "working"), doing("kid", "error", { parent: "a" })];
      expect(show(box(terminals, ["a"]))).toEqual({ blocked: ["a >kid:blocked"] });
      expect(agentGroups(box(terminals, ["a"]))[0]?.agents[0]?.status).toBe("working");
    });

    test("下が終えただけなら、作業中のまま。タブにない端末の完了は、待機とみなす", () => {
      const terminals = [doing("a", "working"), doing("kid", "done", { parent: "a" }), doing("kept", "done", { parent: "a" })];
      expect(show(box(terminals, ["a", "kept"]))).toEqual({ working: ["a >kid:idle >kept:done"] });
    });

    test("ピン留めしたものは、自分の行も持つ", () => {
      const terminals = [doing("a", "idle"), doing("kid", "idle", { parent: "a", labels: { "herdr.pinned": "1" } })];
      expect(show(box(terminals, ["a", "kid"]))).toEqual({ pinned: ["kid"], idle: ["a >kid:idle"] });
    });

    test("親をたどって元に戻っても、止まる", () => {
      const terminals = [doing("a", "idle", { parent: "b" }), doing("b", "idle", { parent: "a" }), doing("self", "idle", { parent: "self" })];
      expect(show(box(terminals, ["a", "b", "self"]))).toEqual({ idle: ["self"] });
    });

    test("別のマシンで始めた端末も、始めたエージェントの下に置く。親は、id かホスト名で書かれている", () => {
      const onMac = [doing("a", "idle"), doing("server/t5", "working", { parent: "a" })];
      const onServer = [doing("t5", "working", { parent: `${MAC.id}/a` }), doing("t6", "working", { parent: `${MAC.name}/a` })];
      const mac = machine("mac", onMac, { web: { all: ["a"] } }, { core: MAC, machines: [added("server")] });
      const server = machine("server", onServer, {}, { core: SERVER });
      expect(show([mac])).toEqual({ working: ["a >server/t5:working"] });
      expect(show([mac, server])).toEqual({ working: ["a >t5:working >t6:working"] });
    });
  });
});

describe("2 つの接続から見える端末", () => {
  const viaMac = [terminal("t1"), terminal("rohan/t7"), terminal("rohan/t8")];
  const mac = machine("mac", viaMac, { web: { all: ["t1"] } }, { core: MAC, machines: [added("rohan")] });
  // Hub での名前と、Mac の core での名前は違うことがある。
  const server = machine("server", [terminal("t7"), terminal("t8")], { lab: { all: ["t7"] } }, { core: SERVER });
  const offline = { online: false };

  test("1 つにまとめ、直接つないだほうを先に勧める", () => {
    const direct = { machine: "server", address: "t7" };
    const relayed = { machine: "mac", address: "rohan/t7" };
    for (const place of [direct, relayed]) {
      const found = findTerminal([mac, server], place);
      expect(found?.routes).toEqual([direct, relayed]);
      expect(found?.tabs.map(({ space }) => space.name)).toEqual(["lab"]);
    }
    expect(firstRoutes(unplacedTerminals([mac, server]))).toEqual(["server:t8"]);
  });

  test("直接のほうが切れていれば、つながっているほうを勧め、そちらで見えている状態を出す", () => {
    const fresh = { ...mac, terminals: [terminal("t1"), doing("rohan/t7", "blocked"), terminal("rohan/t8")] };
    const found = findTerminal([fresh, { ...server, ...offline }], { machine: "server", address: "t7" });
    expect(found?.routes[0]).toEqual({ machine: "mac", address: "rohan/t7" });
    expect(found?.status).toBe("blocked");
    const both = [{ ...mac, ...offline }, { ...server, ...offline }];
    expect(findTerminal(both, { machine: "server", address: "t7" })?.routes[0]?.machine).toBe("server");
  });

  test("切れてつなぎ直しても、見分けと並ぶ順は変わらない", () => {
    const keys = (sources: Source[]) => unplacedTerminals(sources).map(({ key }) => key);
    const extra = machine("extra", [terminal("t1")]);
    expect(keys([mac, { ...server, ...offline }, extra])).toEqual(keys([mac, server, extra]));
    expect(keys([{ ...mac, ...offline }, server, extra])).toEqual(keys([mac, server, extra]));
  });

  test("直接つないだマシンがまだ読めていない間は、別の core を通して見える分を出す", () => {
    expect(firstRoutes(unplacedTerminals([mac, { ...server, terminals: [], layout: null }]))).toEqual(["mac:rohan/t7", "mac:rohan/t8"]);
  });

  test("Hub からつないでいないマシンの端末も、別の core を通して開ける", () => {
    const withVps = { ...mac, terminals: [terminal("t1"), terminal("vps/t7")] };
    expect(firstRoutes(unplacedTerminals([withVps, server]))).toEqual(["mac:vps/t7", "server:t8"]);
  });

  test("並びの中に、ほかのマシンの端末があってもよい", () => {
    const mixed = machine("mac", viaMac, { web: { all: ["t1", "rohan/t8"] } }, { core: MAC, machines: [added("rohan")] });
    const found = findTerminal([mixed, server], { machine: "server", address: "t8" });
    expect(found?.tabs.map(({ machine, space }) => `${machine}:${space.name}`)).toEqual(["mac:web"]);
    expect(unplacedTerminals([mixed, server])).toEqual([]);
  });

  test("同じホスト名の core が 2 つあれば、ホスト名だけでは 1 つにまとめない", () => {
    const twin = { id: "id-twin", name: SERVER.name };
    const other = machine("twin", [terminal("t7")], {}, { core: twin });
    const unknown = { ...mac, terminals: [terminal(`${SERVER.name}/t7`)] };
    expect(firstRoutes(unplacedTerminals([unknown, server, other]))).toEqual([`mac:${SERVER.name}/t7`, "server:t8", "twin:t7"]);
  });
});
