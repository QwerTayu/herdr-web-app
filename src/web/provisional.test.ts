import { describe, expect, test } from "vitest";
import { readLayout, type Terminal } from "../protocol/index.ts";
import { terminalsOf } from "./layout.ts";
import type { MachineLayout } from "./layout-watch.ts";
import { agentGroups, findTerminal, type Source, unplacedTerminals } from "./overview.ts";
import { withLabeledTabs } from "../protocol/provisional.ts";
import { terminal } from "./test/fake-hub.ts";

const block = (address: string) => ({ id: `p-${address}`, type: "block", content: { terminal: address } });
const LAYOUT: MachineLayout = {
  spaces: readLayout({ spaces: [{ id: "spweb", name: "web", folder: "/w", tabs: [{ id: "tbdev", root: { type: "row", children: [block("t1")] } }] }] }),
  core: { id: "core-box", name: "box" },
  machines: [],
  placed: new Set(["spweb/tbdev"]),
};
const labeled = (address: string, space: string, tab: string, fields: Partial<Terminal> = {}) =>
  terminal(address, { labels: { "herdr.space": space, "herdr.tab": tab }, cwd: "/w/sub", ...fields });

const shape = ({ spaces }: MachineLayout) =>
  spaces.map(({ id, provisional, tabs }) => ({ id, provisional, tabs: tabs.map((tab) => ({ id: tab.id, provisional: tab.provisional, terminals: terminalsOf(tab) })) }));

describe("アプリがまだ拾っていない端末", () => {
  test("知っている space のラベルなら、その space の最後に、仮のタブとして足す", () => {
    const layout = withLabeledTabs(LAYOUT, [terminal("t1"), labeled("t2", "spweb", "tbnew")]);
    expect(shape(layout)).toEqual([
      {
        id: "spweb",
        provisional: undefined,
        tabs: [
          { id: "tbdev", provisional: undefined, terminals: ["t1"] },
          { id: "tbnew", provisional: true, terminals: ["t2"] },
        ],
      },
    ]);
  });

  test("知らない space のラベルなら、仮の space を足す。フォルダは端末のもの", () => {
    const layout = withLabeledTabs(LAYOUT, [labeled("t2", "spnew", "tbnew")]);
    expect(shape(layout).at(-1)).toEqual({ id: "spnew", provisional: true, tabs: [{ id: "tbnew", provisional: true, terminals: ["t2"] }] });
    expect(layout.spaces.at(-1)?.folder).toBe("/w/sub");
  });

  test("同じタブのラベルの端末は、1 つのタブに並べる", () => {
    const layout = withLabeledTabs(LAYOUT, [labeled("t2", "spweb", "tbnew"), labeled("t3", "spweb", "tbnew")]);
    expect(shape(layout)[0]?.tabs.at(-1)?.terminals).toEqual(["t2", "t3"]);
  });

  test("アプリが拾ったあと（文書に同じ id のタブがある）は、足さない", () => {
    const layout = withLabeledTabs(LAYOUT, [labeled("t1", "spweb", "tbdev"), labeled("t5", "spweb", "tbdev")]);
    expect(layout).toBe(LAYOUT);
  });

  test("アプリの文書に一度入ったタブは、文書から消えても、端末が生きていても、戻さない", () => {
    // アプリでタブを閉じたのに、端末が live のまま残っているとき。仮のタブとして復活させない。
    const layout: MachineLayout = { ...LAYOUT, placed: new Set(["spweb/tbclosed"]) };
    expect(withLabeledTabs(layout, [labeled("t2", "spweb", "tbclosed")])).toBe(layout);
    // 同じタブの id でも、別の space なら、まだ拾われていない。
    expect(shape(withLabeledTabs(layout, [labeled("t2", "spother", "tbclosed")])).at(-1)?.id).toBe("spother");
  });

  test("同じタブのラベルが別の space に付いていても、タブの id は重ねない", () => {
    const layout = withLabeledTabs(LAYOUT, [labeled("t2", "spweb", "tbnew"), labeled("t3", "spother", "tbnew")]);
    expect(shape(layout)).toEqual([
      {
        id: "spweb",
        provisional: undefined,
        tabs: [
          { id: "tbdev", provisional: undefined, terminals: ["t1"] },
          { id: "tbnew", provisional: true, terminals: ["t2"] },
        ],
      },
    ]);
  });

  test("並びのどこかにある端末は、ラベルが古くても、足さない", () => {
    expect(withLabeledTabs(LAYOUT, [labeled("t1", "spweb", "tbgone")])).toBe(LAYOUT);
  });

  test("終わった端末、ラベルが片方だけの端末、ほかのマシンの端末は、足さない", () => {
    const terminals = [
      labeled("t2", "spweb", "tbnew", { state: "finished" }),
      terminal("t3", { labels: { "herdr.space": "spweb" } }),
      terminal("t4", { labels: { "herdr.tab": "tbx" } }),
      labeled("srv/t5", "spweb", "tbnew"),
    ];
    expect(withLabeledTabs(LAYOUT, terminals)).toBe(LAYOUT);
  });

  test("一覧では、仮のタブの端末は、どのタブにもない端末に出ず、そのタブから開ける", () => {
    const terminals = [terminal("t1"), labeled("t2", "spweb", "tbnew", { status: { state: "working", msg: "", app: "claude-code" } })];
    const sources: Source[] = [{ name: "box", online: true, terminals, layout: withLabeledTabs(LAYOUT, terminals) }];
    expect(unplacedTerminals(sources)).toEqual([]);
    expect(findTerminal(sources, { machine: "box", address: "t2" })?.tabs.map(({ tab }) => tab.id)).toEqual(["tbnew"]);
    expect(agentGroups(sources).map(({ kind }) => kind)).toEqual(["working"]);
  });
});
